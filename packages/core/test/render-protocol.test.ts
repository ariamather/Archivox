import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  SCENE_PAGE_SHIFT, SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, SceneHistory, SceneOverlay,
  appendAtlasTiles, clipBoundsFromBox, clipKey, createAtlasLayout, dirtyScenePagesForCell, filterKey, filterVersion,
  isBlockVisibleInFilter, isMeshResultCurrent, isOwnerInsideClip, isPresentedReady, isUnfiltered,
  measureMeshResultBytes, normalizeFilterSpec, resizeAtlasSlots, sameFilterSpec, scenePageCoords, scenePageCoordsFromKey,
  scenePageKey, scenePageLocalIndex, scenePageNeighbor, scenePagePosition, summarizeScenePatches,
  type AtlasLayout, type ClipBounds, type MeshBucketBuffers, type MeshJob, type MeshResult, type Position,
  type PresentedToken, type ReadonlyScenePage, type RenderStateToken, type ScenePageSnapshot, type SceneQueryHandle,
  type SceneQuerySnapshot,
} from "../src/index.ts";
import { partMatcher } from "../src/parts.ts";

const stone = "minecraft:stone";
const dirt = "minecraft:dirt";
const air = "minecraft:air";
const point = (x: number, y: number, z: number): Position => ({ x, y, z });
const box = (min: Position, max: Position) => ({ min, max });
const clip = (min: Position, max: Position): ClipBounds => clipBoundsFromBox(box(min, max));
const section = clip(point(-2, -3, -4), point(8, 9, 10));
const ready = { geometry: true, clip: true, material: true, shadow: true };
const target: RenderStateToken = {
  projectId: "project-a", confirmedGeneration: 10, confirmedRevision: 9, draftRevision: 12,
  blockRevision: 8, cursor: 5, filterKey: filterKey(normalizeFilterSpec({ cut: section })),
  filterVersion: filterVersion(normalizeFilterSpec({ cut: section })),
  materialVersion: 3, atlasVersion: 6, clipKey: clipKey(section), shadowVersion: 4,
};
const presented: PresentedToken = { ...target, ready };

test("16³ pages use floor division and X/Z/Y local indices", () => {
  assert.equal(SCENE_PAGE_SHIFT, 4);
  assert.equal(SCENE_PAGE_SIZE, 16);
  assert.equal(SCENE_PAGE_VOLUME, 4096);
  assert.equal(scenePageLocalIndex(1, 0, 0), 1);
  assert.equal(scenePageLocalIndex(0, 0, 1), 16);
  assert.equal(scenePageLocalIndex(0, 1, 0), 256);
  const vectors = [
    [0, 0, 0, "0,0,0", 0],
    [15, 15, 15, "0,0,0", 4095],
    [16, 16, 16, "1,1,1", 0],
    [-1, -1, -1, "-1,-1,-1", 4095],
    [-16, -16, -16, "-1,-1,-1", 0],
    [-17, -17, -17, "-2,-2,-2", 4095],
    [-1, 16, -16, "-1,1,-1", 15],
    [2 ** 40 + 15, -(2 ** 40) - 16, -5, "68719476736,-68719476737,-1", 191],
    [Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 0, "562949953421311,-562949953421312,0", 271],
  ] as const;
  for (const [x, y, z, key, index] of vectors) {
    const page = scenePageCoords(x, y, z);
    assert.equal(scenePageKey(page), key);
    assert.deepEqual(scenePageCoordsFromKey(key), page);
    assert.equal(scenePageLocalIndex(x, y, z), index);
    assert.deepEqual(scenePagePosition(page, index), point(x, y, z));
  }
  assert.deepEqual(scenePageCoords(-0, -0, -0), scenePageCoords(0, 0, 0));
  assert.throws(() => scenePagePosition({ px: 0, py: 0, pz: 0 }, 4096), RangeError);
});

test("a cell dirties the owner and only the face neighbors across page edges", () => {
  const origin = { px: 0, py: 0, pz: 0 };
  const axes = ["x", "y", "z"] as const;
  for (const axis of axes) {
    for (const sign of [-1, 1] as const) {
      const edge = { ...point(7, 7, 7), [axis]: sign === -1 ? 0 : 15 };
      const neighbor = scenePageNeighbor(origin, axis, sign);
      assert.deepEqual(neighbor, { ...origin, [`p${axis}`]: sign });
      assert.deepEqual(dirtyScenePagesForCell(edge.x, edge.y, edge.z), ["0,0,0", scenePageKey(neighbor)]);
    }
  }
  assert.deepEqual(dirtyScenePagesForCell(7, 7, 7), ["0,0,0"]);
  assert.deepEqual(dirtyScenePagesForCell(15, 7, 0), ["0,0,0", "1,0,0", "0,0,-1"]);
  assert.deepEqual(dirtyScenePagesForCell(15, 0, 15), ["0,0,0", "1,0,0", "0,-1,0", "0,0,1"]);
  assert.deepEqual(dirtyScenePagesForCell(-1, -16, -17), ["-1,-1,-2", "0,-1,-2", "-1,-2,-2", "-1,-1,-1"]);
});

test("SceneOverlay append and move map to net dirty pages, occupancy and entity changes", () => {
  const center = point(2, 2, 2);
  const corner = point(15, 15, 15);
  const nextPage = point(16, 15, 15);
  const history = new SceneHistory([{ ...center, state: stone, entity: new Uint8Array([1, 2]) }]);
  const overlay = new SceneOverlay(history);
  const first = overlay.stageEdit({ blocks: [
    { ...corner, state: dirt }, { ...corner, state: stone }, { ...nextPage, state: stone },
    { ...center, state: stone, entity: new Uint8Array([1, 3]) },
  ] })!;
  const append = summarizeScenePatches(first);
  assert.deepEqual(append.cells, first.cells);
  assert.deepEqual(append.cells.map(change => change.position), [corner, nextPage, center]);
  assert.deepEqual(append.cells[2].after?.entity, [1, 3]);
  assert.equal(append.added, 2);
  assert.equal(append.changed, 1);
  assert.equal(append.removed, 0);
  assert.equal(append.blockCountDelta, 2);
  assert.deepEqual(append.dirtyPages, ["0,0,0", "1,0,0", "0,1,0", "0,0,1", "1,1,0", "1,0,1"]);

  const second = overlay.stageEdit({ blocks: [
    { ...corner, state: air }, { ...center, state: stone, entity: new Uint8Array([1, 2]) },
  ] })!;
  const combined = summarizeScenePatches([first, second]);
  assert.equal(combined.added, 1);
  assert.equal(combined.changed, 0);
  assert.deepEqual(combined.cells.map(change => change.position), [nextPage]);
  assert.deepEqual(combined.dirtyPages, ["1,0,0", "0,0,0", "1,1,0", "1,0,1"]);
  const reverse = summarizeScenePatches([first, second], "reverse");
  assert.deepEqual(reverse.cells, [{ position: nextPage, before: { ...nextPage, state: stone }, after: undefined }]);
  assert.equal(reverse.blockCountDelta, -1);
  assert.deepEqual(reverse.dirtyPages, combined.dirtyPages);

  const move = overlay.stageMove(0)!;
  assert.equal(move.kind, "move");
  assert.deepEqual(summarizeScenePatches(move), reverse);
  assert.throws(() => summarizeScenePatches([first, move]), /contiguous/);
  for (const value of [first, second, move, append, combined, reverse]) {
    assert.deepEqual(structuredClone(value), value);
  }
});

test("non-block patches and fully cancelled patch chains leave no mesh pages dirty", () => {
  const p = point(16, 1, 2);
  const overlay = new SceneOverlay(new SceneHistory());
  const empty = { cells: [], dirtyPages: [], added: 0, removed: 0, changed: 0, blockCountDelta: 0 };
  const metadata = overlay.stageRetitle("A", "B")!;
  const part = overlay.stageEdit({ partChanges: [{ id: "part", name: "Part", min: p, max: p }] })!;
  const workflow = overlay.stageEdit({ workflow: { guides: [], ownership: [] }, meta: { marker: "empty block change" } })!;
  const add = overlay.stageEdit({ blocks: [{ ...p, state: stone }] })!;
  const remove = overlay.stageEdit({ blocks: [{ ...p, state: air }] })!;
  const rewind = overlay.stageMove(0)!;
  assert.equal(add.to.blockRevision, add.from.blockRevision + 1);
  assert.equal(rewind.to.blockRevision, rewind.from.blockRevision);
  for (const input of [[], metadata, part, workflow, rewind, [add, remove], [metadata, part, workflow, add, remove, rewind]] as const) {
    assert.deepEqual(summarizeScenePatches(input), empty);
  }
  assert.equal(overlay.stageEdit({ blocks: [{ ...p, state: air }] }), undefined);
  assert.equal(summarizeScenePatches([add, remove], "reverse").cells.length, 0);
});

test("filter normalization canonicalizes equivalent bounds, masks, and display defaults", () => {
  const roof = clip(point(-1, -1, -1), point(4, 4, 4));
  const inside = point(2, 2, 2);
  const outside = point(100, 100, 100);
  const named = { ...box(point(0, 0, 0), point(4, 4, 4)), blocks: [stone, dirt, stone] };
  const a = normalizeFilterSpec({
    cut: section, visibleBounds: roof, maxLayer: 2,
    selection: { kind: "blocks", positions: [outside, inside, inside] },
    includeParts: [named, { ...named, boxes: [box(inside, inside)] }],
    hiddenParts: [clip(point(3, 3, 3), point(4, 4, 4)), clip(point(3, 3, 3), point(3, 3, 3))],
    display: { showGround: false, showShadow: true },
  });
  const b = normalizeFilterSpec({
    isolatedPart: clip(point(-1, -1, -1), point(4, 2, 4)),
    selection: { kind: "blocks", positions: [inside, outside] },
    includeParts: [{ ...named, blocks: [dirt, stone] }],
    excludeParts: [box(point(3, 3, 3), point(4, 4, 4))],
    display: { showGrid: true, showGround: false, showShadow: false, showPreview: true, showSelection: true },
  });
  assert.deepEqual(a, b);
  assert(sameFilterSpec(a, b));
  assert.equal(filterKey(a), filterKey(b));
  assert.equal(filterVersion(a), filterVersion(b));
  assert.deepEqual(structuredClone(a), a);
  assert.notEqual(filterKey(a), filterKey({ ...b, display: { ...b.display, showGrid: false } }));
  assert.equal(isBlockVisibleInFilter({ ...inside, state: stone }, a), true);
  assert.equal(isBlockVisibleInFilter({ ...inside, state: "minecraft:water" }, a), false);
  assert.equal(isBlockVisibleInFilter({ ...outside, state: stone }, a), false);

  const empty = normalizeFilterSpec();
  assert(isUnfiltered(empty));
  assert(sameFilterSpec(empty, normalizeFilterSpec({
    cut: clip(point(Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER),
      point(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)),
    maxLayer: null, includeParts: [], hiddenParts: [], selection: null,
  })));
  assert.equal(clipKey(empty.clipBounds), "");
  const displayOnly = normalizeFilterSpec({ display: { showGrid: false } });
  assert(isUnfiltered(displayOnly));
  assert(!sameFilterSpec(empty, displayOnly));
  const noCells = normalizeFilterSpec({ selection: { kind: "blocks", positions: [] } });
  assert(!isUnfiltered(noCells));
  assert(!isBlockVisibleInFilter(inside, noCells));
  assert.throws(() => normalizeFilterSpec({ maxLayer: 1.5 }), RangeError);
  assert.throws(() => normalizeFilterSpec({ selection: { kind: "blocks", positions: [point(0, 1.5, 0)] } }), RangeError);
});

test("named part union, exclusions, state properties, and selection follow Studio visibility", () => {
  const bounds = box(point(0, 0, 0), point(3, 3, 3));
  const only = {
    ...bounds, id: "only", name: "Only", blocks: ["minecraft:oak_log"],
    boxes: [box(point(0, 0, 0), point(0, 3, 3))],
    cells: [point(2, 2, 2)],
  };
  const other = { ...box(point(4, 0, 0), point(5, 1, 1)), id: "other", name: "Other" };
  const hidden = { ...bounds, id: "hide", name: "Hide", cells: [point(0, 1, 1)], blocks: ["minecraft:oak_log"] };
  const selection = { kind: "box", ...box(point(0, 0, 0), point(4, 2, 2)) } as const;
  const filter = normalizeFilterSpec({ includeParts: [only, other], excludeParts: [hidden], selection });
  const isIncluded = [only, other].map(partMatcher);
  const isExcluded = partMatcher(hidden);
  const log = "minecraft:oak_log[axis=x]";
  const cases = [
    { ...point(0, 0, 0), state: log }, { ...point(0, 1, 1), state: log }, { ...point(0, 0, 0), state: stone },
    { ...point(2, 2, 2), state: log }, { ...point(1, 2, 2), state: log }, { ...point(4, 1, 1), state: dirt },
    { ...point(5, 1, 1), state: dirt }, point(0, 2, 1), point(0, 1, 1),
  ];
  for (const p of cases) {
    const studio = isOwnerInsideClip(p, clipBoundsFromBox(selection)) && isIncluded.some(match => match(p)) && !isExcluded(p);
    assert.equal(isBlockVisibleInFilter(p, filter), studio, JSON.stringify(p));
  }
  assert(sameFilterSpec(filter, normalizeFilterSpec({ includeParts: [other, only, other], excludeParts: [hidden, hidden], selection })));
});

test("inclusive clip compares signed integer owners and handles empty intersections", () => {
  for (const p of [point(-2, -3, -4), point(8, 9, 10), point(-2, 9, -4), point(0, 0, 0)]) {
    assert(isOwnerInsideClip(p, section));
  }
  for (const p of [point(-3, 0, 0), point(0, -4, 0), point(0, 0, -5), point(9, 0, 0),
    point(0, 10, 0), point(0, 0, 11), point(0.5, 1, 1), point(Infinity, 1, 1)]) {
    assert(!isOwnerInsideClip(p, section));
  }
  assert(isOwnerInsideClip(point(-50, -50, -50), undefined));
  assert(!isOwnerInsideClip(point(0.5, 0, 0), undefined));

  const a = normalizeFilterSpec({ cut: section, maxLayer: -4 });
  const b = normalizeFilterSpec({ cut: clip(point(3, 3, 3), point(2, 3, 3)) });
  assert(sameFilterSpec(a, b));
  assert(!isOwnerInsideClip(point(0, 0, 0), a.clipBounds));
  assert(isOwnerInsideClip(point(10, -10, 10), normalizeFilterSpec({ maxLayer: -10 }).clipBounds));
  assert(!isOwnerInsideClip(point(10, -9, 10), normalizeFilterSpec({ maxLayer: -10 }).clipBounds));
  assert.deepEqual(structuredClone(section), section);
});

test("atlas append, growth, and sprite reallocation preserve IDs and recompute exact UVs", () => {
  const start = createAtlasLayout(10, 2, 1);
  const full = appendAtlasTiles(start, ["missing", "stone", "missing"]);
  assert.equal(full.atlasVersion, 1);
  assert.equal(full.capacity, 2);
  assert.deepEqual(start.slots, []);
  assert.strictEqual(appendAtlasTiles(full, ["stone", "missing"]), full);
  assert.deepEqual(full.slots[1], {
    tileId: 1, key: "stone", x: 11, y: 1, width: 8, height: 8,
    u0: 11 / 20, v0: 1 - 1 / 10, u1: 19 / 20, v1: 1 - 9 / 10,
  });
  const grown = appendAtlasTiles(full, ["dirt", "stone", "oak", "grass", "oak"]);
  assert.equal(grown.atlasVersion, 2);
  assert.equal(grown.capacity, 8);
  assert.equal(grown.textureWidth, 40);
  assert.equal(grown.textureHeight, 20);
  assert.deepEqual(grown.slots.map(({ tileId, key }) => [tileId, key]),
    [[0, "missing"], [1, "stone"], [2, "dirt"], [3, "oak"], [4, "grass"]]);
  assert.deepEqual(grown.slots[1], {
    ...full.slots[1], u0: 11 / 40, v0: 1 - 1 / 20, u1: 19 / 40, v1: 1 - 9 / 20,
  });
  assert.deepEqual(grown.slots[4], {
    tileId: 4, key: "grass", x: 1, y: 11, width: 8, height: 8,
    u0: 1 / 40, v0: 1 - 11 / 20, u1: 9 / 40, v1: 1 - 19 / 20,
  });
  assert.equal(full.textureWidth, 20);

  const regrown = appendAtlasTiles(grown, ["leaves", "sand", "lava", "water"]);
  assert.equal(regrown.capacity, 32);
  assert.equal(regrown.slots[4].tileId, 4);
  assert.equal(regrown.slots[4].x, 41);
  assert.equal(regrown.slots[4].y, 1);
  const resized = resizeAtlasSlots(regrown, 18);
  assert.equal(resized.textureWidth, 144);
  assert.equal(resized.textureHeight, 72);
  assert.equal(resized.slots[4].tileId, 4);
  assert.equal(resized.slots[4].u0, 73 / 144);
  assert.strictEqual(resizeAtlasSlots(resized, 18), resized);
  assert.throws(() => createAtlasLayout(2), RangeError);
  for (const layout of [start, full, grown, regrown, resized] satisfies AtlasLayout[]) {
    assert.deepEqual(structuredClone(layout), layout);
  }
});

test("mesh intake rejects stale scene, history, filters and material while allowing live atlas relocation", () => {
  const base = { kind: "chunk-base", token: target } as const;
  const cap = { kind: "section-cap", token: target } as const;
  assert(isMeshResultCurrent(target, base));
  assert(isMeshResultCurrent(target, cap));
  for (const next of [
    { projectId: "project-b" }, { confirmedGeneration: 11 }, { confirmedRevision: 10 },
    { draftRevision: 13 }, { blockRevision: 9 }, { cursor: 4 },
    { cursor: 4, draftRevision: 13, blockRevision: 9 }, { cursor: 5, draftRevision: 14, blockRevision: 10 },
    { filterKey: "other filter with same fingerprint" }, { filterVersion: target.filterVersion + 1 }, { materialVersion: 4 },
  ]) {
    assert(!isMeshResultCurrent({ ...target, ...next }, base), JSON.stringify(next));
    assert(!isMeshResultCurrent({ ...target, ...next }, cap), JSON.stringify(next));
  }
  assert(!isMeshResultCurrent({ ...target, clipKey: "" }, cap));
  assert(isMeshResultCurrent({ ...target, clipKey: "" }, base));
  assert(isMeshResultCurrent({ ...target, atlasVersion: 7, shadowVersion: 5 }, base));
  assert(isMeshResultCurrent({ ...target, atlasVersion: 7, shadowVersion: 5 }, cap));
});

test("presentation blocks stale revisions and independently gates requested stages", () => {
  assert(isPresentedReady(target, presented));
  assert(!isPresentedReady(target, undefined));
  for (const next of [
    { projectId: "project-b" }, { confirmedGeneration: 11 }, { confirmedRevision: 10 },
    { draftRevision: 13 }, { cursor: 4 }, { blockRevision: 9 }, { filterKey: "next filter" },
    { filterVersion: target.filterVersion + 1 }, { materialVersion: 4 },
    { atlasVersion: 7 }, { clipKey: "" }, { shadowVersion: 5 },
  ]) {
    assert(!isPresentedReady({ ...target, ...next }, presented), JSON.stringify(next));
  }
  for (const stage of ["geometry", "clip", "material", "shadow"] as const) {
    const incomplete: PresentedToken = { ...presented, ready: { ...ready, [stage]: false } };
    assert(!isPresentedReady(target, incomplete));
    assert(!isPresentedReady(target, incomplete, { [stage]: true }));
    assert(isPresentedReady(target, incomplete, {}));
  }
  assert(isPresentedReady({ ...target, shadowVersion: 5, atlasVersion: 7, clipKey: "" }, presented, { geometry: true }));
  assert(!isPresentedReady({ ...target, materialVersion: 4 }, presented, { geometry: true }));
  assert(!isPresentedReady({ ...target, clipKey: "" }, presented, { shadow: true }));
  assert(isPresentedReady({ ...target, filterKey: "active filter" }, presented, { material: true }));
  assert(!isPresentedReady({ ...target, projectId: "project-b" }, presented, {}));
  assert.deepEqual(structuredClone(presented), presented);
});

function quad(colors: MeshBucketBuffers["colors"], tileIds: MeshBucketBuffers["tileIds"]): MeshBucketBuffers {
  const positions = new Float32Array(15).subarray(3);
  positions.set([15.75, -1, 3, 16.5, -1, 3, 16.5, 0, 3, 15.75, 0, 3]);
  return {
    positions, colors, tileIds, uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
    ownerCoords: new Int32Array([15, -1, 3, 15, -1, 3, 15, -1, 3, 15, -1, 3]),
    indices: new Uint32Array([0, 1, 2, 0, 2, 3]), quadCount: 1, vertexCount: 4,
  };
}

test("mesh jobs, rebased atlas references, both buckets and all bytes round-trip", () => {
  const chunk = { px: 0, py: -1, pz: 0 };
  const jobs: MeshJob[] = [
    { jobId: "base", kind: "chunk-base", chunk, token: target, reason: "patch", priority: 1 },
    { jobId: "cap", kind: "section-cap", clipBounds: section, chunk, token: target, reason: "clip", priority: 2 },
  ];
  for (const job of jobs) assert.deepEqual(structuredClone(job), job);
  const opaque = quad(new Uint8Array(12).fill(255), new Uint16Array(4).fill(1));
  const transparent = quad(new Float32Array(12).fill(0.5), new Uint32Array(4).fill(65536));
  const byteLength = measureMeshResultBytes({ opaque, transparent });
  assert.equal(byteLength, (48 + 12 + 32 + 8 + 48 + 24) + (48 + 48 + 32 + 16 + 48 + 24));
  const bounds = box(point(15.75, -1, 3), point(16.5, 0, 3));
  const results: MeshResult[] = [
    { kind: "chunk-base", jobId: "base", chunkKey: scenePageKey(chunk), token: target, opaque, transparent, bounds, buildMs: 0.25, byteLength },
    { kind: "section-cap", jobId: "cap", chunkKey: null, token: target, opaque, transparent, bounds, buildMs: 0.5, byteLength },
  ];
  for (const result of results) {
    const copy = structuredClone(result);
    assert.deepEqual(copy, result);
    assert.equal(measureMeshResultBytes(copy), result.byteLength);
    for (const bucket of ["opaque", "transparent"] as const) {
      for (const attribute of ["positions", "colors", "tileIds", "uvs", "ownerCoords", "indices"] as const) {
        const actual = copy[bucket][attribute];
        const original = result[bucket][attribute];
        assert.notStrictEqual(actual.buffer, original.buffer);
        assert.deepEqual(new Uint8Array(actual.buffer, actual.byteOffset, actual.byteLength),
          new Uint8Array(original.buffer, original.byteOffset, original.byteLength));
      }
    }
  }
  assert(isOwnerInsideClip(point(opaque.ownerCoords[3], opaque.ownerCoords[4], opaque.ownerCoords[5]), clip(point(15, -1, 3), point(15, -1, 3))));
  assert(opaque.positions[3] > 16);
});

test("query and page snapshots carry compact typed indices and independent block entities", () => {
  const index = scenePageLocalIndex(-1, 2, 16);
  const bytes = new Uint8Array([10, 0, 123]);
  const stateIds = new Uint8Array(SCENE_PAGE_VOLUME);
  stateIds[index] = 1;
  const pageSnapshot: ScenePageSnapshot = {
    px: -1, py: 0, pz: 1, nonEmptyCount: 1, palette: [stone], stateIds, entities: [{ index, bytes }],
  };
  const block = { ...point(-1, 2, 16), state: stone, entity: bytes };
  const page: ReadonlyScenePage = {
    px: -1, py: 0, pz: 1, nonEmptyCount: 1, paletteSize: 1,
    stateIdAt: i => stateIds[i],
    stateForId: id => pageSnapshot.palette[id - 1],
    blockAt: i => i === index ? structuredClone(block) : undefined,
    exportSnapshot: () => structuredClone(pageSnapshot),
  };
  const token = {
    projectId: target.projectId, confirmedGeneration: target.confirmedGeneration, confirmedRevision: target.confirmedRevision,
    draftRevision: target.draftRevision, blockRevision: target.blockRevision, cursor: target.cursor,
  };
  const query: SceneQueryHandle = {
    token, blockCount: 1,
    blockAt: (x, y, z) => x === -1 && y === 2 && z === 16 ? page.blockAt(index) : undefined,
    forEachInBounds: (bounds, visit) => { if (isOwnerInsideClip(block, bounds)) visit(structuredClone(block)); },
    forEachBlock: visit => visit(structuredClone(block)),
    pageAt: (px, py, pz) => px === -1 && py === 0 && pz === 1 ? page : undefined,
    pageKeys: () => [scenePageKey(page)],
    layerCount: y => y === 2 ? 1 : 0,
    forEachInLayer: (y, visit) => { if (y === 2) visit(structuredClone(block)); },
    forEachLayer: visit => visit(2, 1),
    exportSnapshot: (): SceneQuerySnapshot => ({ token: { ...token }, blockCount: 1, pages: [page.exportSnapshot()] }),
  };
  assert.deepEqual([...query.pageKeys()], ["-1,0,1"]);
  assert.equal(query.pageAt(-1, 0, 1)?.stateForId(page.stateIdAt(index)), stone);
  assert.equal(page.stateIdAt(0), 0);
  assert.equal(page.stateForId(0), undefined);
  assert.deepEqual(query.blockAt(-1, 2, 16), block);
  assert.equal(query.layerCount(2), 1);
  const snapshot = query.exportSnapshot();
  const fullPalette = Array.from({ length: 256 }, (_, i) => `test:block_${i}`);
  const wideIds = new Uint16Array(SCENE_PAGE_VOLUME);
  for (let i = 0; i < 256; i++) wideIds[i] = i + 1;
  const wide = { ...pageSnapshot, palette: fullPalette, stateIds: wideIds, entities: [], nonEmptyCount: 256 };
  for (const data of [pageSnapshot, snapshot, wide]) assert.deepEqual(structuredClone(data), data);
  const clone = structuredClone(snapshot);
  clone.pages[0].stateIds[index] = 0;
  clone.pages[0].entities![0].bytes[0] = 99;
  assert.equal(snapshot.pages[0].stateIds[index], 1);
  assert.equal(snapshot.pages[0].entities![0].bytes[0], 10);
  assert.equal(page.stateIdAt(index), 1);
});

test("renderProtocol has no runtime imports and typechecks with an ES-only standard library", () => {
  const path = fileURLToPath(new URL("../src/renderProtocol.ts", import.meta.url));
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.ES2022, true);
  const js = ts.transpileModule(source.text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } });
  assert.doesNotMatch(js.outputText, /\bimport\b|\brequire\s*\(|\bfrom\s+["']/u);
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler, lib: ["lib.es2022.d.ts"], types: [],
    allowImportingTsExtensions: true, strict: true, noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile;
  // The pre-existing SceneHistory type graph uses the platform's native structured clone.
  const normalizePath = (value: string) => value.replaceAll("\\", "/");
  const globals = normalizePath(path.replace(/\.ts$/u, ".test-native.d.ts"));
  host.getSourceFile = (name, version, ...rest) => normalizePath(name) === globals
    ? ts.createSourceFile(name, "declare function structuredClone<T>(value: T): T;", version)
    : getSourceFile(name, version, ...rest);
  const program = ts.createProgram([path, globals], options, host);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(diagnostic => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")), []);
});
