import { SCENE_PAGE_VOLUME, ScenePageIndex, scenePageCoords, scenePageCoordsFromKey, scenePageKey,
  summarizeScenePatches, type ClipBounds, type ReadonlyScenePage, type SceneBlock, type Position,
  type SceneBlockVisitor, type SceneCellChange, type SceneLayerVisitor, type ScenePageKey, type SceneQueryHandle,
  type SceneQueryRevision } from "../../../../packages/core/src/index.ts";
import { encodeBlock } from "../../../../packages/core/src/sceneOverlay.ts";
import { blockTemplate } from "../../../../packages/mod-resources/src/block-templates.ts";
import { buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import type { PageScene } from "../projectSceneProjection.ts";
import { replaceTemplatePageEntries, templatePageEntry } from "../templatePageEntries.ts";

type OverlayCell = { position: Position; after?: SceneBlock };
type SceneOverlay = {
  source: PageScene;
  changes: readonly SceneBlock[];
  cells: ReadonlyMap<string, OverlayCell>;
  revision: number;
};
const overlays = new WeakMap<PageScene, SceneOverlay>();
const previewHead = { revision: 0, blockRevision: 0, cursor: 0, latestVersion: 0 };
let overlayRevision = Number.MIN_SAFE_INTEGER;

function borrowPreviewPage(base: SceneQueryHandle, page: ReadonlyScenePage): ReadonlyScenePage {
  return Object.freeze({
    get px() { void base.token; return page.px; },
    get py() { void base.token; return page.py; },
    get pz() { void base.token; return page.pz; },
    get nonEmptyCount() { void base.token; return page.nonEmptyCount; },
    get paletteSize() { void base.token; return page.paletteSize; },
    stateIdAt(index: number) { void base.token; return page.stateIdAt(index); },
    stateForId(id: number) { void base.token; return page.stateForId(id); },
    blockAt(index: number) { void base.token; return page.blockAt(index); },
    exportSnapshot() { void base.token; return page.exportSnapshot(); },
  });
}

function overlayQuery(base: SceneQueryHandle, token: SceneQueryRevision, cells: ReadonlyMap<string, OverlayCell>): SceneQueryHandle {
  const pageCells = new Map<ScenePageKey, Map<string, OverlayCell>>();
  const layerDeltas = new Map<number, number>();
  const added: SceneBlock[] = [];
  let blockCount = base.blockCount;
  for (const [key, cell] of cells) {
    const { position: { x, y, z }, after } = cell;
    const pageKey = scenePageKey(scenePageCoords(x, y, z));
    let changes = pageCells.get(pageKey);
    if (!changes) pageCells.set(pageKey, changes = new Map());
    changes.set(key, cell);
    const before = base.blockAt(x, y, z);
    if (!before && after) added.push(after);
    const delta = Number(Boolean(after)) - Number(Boolean(before));
    blockCount += delta;
    if (delta) layerDeltas.set(y, (layerDeltas.get(y) ?? 0) + delta);
  }

  const copy = ({ x, y, z, state, entity }: SceneBlock): SceneBlock => ({ x, y, z, state, ...(entity && { entity: entity.slice() }) });
  const patchedPages = new Map<ScenePageKey, ReadonlyScenePage | undefined>();
  const pageAt = (px: number, py: number, pz: number) => {
    const placed = base.pageAt(px, py, pz);
    const key = scenePageKey({ px, py, pz });
    const changes = pageCells.get(key);
    if (!changes) return placed;
    if (!patchedPages.has(key)) {
      const patch = new ScenePageIndex({ forEachBlock(visit) {
        if (placed) for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
          const block = placed.blockAt(index);
          if (block && !changes.has(buildPositionKey(block))) visit(block);
        }
        for (const { after } of changes.values()) if (after) visit(after);
      } }, token);
      const page = patch.handle().pageAt(px, py, pz);
      patchedPages.set(key, page && borrowPreviewPage(base, page));
    }
    return patchedPages.get(key);
  };
  function* pageKeys() {
    for (const key of base.pageKeys()) {
      if (!pageCells.has(key) || pageAt(...pageCoordinates(key))) yield key;
    }
    for (const key of pageCells.keys()) {
      const coords = pageCoordinates(key);
      if (!base.pageAt(...coords) && pageAt(...coords)) yield key;
    }
  }
  function placedVisitor(visit: SceneBlockVisitor): SceneBlockVisitor {
    return block => {
      const cell = cells.get(buildPositionKey(block));
      if (!cell) visit(block);
      else if (cell.after) visit(copy(cell.after));
    };
  }
  const view: SceneQueryHandle = {
    get token() { void base.token; return token; },
    get blockCount() { void base.token; return blockCount; },
    pageAt, pageKeys,
    blockAt(x, y, z) {
      void base.token;
      const cell = cells.get(buildPositionKey({ x, y, z }));
      return cell ? cell.after && copy(cell.after) : base.blockAt(x, y, z);
    },
    forEachBlock(visit) {
      base.forEachBlock(placedVisitor(visit));
      for (const block of added) { visit(copy(block)); void base.token; }
    },
    forEachInBounds(bounds: ClipBounds, visit) {
      base.forEachInBounds(bounds, placedVisitor(visit));
      const { minX, maxX, minY, maxY, minZ, maxZ } = bounds;
      for (const block of added) {
        const { x, y, z } = block;
        if (x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ) {
          visit(copy(block));
          void base.token;
        }
      }
    },
    forEachInLayer(y, visit) {
      base.forEachInLayer(y, placedVisitor(visit));
      for (const block of added) if (block.y === y) { visit(copy(block)); void base.token; }
    },
    layerCount(y) { return base.layerCount(y) + (layerDeltas.get(y) ?? 0); },
    forEachLayer(visit: SceneLayerVisitor) {
      base.forEachLayer((y, count) => {
        count += layerDeltas.get(y) ?? 0;
        if (count > 0) visit(y, count);
      });
      for (const [y, count] of layerDeltas) if (count > 0 && !base.layerCount(y)) { visit(y, count); void base.token; }
    },
    exportSnapshot() {
      return { token: view.token, blockCount, pages: Array.from(pageKeys(), key => pageAt(...pageCoordinates(key))!.exportSnapshot()) };
    },
  };
  // React's development profiler can enumerate props after their borrow expires.
  const descriptors = Object.getOwnPropertyDescriptors(view);
  for (const descriptor of Object.values(descriptors)) descriptor.enumerable = false;
  return Object.freeze(Object.defineProperties({} as SceneQueryHandle, descriptors));
}

function pageCoordinates(key: ScenePageKey): [number, number, number] {
  const { px, py, pz } = scenePageCoordsFromKey(key);
  return [px, py, pz];
}

function previewTemplateCells(source: PageScene, cells: ReadonlyMap<string, OverlayCell>, previous?: PageScene) {
  const replacements: [Position, true | undefined][] = [];
  const base = source.templateCells;
  let hasOverrides = false;
  for (const { position, after } of cells.values()) {
    const member = after && blockTemplate(after.state) ? true : undefined;
    replacements.push([position, member]);
    hasOverrides ||= templatePageEntry(base, position) !== member;
  }
  if (!hasOverrides) return base;
  // For an unchanged source membership, share the prior cover's unaffected leaves.
  const prior = previous && overlays.get(previous);
  if (previous && prior?.source.templateCells === base) {
    for (const [key, { position }] of prior.cells) {
      if (!cells.has(key)) replacements.push([position, templatePageEntry(base, position)]);
    }
    return replaceTemplatePageEntries(previous.templateCells, replacements);
  }
  return replaceTemplatePageEntries(base, replacements);
}

/** Project preview changes against the live project index without rebuilding its ordinary pages. */
export function overlayPageScene(source: PageScene, changes: readonly SceneBlock[], previous?: PageScene): PageScene {
  const prior = previous && overlays.get(previous);
  if (previous && prior?.source === source && prior.changes === changes) return previous;
  if (!changes.length && !prior) return source;
  const cells = new Map(changes.map(block => [buildPositionKey(block), {
    position: { x: block.x, y: block.y, z: block.z }, after: block.state === "minecraft:air" ? undefined : block,
  }]));
  const effectsSince = (previousScene: PageScene) => {
    const old = overlays.get(previousScene);
    const oldSource = old?.source ?? previousScene;
    const baseEffects = source !== oldSource ? source.effectsSince(oldSource) : undefined;
    if (source !== oldSource && !baseEffects) return;
    const baseCells = new Map(baseEffects?.cells.map(cell => [buildPositionKey(cell.position), cell]));
    const affected = new Set([...baseCells.keys(), ...old?.cells.keys() ?? [], ...cells.keys()]);
    const changed: SceneCellChange[] = [];
    for (const key of affected) {
      const base = baseCells.get(key), from = old?.cells.get(key), to = cells.get(key);
      const position = (base ?? from ?? to)!.position;
      const placed = !base && (!from || !to) && source.query.blockAt(position.x, position.y, position.z);
      const before = from ? from.after && encodeBlock(from.after) : base ? base.before : placed ? encodeBlock(placed) : undefined;
      const after = to ? to.after && encodeBlock(to.after) : base ? base.after : placed ? encodeBlock(placed) : undefined;
      changed.push({ position, before, after });
    }
    return summarizeScenePatches({ kind: "move", from: previewHead, to: previewHead, cells: changed, parts: [] });
  };
  const patchEffects = previous && effectsSince(previous);
  const token = source.query.token;
  const revision = cells.size ? prior && patchEffects && !patchEffects.cells.length ? prior.revision : overlayRevision++ : token.blockRevision;
  const scene: PageScene = {
    query: cells.size ? overlayQuery(source.query, { ...token, blockRevision: revision }, cells) : source.query,
    templateCells: previewTemplateCells(source, cells, previous),
    patchMode: patchEffects ? patchEffects.cells.length ? "patch" : "token" : "cold",
    patchEffects,
    effectsSince,
  };
  overlays.set(scene, { source, cells, changes, revision });
  return scene;
}
