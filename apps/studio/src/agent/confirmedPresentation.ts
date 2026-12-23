import { clipBoundsFromBox, type SceneBlock } from "../../../../packages/core/src/index.ts";
import type { ScopedEditContext } from "../../../../packages/agent-tools/src/index.ts";
import type { ConfirmedReadSnapshot } from "../project/confirmedRead.ts";
import { readForTool, readToolMask, sceneToolBudget } from "../sceneToolRead.ts";
import type { emptyBuildScope, BuildContext } from "../buildContext.ts";
import type { AgentEditor, LiveBuildContext } from "./buildSnapshot.ts";
import { sameUnitVersion } from "../../../../packages/agent-tools/src/unit-binding.ts";

function freezeBlocks(blocks: readonly SceneBlock[]) {
  for (const block of blocks) {
    const entity = block.entity;
    // Typed arrays remain writable, so keep the owned bytes behind a copying accessor.
    if (entity) Object.defineProperty(block, "entity", { get: () => entity.slice() });
    Object.freeze(block);
  }
  return Object.freeze(blocks);
}

function snapshotMask(source?: ReadonlySet<string>): ReadonlySet<string> | undefined {
  if (!source) return undefined;
  const mask = new Set(source);
  const view: ReadonlySet<string> = Object.freeze({
    size: mask.size, has: mask.has.bind(mask), keys: mask.keys.bind(mask), values: mask.values.bind(mask),
    entries: mask.entries.bind(mask), [Symbol.iterator]: mask.values.bind(mask),
    forEach(visit: (value: string, key: string, owner: ReadonlySet<string>) => void, thisArg?: unknown) {
      mask.forEach(value => visit.call(thisArg, value, value, view));
    },
  });
  return view;
}

function snapshotRange(range: BuildContext["writeRange"]): BuildContext["writeRange"];
function snapshotRange(range: BuildContext["canvasRange"]): BuildContext["canvasRange"];
function snapshotRange(range: BuildContext["canvasRange"]) {
  return range ? Object.freeze({ min: Object.freeze({ ...range.min }), max: Object.freeze({ ...range.max }) }) : range;
}

/** Copy the committed presentation fields. The editor's non-enumerable borrows stay behind. */
export function pinnedBuildSnapshot(build: LiveBuildContext, snapshot: ConfirmedReadSnapshot, scope: typeof emptyBuildScope,
  selection: AgentEditor["selection"], selectionRevision: number) {
  const { pageScene, parts, size, cursor, latestVersion, head } = snapshot;
  const budget = sceneToolBudget("Agent build snapshot");
  let pinnedBlocks: readonly SceneBlock[];
  const context = { ...build, ...scope, expandable: scope.unitScope ? false : build.expandable,
    writeRange: snapshotRange(scope.writeRange), writeMask: snapshotMask(scope.writeMask),
    parts, size, capacity: snapshot.capacity, title: head.summary.title, revision: head.generation,
    timeline: { position: cursor, latestPosition: latestVersion }, canvasRange: snapshotRange(selection.agentRange),
    canvasMask: snapshotMask(selection.mask), selectionRevision, pageScene, query: pageScene.query,
    get blocks() { return pinnedBlocks ??= freezeBlocks(readForTool(pageScene.query, null, budget)); } };
  return Object.freeze(Object.defineProperties(context, { pageScene: { enumerable: false },
    query: { enumerable: false }, blocks: { enumerable: false } }));
}

export function confirmedScope(build: ReturnType<typeof pinnedBuildSnapshot>, session: string): ScopedEditContext {
  const { selectionRevision, canvasRange, canvasMask, writeRange, writeMask, projectBounds, blockCatalog,
    templateDataVersion, expandable, projectId, revision, query } = build;
  const budget = sceneToolBudget("Agent selection");
  return { windowSessionId: session, projectId, generation: revision, selectionRevision, selection: canvasRange ?? null,
    selectionMask: canvasMask, writeRange, writeMask, projectBounds, blockCatalog, templateDataVersion, expandable,
    scene: { blocks: () => [...build.blocks], blockCount: query.blockCount, blockAt: p => query.blockAt(p.x, p.y, p.z),
      readBlocks: range => canvasMask ? readToolMask(query, range, canvasMask, budget) : readForTool(query, clipBoundsFromBox(range), budget) } };
}

export function requireCurrentPresentation(build: ReturnType<typeof pinnedBuildSnapshot>, scope: typeof emptyBuildScope, selectionRevision: number, resourcesCurrent: boolean) {
  if (!resourcesCurrent) throw new Error("方块资源已改变，请重新读取。");
  if (build.contextRevision !== scope.contextRevision || build.selectionRevision !== selectionRevision ||
      !sameUnitVersion(build.unitScope, scope.unitScope)) {
    throw new Error("选区或工程已更改，请重新读取。");
  }
}
