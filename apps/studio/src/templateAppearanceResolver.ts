import { dirtyScenePagesForCell, scenePageCoordsFromKey, scenePagePosition,
  type Position, type ReadonlyScenePage, type SceneBlock, type ScenePageKey, type ScenePatchEffects } from "../../../packages/core/src/index.ts";
import type { PageScene } from "./projectSceneProjection";
import { blockTemplate, readTemplateAppearance, type TemplateAppearance } from "../../../packages/mod-resources/src/block-templates.ts";
import { addTemplatePageEntry, replaceTemplatePageEntries, templatePageEntry, templatePageEntryAt, templatePagePositions,
  type TemplatePageEntries } from "./templatePageEntries.ts";

const empty = new Map<SceneBlock, TemplateAppearance>();
const maxCachedAppearances = 2_048;
const maxCachedInputBytes = 8 * 1024 * 1024;
type CachedAppearance = {
  entity: Uint8Array | undefined;
  inputBytes: number;
  result: Promise<TemplateAppearance | undefined>;
};
const byDigest = new Map<string, Set<CachedAppearance>>();
// Only settled entries are evictable. In-flight reads stay registered until they settle.
const lastUsed = new Map<CachedAppearance, string>();
let cachedInputBytes = 0;

export type TemplateResolution = {
  blocks: readonly SceneBlock[];
  dataVersion: number | undefined;
  map: ReadonlyMap<SceneBlock, TemplateAppearance>;
};
function entityDigest(entity: Uint8Array | undefined) {
  if (entity === undefined) return "-";
  let hash = 0x811c9dc5;
  for (let index = 0; index < entity.length; index++) hash = Math.imul(hash ^ entity[index], 0x01000193);
  return `${entity.length}:${hash >>> 0}`;
}

function sameEntity(a: Uint8Array | undefined, b: Uint8Array | undefined) {
  if (a === undefined || b === undefined) return a === b;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function forget(entry: CachedAppearance, digest: string) {
  if (lastUsed.delete(entry)) cachedInputBytes -= entry.inputBytes;
  const bucket = byDigest.get(digest)!;
  bucket.delete(entry);
  if (!bucket.size) byDigest.delete(digest);
}

function decode(block: SceneBlock, dataVersion: number | undefined) {
  const { state, entity } = block;
  const inputBytes = state.length * 2 + (entity?.byteLength ?? 0);
  const key = `${dataVersion}/${state}/${entityDigest(entity)}`;
  const bucket = byDigest.get(key) ?? new Set<CachedAppearance>();
  for (const entry of bucket) {
    // The digest only narrows the search. A collision may have different materials.
    if (sameEntity(entry.entity, entity)) {
      if (lastUsed.delete(entry)) lastUsed.set(entry, key);
      return entry.result;
    }
  }

  // Cache a snapshot of the template input and share the promise, including failed reads.
  const snapshot = entity === undefined ? undefined : new Uint8Array(entity);
  const result = readTemplateAppearance({ ...block, entity: snapshot }, dataVersion).catch(() => undefined).then(appearance => {
    if (inputBytes > maxCachedInputBytes) {
      forget(entry, key);
      return appearance;
    }
    lastUsed.set(entry, key);
    cachedInputBytes += inputBytes;
    for (const [oldest, digest] of lastUsed) {
      if (lastUsed.size <= maxCachedAppearances && cachedInputBytes <= maxCachedInputBytes) break;
      forget(oldest, digest);
    }
    return appearance;
  });
  const entry: CachedAppearance = { entity: snapshot, inputBytes, result };
  bucket.add(entry);
  byDigest.set(key, bucket);
  return result;
}

export const emptyLookup = () => undefined;

function queryTemplates({ query, templateCells }: PageScene, dataVersion?: number) {
  const supported: SceneBlock[] = [];
  for (const { x, y, z } of templatePagePositions(templateCells)) {
    const block = query.blockAt(x, y, z);
    if (block && blockTemplate(block.state, dataVersion)) supported.push(block);
  }
  return supported;
}

type CachedEntry = { block: SceneBlock; appearance?: TemplateAppearance };
type TemplateChange = [Position, SceneBlock | undefined];
type TemplateSource = { scene: PageScene; dataVersion?: number; projectId: string };
type TemplateResult = { snapshot: TemplateSnapshot; count: number; supported: number };
export type ReadyTemplates = TemplateSource & TemplateResult & { ready: true };
type PendingTemplates = {
  ready: false;
  snapshot: TemplateSnapshot;
  resolve(signal?: AbortSignal): Promise<ReadyTemplates>;
};
let nextTemplateVersion = 0;

function sameAppearance(a?: TemplateAppearance, b?: TemplateAppearance) {
  if (a === b) return true;
  if (!a || !b || a.octants !== b.octants || a.boxes.length !== b.boxes.length) return false;
  return a.boxes.every((box, index) => {
    const other = b.boxes[index];
    return box.material === other.material && box.key === other.key && box.faceMask === other.faceMask &&
      box.min.every((value, axis) => value === other.min[axis] && box.max[axis] === other.max[axis] && box.uvOffset[axis] === other.uvOffset[axis]);
  });
}

/** A frame retains its own immutable material lookup while later edits are decoded. */
export class TemplateSnapshot {
  readonly version = nextTemplateVersion++;
  readonly #entries: TemplatePageEntries<CachedEntry>;
  readonly #hidden: TemplatePageEntries<true> | undefined;
  readonly resolveTemplate: (block: SceneBlock) => TemplateAppearance | undefined;

  readonly resolvePageTemplate = (page: ReadonlyScenePage, index: number, state: string) => {
    const entry = templatePageEntryAt(this.#entries, page, index);
    if (entry?.appearance && entry.block.state === state && sameEntity(entry.block.entity, page.blockAt(index)?.entity)) {
      return entry.appearance;
    }
  };

  constructor(entries: TemplatePageEntries<CachedEntry> = new Map(),
    pending?: { hidden: TemplatePageEntries<true>; lookup: TemplateSnapshot["resolveTemplate"] }) {
    this.#entries = entries;
    this.#hidden = pending?.hidden;
    this.resolveTemplate = pending?.lookup ?? (block => {
      const entry = templatePageEntry(entries, block);
      if (entry?.block.state === block.state && sameEntity(entry.block.entity, block.entity)) return entry.appearance;
    });
  }

  pending(changes: readonly TemplateChange[]) {
    // The lookup already misses when given a changed block. Record that interim
    // absence for the next diff while preserving the renderer's lookup and caches.
    const hidden = new Map<ScenePageKey, Map<number, true>>();
    for (const [position] of changes) {
      if (templatePageEntry(this.#entries, position)?.appearance) addTemplatePageEntry(hidden, position, true);
    }
    return hidden.size ? new TemplateSnapshot(this.#entries, { hidden, lookup: this.resolveTemplate }) : this;
  }

  replace(changes: readonly TemplateChange[], decoded: ReadonlyMap<SceneBlock, TemplateAppearance>, count: number, supported: number): TemplateResult {
    const replacements: [Position, CachedEntry | undefined][] = [];
    for (const [position, block] of changes) {
      const previous = templatePageEntry(this.#entries, position);
      const appearance = block && decoded.get(block);
      count += Number(Boolean(appearance)) - Number(Boolean(previous?.appearance));
      supported += Number(Boolean(block)) - Number(Boolean(previous));
      replacements.push([position, block && { block, appearance }]);
    }
    const entries = replaceTemplatePageEntries(this.#entries, replacements);
    return { snapshot: entries === this.#entries ? this : new TemplateSnapshot(entries), count, supported };
  }

  dirtyPagesSince(previous: TemplateSnapshot) {
    // With a shared lookup, the scene patch already covers every appearance
    // that became unavailable or reappeared because a block changed.
    if (previous.resolveTemplate === this.resolveTemplate) return [];
    const pages = new Set<ScenePageKey>();
    const compare = (key: ScenePageKey) => {
      const before = previous.#entries.get(key), after = this.#entries.get(key);
      const hiddenBefore = previous.#hidden?.get(key), hiddenAfter = this.#hidden?.get(key);
      if (before === after && hiddenBefore === hiddenAfter) return;
      const coords = scenePageCoordsFromKey(key);
      const visit = (index: number) => {
        const oldAppearance = hiddenBefore?.has(index) ? undefined : before?.get(index)?.appearance;
        const appearance = hiddenAfter?.has(index) ? undefined : after?.get(index)?.appearance;
        if (sameAppearance(oldAppearance, appearance)) return;
        const { x, y, z } = scenePagePosition(coords, index);
        for (const dirty of dirtyScenePagesForCell(x, y, z)) pages.add(dirty);
      };
      if (after) for (const index of after.keys()) visit(index);
      if (before) for (const index of before.keys()) if (!after?.has(index)) visit(index);
    };
    for (const key of this.#entries.keys()) compare(key);
    for (const key of previous.#entries.keys()) if (!this.#entries.has(key)) compare(key);
    return [...pages];
  }
}

const emptySnapshot = new TemplateSnapshot();

function coldTemplates(source: TemplateSource): ReadyTemplates | PendingTemplates {
  const { scene, dataVersion } = source;
  const blocks = queryTemplates(scene, dataVersion);
  if (!blocks.length) return { ...source, ready: true, snapshot: emptySnapshot, count: 0, supported: 0 };
  return {
    ready: false, snapshot: emptySnapshot,
    async resolve(signal) {
      signal?.throwIfAborted();
      const decoded = await resolveSupportedTemplates(blocks, dataVersion, signal);
      signal?.throwIfAborted();
      const entries = new Map<ScenePageKey, Map<number, CachedEntry>>();
      for (const block of blocks) addTemplatePageEntry(entries, block, { block, appearance: decoded.get(block) });
      return { ...source, ready: true, snapshot: new TemplateSnapshot(entries), count: decoded.size, supported: blocks.length };
    },
  };
}

function patchTemplates(source: TemplateSource, baseline: ReadyTemplates, effects: ScenePatchEffects): ReadyTemplates | PendingTemplates {
  const { scene, dataVersion } = source;
  const changes: TemplateChange[] = [], blocks: SceneBlock[] = [];
  for (const { position, before, after } of effects.cells) {
    const supported = Boolean(after && blockTemplate(after.state, dataVersion));
    if (!supported && !(before && blockTemplate(before.state, dataVersion))) continue;
    const { x, y, z } = position;
    const block = supported ? scene.query.blockAt(x, y, z) : undefined;
    if (block) blocks.push(block);
    changes.push([position, block]);
  }
  const finish = (decoded: ReadonlyMap<SceneBlock, TemplateAppearance>): ReadyTemplates => ({
    ...source, ready: true, ...baseline.snapshot.replace(changes, decoded, baseline.count, baseline.supported),
  });
  if (!changes.length) return { ...baseline, ...source };
  if (!blocks.length) return finish(empty);
  return {
    ready: false, snapshot: baseline.snapshot.pending(changes),
    async resolve(signal) {
      signal?.throwIfAborted();
      const decoded = await resolveSupportedTemplates(blocks, dataVersion, signal);
      signal?.throwIfAborted();
      return finish(decoded);
    },
  };
}

/** Capture borrowed inputs against a committed baseline before decode work is scheduled. */
export function collectSceneTemplates(scene: PageScene, dataVersion?: number, baseline?: ReadyTemplates): ReadyTemplates | PendingTemplates {
  if (baseline?.scene === scene && baseline.dataVersion === dataVersion) return baseline;
  const projectId = scene.query.token.projectId;
  const source = { scene, dataVersion, projectId };
  if (baseline?.projectId === projectId && baseline.dataVersion === dataVersion) {
    const effects = scene.effectsSince(baseline.scene);
    if (effects) return patchTemplates(source, baseline, effects);
  }
  return coldTemplates(source);
}

export async function prepareQueryTemplates(scene: PageScene, dataVersion?: number, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const work = collectSceneTemplates(scene, dataVersion);
  const { snapshot, count } = work.ready ? work : await work.resolve(signal);
  signal?.throwIfAborted();
  return { resolveTemplate: count ? snapshot.resolveTemplate : emptyLookup,
    resolvePageTemplate: count ? snapshot.resolvePageTemplate : emptyLookup, templateVersion: snapshot.version,
    templateCount: count, templatesReady: true,
    mayHaveTemplate: (state: string) => Boolean(blockTemplate(state, dataVersion)) };
}

export async function resolveTemplateAppearances(blocks: readonly SceneBlock[], dataVersion?: number, signal?: AbortSignal) {
  if (signal?.aborted) return empty;
  const supported = blocks.filter(block => blockTemplate(block.state, dataVersion));
  return resolveSupportedTemplates(supported, dataVersion, signal);
}

async function resolveSupportedTemplates(supported: readonly SceneBlock[], dataVersion: number | undefined, signal?: AbortSignal) {
  const map = new Map<SceneBlock, TemplateAppearance>();
  for (let start = 0; !signal?.aborted && start < supported.length; start += 128) {
    const batch = supported.slice(start, start + 128);
    const appearances = await Promise.all(batch.map(block => decode(block, dataVersion)));
    if (signal?.aborted) return empty;
    appearances.forEach((appearance, index) => { if (appearance) map.set(batch[index], appearance); });
    if (start + 128 < supported.length) await new Promise<void>(resolve => setTimeout(resolve, 0));
  }
  return !signal?.aborted && map.size ? map : empty;
}
