import { SceneHistory, ScenePageDirectory, ScenePageRoot, createCandidatePageRoot, scenePageCoordsFromKey, summarizeScenePatches,
  type ReadonlyScenePage, type SceneBlock, type SceneCellChange, type SceneOverlay,
  type ScenePageKey, type ScenePageSource, type ScenePatch, type ScenePatchEffects, type SceneQueryHandle, type SceneQueryRevision } from "../../../packages/core/src/index.ts";
import { blockTemplate } from "../../../packages/mod-resources/src/block-templates.ts";
import { isCircuitCandidate } from "./redstone.ts";
import { perf } from "./perf.ts";

type Scene = SceneHistory | SceneOverlay;
type ConfirmedHead = { id: string; generation: number; revision: number };
type Transition = ScenePatch | readonly ScenePatch[];

export type PageScene = {
  readonly sitePages?: ReadonlyMap<ScenePageKey, string>;
  readonly pageRoot: ScenePageRoot;
  readonly query: SceneQueryHandle;
  readonly templateCells: ScenePageDirectory<ReadonlyMap<number, true>>;
  readonly hasCircuitCandidates: boolean;
  readonly patchMode: "cold" | "patch" | "token";
  readonly patchEffects?: ScenePatchEffects;
  effectsSince(previous: PageScene): ScenePatchEffects | undefined;
};

export type ImmutablePageScene = PageScene;
export type ProjectSceneProjection = PageScene & Pick<Scene, "version" | "latestVersion" | "revision" | "blockRevision" | "blockCount" |
  "canUndo" | "canRedo" | "blocks" | "parts" | "blockAt" | "workflowState" | "entryMeta" | "titleAtVersion">;

const emptyToken: SceneQueryRevision = { projectId: "", confirmedGeneration: 0, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 };
const emptyHead = { revision: 0, blockRevision: 0, cursor: 0, latestVersion: 0 };
const noEffects = () => undefined;
const regularState = new Map<string, { template: boolean; circuit: boolean }>();

function classify(state: string) {
  let result = regularState.get(state);
  if (!result) {
    result = { template: Boolean(blockTemplate(state)), circuit: isCircuitCandidate(state) };
    if (regularState.size >= 2048) regularState.delete(regularState.keys().next().value!);
    regularState.set(state, result);
  }
  return result;
}

function templateEntries(indices: Iterable<number>): ReadonlyMap<number, true> | undefined {
  const map = new Map<number, true>();
  for (const index of indices) map.set(index, true);
  if (!map.size) return;
  const view: ReadonlyMap<number, true> = Object.freeze({
    size: map.size, get: map.get.bind(map), has: map.has.bind(map), keys: map.keys.bind(map),
    values: map.values.bind(map), entries: map.entries.bind(map), [Symbol.iterator]: map.entries.bind(map),
    forEach(visit: (value: true, index: number, owner: ReadonlyMap<number, true>) => void, thisArg?: unknown) {
      map.forEach((value, index) => visit.call(thisArg, value, index, view));
    },
  });
  return view;
}

const templateState = (state: string) => classify(state).template;
const circuitState = (state: string) => classify(state).circuit;
type PageKind = { templates?: ReadonlyMap<number, true>; circuit?: true };
const pageKinds = new WeakMap<ReadonlyScenePage, PageKind>();
const emptyKind: PageKind = {};
const emptyTemplates = new ScenePageDirectory<ReadonlyMap<number, true>>();
const emptyCircuits = new ScenePageDirectory<true>();
const circuitPages = new WeakMap<PageScene, ScenePageDirectory<true>>();

function pageKind(root: ScenePageRoot, key: ScenePageKey): PageKind {
  const page = root.page(key);
  if (!page) return emptyKind;
  let kind = pageKinds.get(page);
  if (!kind) {
    kind = { templates: templateEntries(root.matchingIndices(page, templateState)),
      circuit: root.matchingIndices(page, circuitState).next().done ? undefined : true };
    pageKinds.set(page, kind);
  }
  return kind;
}

function sameTemplateEntries(a: ReadonlyMap<number, true> | undefined, b: ReadonlyMap<number, true> | undefined) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const index of a.keys()) if (!b.has(index)) return false;
  return true;
}

export function previewTemplateCells(root: ScenePageRoot, source: PageScene["templateCells"], coveredPages: Iterable<ScenePageKey>,
  base = source, dirtyPages = coveredPages): PageScene["templateCells"] {
  // Only pages written by the current cover can differ from the source.
  const overrides = new Map<ScenePageKey, ReadonlyMap<number, true> | undefined>();
  for (const key of coveredPages) {
    const { templates } = pageKind(root, key);
    if (!sameTemplateEntries(templates, source.get(key))) overrides.set(key, templates);
  }
  if (!overrides.size) return source;

  let templates = base;
  for (const key of dirtyPages) {
    const coords = scenePageCoordsFromKey(key);
    const entries = overrides.has(key) ? overrides.get(key) : source.at(coords);
    if (!sameTemplateEntries(entries, templates.at(coords))) templates = templates.withPage(coords, entries);
  }
  return templates;
}

/** Projects only page classifications. Geometry is always the pinned Core root. */
export function pageSceneFromRoot(root: ScenePageRoot, base?: PageScene, keys: Iterable<ScenePageKey> = base ? root.changedPageKeys() : root.pageKeys(),
  effectsSince: PageScene["effectsSince"] = noEffects, patchEffects?: ScenePatchEffects,
  { signal, templateCells }: { signal?: AbortSignal; templateCells?: PageScene["templateCells"] } = {}): PageScene {
  let templates = templateCells ?? base?.templateCells ?? emptyTemplates;
  let circuits = base ? circuitPages.get(base)! : emptyCircuits;
  for (const key of keys) {
    signal?.throwIfAborted();
    if (base && root.page(key) === base.pageRoot.page(key)) continue;
    const coords = scenePageCoordsFromKey(key);
    const kind = pageKind(root, key);
    if (!templateCells && !sameTemplateEntries(kind.templates, templates.at(coords))) templates = templates.withPage(coords, kind.templates);
    if (kind.circuit !== circuits.at(coords)) circuits = circuits.withPage(coords, kind.circuit);
  }
  const view: PageScene = Object.freeze({ pageRoot: root, query: root.query, templateCells: templates,
    hasCircuitCandidates: circuits.size > 0,
    patchMode: patchEffects ? patchEffects.cells.length ? "patch" : "token" : "cold", patchEffects, effectsSince });
  circuitPages.set(view, circuits);
  return view;
}

export function sceneCellEffects(cells: readonly SceneCellChange[]) {
  return summarizeScenePatches({ kind: "move", from: emptyHead, to: emptyHead, cells, parts: [] });
}

const maxDeltaSteps = 64;
const maxDeltaCells = 192_000;
// Estimated retained bytes, including legacy array and string storage.
const maxDeltaBytes = 40 * 1024 * 1024;
type Delta = { effects: ScenePatchEffects; bytes: number };
type DeltaEntry = Delta & { from: object };
type DeltaHistory = { stamp: object; trail: readonly DeltaEntry[] };
const noDelta: Delta = { effects: sceneCellEffects([]), bytes: 256 };
const deltas = new WeakMap<PageScene, DeltaHistory>();

function blockDeltaBytes(block: SceneCellChange["before"]) {
  if (!block) return 0;
  // Charge UTF-16 state text and room for the legacy number array's slots and spare capacity.
  return 64 + 2 * block.state.length + (block.entity ? 64 + 16 * block.entity.length : 0);
}

function boundedDelta(transition?: Transition): Delta | undefined {
  if (!transition) return noDelta;
  let bytes = noDelta.bytes;
  let count = 0;
  const forward = "kind" in transition;
  const patches: ScenePatch[] = [];
  for (const { from, to, cells } of forward ? [transition] : transition) {
    count += cells.length;
    if (count > maxDeltaCells) return;
    for (const { before, after } of cells) {
      // Include the result array slot, change record and position object.
      bytes += 112 + blockDeltaBytes(before) + blockDeltaBytes(after);
      if (bytes > maxDeltaBytes) return;
    }
    patches.push({ kind: "move", from, to, cells, parts: [] });
  }
  const effects = summarizeScenePatches(patches, forward ? "forward" : "reverse");
  for (const key of effects.dirtyPages) bytes += 64 + 2 * key.length;
  if (bytes > maxDeltaBytes) return;
  return { effects, bytes };
}

function retainDelta(prior: DeltaHistory, delta: Delta): DeltaEntry[] {
  let count = delta.effects.cells.length;
  let bytes = delta.bytes;
  let start = prior.trail.length;
  const first = Math.max(0, start - (maxDeltaSteps - 1));
  while (start > first) {
    const entry = prior.trail[start - 1];
    count += entry.effects.cells.length;
    bytes += entry.bytes;
    if (count > maxDeltaCells || bytes > maxDeltaBytes) break;
    start--;
  }
  return [...prior.trail.slice(start), { from: prior.stamp, ...delta }];
}

// This closure captures only the bounded trail. Stamps have no reference back to their views.
function effectsFromTrail(trail: readonly DeltaEntry[]): PageScene["effectsSince"] {
  return earlier => {
    const stamp = deltas.get(earlier)?.stamp;
    const start = trail.findIndex(row => row.from === stamp);
    if (start < 0) return;
    const changes = trail.slice(start).filter(row => row.effects.cells.length);
    if (!changes.length) return noDelta.effects;
    if (changes.length === 1) return changes[0].effects;
    return sceneCellEffects(changes.flatMap(row => row.effects.cells));
  };
}

function deltaView(root: ScenePageRoot, previous?: PageScene, delta?: Delta) {
  const prior = previous && deltas.get(previous);
  const trail = prior && delta ? retainDelta(prior, delta) : [];
  const effects = delta?.effects;
  const view = pageSceneFromRoot(root, delta ? previous : undefined, effects?.dirtyPages, effectsFromTrail(trail), effects);
  deltas.set(view, { stamp: {}, trail });
  return view;
}

export const emptyScene = deltaView(ScenePageRoot.fromPages([], emptyToken));

export function createPageScene(source: ScenePageSource, token = emptyToken): PageScene {
  const root = source instanceof ScenePageRoot && source.token === token ? source : ScenePageRoot.from(source, token);
  return deltaView(root);
}

export function createEditablePageScene(source: ScenePageSource, token: SceneQueryRevision) {
  const initial = createPageScene(source, token);
  let current = initial;
  return {
    initial,
    apply(nextToken: SceneQueryRevision, patch: ScenePatch) {
      current = deltaView(current.pageRoot.applyPatch(patch, nextToken), current, boundedDelta(patch));
      return current;
    },
  };
}

export function arrayPageScene(blocks: readonly SceneBlock[], token = emptyToken): PageScene {
  return createPageScene({ forEachBlock: visit => blocks.forEach(visit) }, token);
}

export function confirmedPageScene(source: ScenePageSource, token: SceneQueryRevision): ImmutablePageScene {
  return source instanceof SceneHistory ? pageSceneFromRoot(captureConfirmedPages(source, token)) : createPageScene(source, token);
}

function captureConfirmedPages(history: SceneHistory, token: SceneQueryRevision) {
  return history.capture({ ...token, blockRevision: history.blockRevision });
}

export function confirmedPatchScene(base: ImmutablePageScene, patch: ScenePatch | undefined, token: SceneQueryRevision,
  history?: SceneHistory) {
  if (!history) return pageSceneFromRoot(base.pageRoot.applyPatch(patch, token), base);
  return pageSceneFromRoot(captureConfirmedPages(history, token), base, patch ? summarizeScenePatches(patch).dirtyPages : []);
}

export function candidatePageScene(base: ImmutablePageScene, changes: readonly SceneBlock[], token: SceneQueryRevision,
  signal?: AbortSignal): ImmutablePageScene {
  return pageSceneFromRoot(createCandidatePageRoot(base.pageRoot, changes, token, signal), base, undefined, noEffects, undefined, { signal });
}

export function materializeScene(query: SceneQueryHandle, sorted = false): SceneBlock[] {
  const blocks: SceneBlock[] = [];
  query.forEachBlock(block => blocks.push(block));
  return sorted ? blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z) : blocks;
}

export function lazySceneBlocks(query: SceneQueryHandle) {
  let blocks: SceneBlock[] | undefined;
  return () => {
    if (!blocks) {
      perf?.count("sceneBlocksMaterialized");
      blocks = materializeScene(query, true);
    }
    return blocks;
  };
}

export function projectSceneProjection(scene: Scene, confirmed: ConfirmedHead, previous?: ProjectSceneProjection,
  transition?: Transition, rebuild = false): ProjectSceneProjection {
  const { revision, blockRevision, version, latestVersion, blockCount } = scene;
  const token: SceneQueryRevision = { projectId: confirmed.id, confirmedGeneration: confirmed.generation, confirmedRevision: confirmed.revision,
    draftRevision: revision, blockRevision, cursor: version };
  const base = rebuild ? undefined : previous;
  const view = deltaView(scene.capture(token), base, base && boundedDelta(transition));
  const forward = transition && "kind" in transition ? transition : undefined;
  const reusable = transition === forward ? base : undefined;
  const parts = reusable && !forward?.parts.length ? reusable.parts : pin(scene.parts());
  const workflowState = reusable && !Object.hasOwn(forward ?? {}, "workflow") ? reusable.workflowState : pin(scene.workflowState());
  const entry = scene.entryMeta(version);
  const projection: ProjectSceneProjection = {
    ...view, version, latestVersion, revision, blockRevision, blockCount,
    canUndo: version > 0, canRedo: version < latestVersion,
    blocks: lazySceneBlocks(view.query), parts, workflowState,
    blockAt: ({ x, y, z }) => view.query.blockAt(x, y, z),
    // React may still render this projection after its overlay advances to another cursor.
    entryMeta: position => position === version ? structuredClone(entry) : scene.entryMeta(position),
    titleAtVersion: scene.titleAtVersion.bind(scene),
  };
  circuitPages.set(projection, circuitPages.get(view)!);
  deltas.set(projection, deltas.get(view)!);
  return projection;
}

function pin<T>(value: T) {
  return () => value;
}
