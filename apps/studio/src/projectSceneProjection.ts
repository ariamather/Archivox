import { ScenePageDirectory, ScenePageRoot, createCandidatePageRoot, scenePageCoordsFromKey, ScenePageIndex, summarizeScenePatches,
  type Position, type SceneBlock, type SceneHistory, type SceneOverlay,
  type ScenePageKey, type ScenePageSource, type ScenePatch, type ScenePatchEffects, type SceneQueryHandle, type SceneQueryRevision } from "../../../packages/core/src/index.ts";
import { blockTemplate } from "../../../packages/mod-resources/src/block-templates.ts";
import { isCircuitCandidate } from "./redstone.ts";
import { perf } from "./perf.ts";
import { addTemplatePageEntry, replaceTemplatePageEntries, type TemplatePageEntries } from "./templatePageEntries.ts";

type Scene = SceneHistory | SceneOverlay;
type ConfirmedHead = { id: string; generation: number; revision: number };
type Transition = ScenePatch | readonly ScenePatch[];

export type PageScene = {
  readonly query: SceneQueryHandle;
  readonly templateCells: TemplatePageEntries<true>;
  readonly patchMode: "cold" | "patch" | "token";
  readonly patchEffects?: ScenePatchEffects;
  effectsSince(previous: PageScene): ScenePatchEffects | undefined;
};

export type ProjectSceneProjection = PageScene & Pick<Scene, "version" | "latestVersion" | "revision" | "blockRevision" | "blockCount" |
  "canUndo" | "canRedo" | "blocks" | "parts" | "blockAt" | "workflowState" | "entryMeta" | "titleAtVersion"> & {
  readonly hasCircuitCandidates: boolean;
};

const emptySource: ScenePageSource = { forEachBlock() {} };
const emptyToken: SceneQueryRevision = { projectId: "", confirmedGeneration: 0, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 };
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

class ScenePages {
  readonly index = new ScenePageIndex(emptySource, emptyToken);
  templates: TemplatePageEntries<true> = new Map();
  circuitCount = 0;
  sequence = 0;
  updates = new Map<number, ScenePatchEffects>();

  rebuild(source: ScenePageSource, token: SceneQueryRevision) {
    const templates = new Map<ScenePageKey, Map<number, true>>();
    let circuitCount = 0;
    this.index.rebuild({ forEachBlock: visit => source.forEachBlock(block => {
      const kind = classify(block.state);
      if (kind.template) addTemplatePageEntry(templates, block, true);
      if (kind.circuit) circuitCount++;
      visit(block);
    }) }, token);
    this.templates = templates;
    this.circuitCount = circuitCount;
    this.updates.clear();
    return this.publish("cold");
  }

  advance(token: SceneQueryRevision, transition?: Transition) {
    let effects: ScenePatchEffects;
    if (!transition) ({ effects } = this.index.updateToken(token));
    else if ("kind" in transition) ({ effects } = this.index.applyPatch(transition, token));
    else ({ effects } = this.index.revertPatches(transition, token));

    const templates: [Position, true | undefined][] = [];
    for (const { position, before, after } of effects.cells) {
      const old = before && classify(before.state);
      const next = after && classify(after.state);
      this.circuitCount += Number(Boolean(next?.circuit)) - Number(Boolean(old?.circuit));
      if (Boolean(old?.template) !== Boolean(next?.template)) templates.push([position, next?.template ? true : undefined]);
    }
    this.templates = replaceTemplatePageEntries(this.templates, templates);
    return this.publish(effects.cells.length || Array.isArray(transition) ? "patch" : "token", effects);
  }

  publish(patchMode: PageScene["patchMode"], patchEffects?: ScenePatchEffects): PageScene {
    const sequence = ++this.sequence;
    if (patchEffects) this.updates.set(sequence, patchEffects);
    // React may coalesce queue acknowledgements or multiple edits into one commit.
    this.updates.delete(sequence - 64);
    // React's development profiler enumerates old props after the index invalidates them.
    // Keep the borrowed properties accessible through the protocol without exposing them to that diff.
    const properties = Object.getOwnPropertyDescriptors(this.index.handle());
    for (const property of Object.values(properties)) property.enumerable = false;
    const query = Object.freeze(Object.defineProperties({} as SceneQueryHandle, properties));
    const result: PageScene = {
      query, templateCells: this.templates, patchMode, patchEffects,
      effectsSince: previous => {
        const prior = pageSources.get(previous);
        if (prior?.pages !== this || prior.sequence >= sequence) return;
        if (prior.sequence === sequence - 1) return patchEffects;
        const changes: ScenePatchEffects[] = [];
        let totalCells = 0;
        for (let step = prior.sequence + 1; step <= sequence; step++) {
          const effects = this.updates.get(step);
          if (!effects) return;
          if (effects.cells.length) {
            changes.push(effects);
            totalCells += effects.cells.length;
          }
        }
        if (changes.length === 1) return changes[0];
        // Fall back to a cold load before allocating a second large set of coalesced changes.
        if (totalCells > 500_000) return;
        const cells = changes.flatMap(effects => effects.cells);
        return summarizeScenePatches({ kind: "move", from: emptyHead, to: emptyHead, cells, parts: [] });
      },
    };
    pageSources.set(result, { pages: this, sequence });
    return result;
  }
}

const emptyHead = { revision: 0, blockRevision: 0, cursor: 0, latestVersion: 0 };
const pageSources = new WeakMap<PageScene, { pages: ScenePages; sequence: number }>();
export const emptyScene = new ScenePages().publish("cold");

export function createPageScene(source: ScenePageSource, token = emptyToken): PageScene {
  return new ScenePages().rebuild(source, token);
}

export function createEditablePageScene(source: ScenePageSource, token: SceneQueryRevision) {
  const pages = new ScenePages();
  return {
    initial: pages.rebuild(source, token),
    apply: (nextToken: SceneQueryRevision, patch: ScenePatch) => pages.advance(nextToken, patch),
  };
}

export function arrayPageScene(blocks: readonly SceneBlock[], token = emptyToken): PageScene {
  return createPageScene({ forEachBlock: visit => blocks.forEach(visit) }, token);
}

export type ImmutablePageScene = PageScene & {
  readonly pageRoot: ScenePageRoot;
  readonly templateCells: ScenePageDirectory<ReadonlyMap<number, true>>;
};

const noEffects = () => undefined;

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

function projectImmutablePages(root: ScenePageRoot, base = new ScenePageDirectory<ReadonlyMap<number, true>>(),
  signal?: AbortSignal): ImmutablePageScene {
  let templates = base;
  for (const key of root.changedPageKeys()) {
    signal?.throwIfAborted();
    const coords = scenePageCoordsFromKey(key);
    const entries = templateEntries(root.matchingIndices(coords, templateState));
    if (entries !== base.at(coords)) templates = templates.withPage(coords, entries);
  }
  return Object.freeze({ pageRoot: root, query: root.query, templateCells: templates, patchMode: "cold", effectsSince: noEffects });
}

export function confirmedPageScene(source: ScenePageSource, token: SceneQueryRevision): ImmutablePageScene {
  return projectImmutablePages(ScenePageRoot.from(source, token));
}

export function confirmedPatchScene(base: ImmutablePageScene, patch: ScenePatch | undefined, token: SceneQueryRevision) {
  const root = base.pageRoot.applyPatch(patch, token);
  return projectImmutablePages(root, base.templateCells);
}

export function candidatePageScene(base: ImmutablePageScene, changes: readonly SceneBlock[], token: SceneQueryRevision,
  signal?: AbortSignal): ImmutablePageScene {
  return projectImmutablePages(createCandidatePageRoot(base.pageRoot, changes, token, signal), base.templateCells, signal);
}

export function materializeScene(query: SceneQueryHandle, sorted = false): SceneBlock[] {
  const blocks: SceneBlock[] = [];
  query.forEachBlock(block => blocks.push(block));
  return sorted ? blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z) : blocks;
}

export function lazySceneBlocks(query: SceneQueryHandle) {
  return memoize(() => {
    perf?.count("sceneBlocksMaterialized");
    return materializeScene(query, true);
  });
}

export function projectSceneProjection(scene: Scene, confirmed: ConfirmedHead, previous?: ProjectSceneProjection,
  transition?: Transition, rebuild = false): ProjectSceneProjection {
  const { revision, blockRevision, version, latestVersion, blockCount } = scene;
  const token: SceneQueryRevision = { projectId: confirmed.id, confirmedGeneration: confirmed.generation, confirmedRevision: confirmed.revision,
    draftRevision: revision, blockRevision, cursor: version };
  const pages = (previous && pageSources.get(previous)?.pages) ?? new ScenePages();
  const view = !previous || rebuild ? pages.rebuild(scene, token) : pages.advance(token, transition);
  const forward = transition && "kind" in transition ? transition : undefined;
  const reusable = rebuild || transition !== forward ? undefined : previous;
  const parts = reusable && !forward?.parts.length ? reusable.parts : memoize(scene.parts.bind(scene));
  const workflowState = reusable && !forward?.workflow ? reusable.workflowState : memoize(scene.workflowState.bind(scene));
  const blocks = lazySceneBlocks(view.query);
  const projection: ProjectSceneProjection = {
    ...view, version, latestVersion, revision, blockRevision, blockCount,
    hasCircuitCandidates: pages.circuitCount > 0, canUndo: version > 0, canRedo: version < latestVersion,
    blocks, parts, workflowState,
    blockAt: ({ x, y, z }) => view.query.blockAt(x, y, z),
    entryMeta: scene.entryMeta.bind(scene),
    titleAtVersion: scene.titleAtVersion.bind(scene),
  };
  pageSources.set(projection, pageSources.get(view)!);
  return projection;
}

function memoize<T>(read: () => T) {
  let source: (() => T) | undefined = read;
  let value: T;
  return () => {
    if (source) {
      value = source();
      source = undefined;
    }
    return value;
  };
}
