import assert from "node:assert/strict";
import test from "node:test";
import {
  ScenePageIndex, clipKey, filterKey, filterVersion, isMeshResultCurrent, measureMeshResultBytes, normalizeFilterSpec,
} from "../../packages/core/src/index.ts";
import { readBlockPreview, blockPreviewGeometry } from "../../packages/mod-resources/src/models.ts";
import {
  buildSectionCapMesh, createStandardSectionVoxelResolver, SectionCapBuildSession,
} from "../../apps/studio/src/sectionCapMesh.ts";
import { createSectionSnapshotQuery, pickPresentedScene } from "../../apps/studio/src/sectionPicking.ts";

const revision = {
  projectId: "phase3-section-cap", confirmedGeneration: 1, confirmedRevision: 2, draftRevision: 3, blockRevision: 4, cursor: 5,
};
const ready = { geometry: true, clip: true, material: true, shadow: true };
const position = (x, y, z) => ({ x, y, z });
const clip = (minX, minY, minZ, maxX, maxY, maxZ) => ({ minX, minY, minZ, maxX, maxY, maxZ });
const stone = "minecraft:stone";
const block = (x, y, z, state = stone) => ({ x, y, z, state });
const axes = ["x", "y", "z"];
const sides = [
  [0, 1, "maxX"], [0, -1, "minX"], [1, 1, "maxY"], [1, -1, "minY"], [2, 1, "maxZ"], [2, -1, "minZ"],
];
const pointKey = ({ x, y, z }) => [x, y, z].join(",");
const faceKey = (owner, axis, sign) => pointKey(owner) + ":" + axis + ":" + sign;
const size = { width: 8, height: 8, length: 8 };

function indexOf(blocks, token = revision) {
  return new ScenePageIndex({ forEachBlock: visit => { for (const cell of blocks) visit(cell); } }, token);
}

function* volume(bounds, stateAt = () => stone) {
  for (let y = bounds.minY; y <= bounds.maxY; y++) for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
    for (let x = bounds.minX; x <= bounds.maxX; x++) {
      const state = stateAt(x, y, z);
      if (state) yield block(x, y, z, state);
    }
  }
}

function options(handle, filter, overrides = {}) {
  return { handle, filter, token: { ...handle.token, materialVersion: 9, atlasVersion: 11, shadowVersion: 7,
    filterKey: filterKey(filter), filterVersion: filterVersion(filter), clipKey: clipKey(filter.clipBounds) },
  jobId: "cap-job", ...overrides };
}

function forClip(handle, cut, overrides) {
  return options(handle, normalizeFilterSpec({ cut }), overrides);
}

function meshQuads({ opaque, transparent }) {
  const result = [];
  for (const bucket of [opaque, transparent]) {
    assert.equal(bucket.positions.length, bucket.quadCount * 12);
    assert.equal(bucket.colors.length, bucket.quadCount * 12);
    assert.equal(bucket.uvs.length, bucket.quadCount * 8);
    assert.equal(bucket.ownerCoords.length, bucket.quadCount * 12);
    assert.equal(bucket.tileIds.length, bucket.quadCount * 4);
    assert.equal(bucket.indices.length, bucket.quadCount * 6);
    for (let quad = 0; quad < bucket.quadCount; quad++) {
      const first = quad * 4;
      const points = [];
      const [x, y, z] = bucket.ownerCoords.slice(first * 3, first * 3 + 3);
      const tileId = bucket.tileIds[first];
      for (let vertex = first; vertex < first + 4; vertex++) {
        assert.deepEqual([...bucket.ownerCoords.slice(vertex * 3, vertex * 3 + 3)], [x, y, z]);
        assert.equal(bucket.tileIds[vertex], tileId);
        points.push([...bucket.positions.slice(vertex * 3, vertex * 3 + 3)]);
      }
      assert.deepEqual([...bucket.indices.slice(quad * 6, quad * 6 + 6)], [first, first + 1, first + 2, first, first + 2, first + 3]);
      result.push({ owner: { x, y, z }, tileId, points, transparent: bucket === transparent,
        color: [...bucket.colors.slice(first * 3, first * 3 + 3)], uvs: [...bucket.uvs.slice(first * 2, first * 2 + 8)] });
    }
  }
  return result;
}

function axisAlignedFace({ points, owner }) {
  const [a, b, , d] = points;
  const axis = a.findIndex((component, index) => points.every(point => point[index] === component));
  assert.notEqual(axis, -1);
  const u = (axis + 1) % 3, v = (axis + 2) % 3;
  const sign = Math.sign((b[u] - a[u]) * (d[v] - a[v]) - (b[v] - a[v]) * (d[u] - a[u]));
  assert.notEqual(sign, 0);
  return { axis, sign, plane: a[axis] - owner[axes[axis]] };
}

function assertCubeFaces(result, expected) {
  const actual = new Set();
  for (const quad of meshQuads(result)) {
    const { axis, sign, plane } = axisAlignedFace(quad);
    assert.equal(plane, sign > 0 ? 1 : 0);
    const key = faceKey(quad.owner, axis, sign);
    assert(!actual.has(key), "Duplicate cap " + key);
    actual.add(key);
  }
  assert.deepEqual(actual, expected);
}

function expectedCubeFaces(bounds, occupied) {
  const expected = new Set();
  for (const owner of volume(bounds, (x, y, z) => occupied(x, y, z) ? stone : undefined)) {
    for (const [axis, sign, bound] of sides) {
      const coords = axes.map(key => owner[key]);
      if (coords[axis] !== bounds[bound]) continue;
      coords[axis] += sign;
      if (occupied(...coords)) expected.add(faceKey(owner, axis, sign));
    }
  }
  return expected;
}

function guardQueries(handle, bounds) {
  const regions = [];
  const points = [];
  return {
    regions, points,
    handle: {
      ...handle,
      forEachBlock() { assert.fail("No whole-scene traversal"); },
      forEachInLayer() { assert.fail("No whole-layer traversal"); },
      pageKeys() { assert.fail("No page-directory traversal"); },
      forEachInBounds(region, visit) {
        assert(region.minX >= bounds.minX && region.maxX <= bounds.maxX);
        assert(region.minY >= bounds.minY && region.maxY <= bounds.maxY);
        assert(region.minZ >= bounds.minZ && region.maxZ <= bounds.maxZ);
        assert(sides.some(([axis, , key]) => {
          const suffix = axes[axis].toUpperCase();
          return region["min" + suffix] === bounds[key] && region["max" + suffix] === bounds[key];
        }), "Every query must stay on an original cut boundary");
        regions.push(region);
        handle.forEachInBounds(region, visit);
      },
      blockAt(x, y, z) {
        points.push([x, y, z]);
        return handle.blockAt(x, y, z);
      },
    },
  };
}

function preview(elements) {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkGYAAAAASUVORK5CYII=", "base64");
  return readBlockPreview({ variants: { "": { model: "test:block/shape" } } }, {
    "assets/test/models/block/shape.json": new TextEncoder().encode(JSON.stringify({ elements, textures: { side: "test:block/side" } })),
    "assets/test/textures/block/side.png": png,
  }, new Map());
}

function ray(x, y, z, dx, dy, dz) {
  return { origin: position(x, y, z), direction: position(dx, dy, dz) };
}

function pick(state, viewRay, overrides = {}) {
  return pickPresentedScene({ handle: state.handle, filter: state.filter, presented: { ...state.token, ready },
    size, ground: 0, ray: viewRay, resolver: state.resolver, ...overrides });
}

function hit(x, y, z, axis, sign, plane) {
  const adjacent = position(x, y, z);
  adjacent[axes[axis]] += sign;
  return { x, y, z, adjacent, face: { axis, sign, plane } };
}

test("solid cut adds exactly the six hidden sides, including three distinct faces at every corner", () => {
  const source = clip(0, 0, 0, 4, 4, 4);
  const bounds = clip(1, 1, 1, 3, 3, 3);
  const guarded = guardQueries(indexOf(volume(source)).handle(), bounds);
  const state = forClip(guarded.handle, bounds);
  const result = buildSectionCapMesh(state);
  assert.equal(result.kind, "section-cap");
  assert.equal(result.jobId, "cap-job");
  assert.equal(result.chunkKey, null);
  assert.deepEqual(result.bounds, { min: position(1, 1, 1), max: position(4, 4, 4) });
  assert.equal(result.transparent.quadCount, 0);
  assert.equal(result.opaque.quadCount, 54);
  assertCubeFaces(result, expectedCubeFaces(bounds, () => true));
  const quads = meshQuads(result);
  const countAt = (x, y, z) => quads.filter(quad => pointKey(quad.owner) === pointKey(position(x, y, z))).length;
  for (const x of [1, 3]) for (const y of [1, 3]) for (const z of [1, 3]) assert.equal(countAt(x, y, z), 3);
  assert.equal(countAt(1, 3, 2), 2);
  assert.equal(countAt(2, 2, 2), 0);
  assert(guarded.regions.length > 0);

  const copied = structuredClone(result);
  assert.deepEqual(copied, result);
  assert.notStrictEqual(copied.opaque.ownerCoords.buffer, result.opaque.ownerCoords.buffer);
  assert.equal(copied.byteLength, measureMeshResultBytes(copied));
  assert.equal(copied.byteLength, 54 * 172);
  assert.equal(isMeshResultCurrent(state.token, copied), true);
});

test("shell-room cuts only connected partition faces and retains base faces along empty space", () => {
  const source = clip(0, 0, 0, 159, 31, 159);
  const occupied = (x, y, z) => x >= 0 && x <= 159 && y >= 0 && y <= 31 && z >= 0 && z <= 159
    && (x === 0 || x === 159 || y === 0 || y === 31 || z === 0 || z === 159 || x % 40 === 0 && !(y < 4 && Math.abs(z - 80) <= 2));
  const handle = indexOf(volume(source, (x, y, z) => occupied(x, y, z) && stone)).handle();
  assert.equal(handle.blockCount, 84_455);
  const bounds = clip(39, 2, 3, 80, 29, 156);
  const result = buildSectionCapMesh(forClip(handle, bounds));
  assert.equal(result.opaque.quadCount, 718);
  assertCubeFaces(result, expectedCubeFaces(bounds, occupied));
  assert(meshQuads(result).every(quad => axisAlignedFace(quad).axis !== 0));
  assert(!meshQuads(result).some(quad => quad.owner.y === 2 && Math.abs(quad.owner.z - 80) <= 2));
});

test("checkerboard, visible scene edges, mask-hidden neighbors, and empty clips need no caps", () => {
  const source = clip(-2, -2, -2, 4, 4, 4);
  const cut = clip(-1, -1, -1, 3, 3, 3);
  const handle = indexOf(volume(source, (x, y, z) => (x + y + z) % 2 === 0 ? stone : undefined)).handle();
  assert.equal(buildSectionCapMesh(forClip(handle, cut)).bounds, null);
  assert.equal(buildSectionCapMesh(forClip(handle, source)).byteLength, 0);
  assert.equal(buildSectionCapMesh(forClip(handle, clip(2, 2, 2, 1, 1, 1))).byteLength, 0);
  assert.equal(buildSectionCapMesh(forClip(handle, null)).byteLength, 0);
  const solid = indexOf([block(1, 1, 1), block(2, 1, 1)]).handle();
  const hideNeighbor = normalizeFilterSpec({ cut: clip(1, 1, 1, 1, 1, 1),
    excludeParts: [{ min: position(2, 1, 1), max: position(2, 1, 1) }] });
  assert.equal(buildSectionCapMesh(options(solid, hideNeighbor)).byteLength, 0);
  const hideOwner = normalizeFilterSpec({ cut: clip(1, 1, 1, 1, 1, 1),
    excludeParts: [{ min: position(1, 1, 1), max: position(1, 1, 1) }] });
  assert.equal(buildSectionCapMesh(options(solid, hideOwner)).byteLength, 0);
  assert.throws(() => new SectionCapBuildSession(options(solid, hideOwner, { token: options(solid, hideNeighbor).token })), /token/);
});

test("a max-layer filter scans its single scene-bounded plane, including negative coordinates", () => {
  const sceneBounds = clip(-2, -2, -2, 2, 2, 2);
  const handle = indexOf(volume(sceneBounds)).handle();
  const filter = normalizeFilterSpec({ maxLayer: -1 });
  const expect = clip(-2, -2, -2, 2, -1, 2);
  const guarded = guardQueries(handle, expect);
  const result = buildSectionCapMesh(options(guarded.handle, filter, { sceneBounds }));
  assert.equal(result.opaque.quadCount, 25);
  assert(guarded.regions.every(region => region.minY === -1 && region.maxY === -1));
  assertCubeFaces(result, expectedCubeFaces(expect, (x, y, z) => [x, y, z].every(value => value >= -2 && value <= 2)));
});

test("same transparent material culls, different transparent material leaves the original face", () => {
  const glass = "minecraft:glass";
  const ice = "minecraft:ice";
  const leaves = "minecraft:oak_leaves";
  const water = "minecraft:water";
  const pairs = [
    [glass, glass], [glass, "minecraft:red_stained_glass"], [glass, ice], [ice, ice], [leaves, leaves], [water, water],
    [stone, glass], [glass, stone],
  ];
  const source = pairs.flatMap(([inside, outside], z) => [block(1, 1, z, inside), block(2, 1, z, outside)]);
  const handle = indexOf(source).handle();
  const state = forClip(handle, clip(1, 1, 0, 1, 1, pairs.length - 1));
  const result = buildSectionCapMesh(state);
  assert.equal(result.opaque.quadCount, 0);
  assert.equal(result.transparent.quadCount, 5);
  const faces = meshQuads(result);
  assert.deepEqual(faces.map(quad => quad.owner.z), [0, 3, 4, 5, 7]);
  assert.equal(faces[0].tileId, faces[4].tileId);
  assert.notEqual(faces[0].tileId, faces[1].tileId);
  assert(faces.every(quad => quad.transparent && axisAlignedFace(quad).sign === 1));
  for (const z of [0, 1]) assert.deepEqual(pick(state, ray(3, 1.5, z + 0.5, -1, 0, 0)), hit(1, 1, z, 0, 1, 1));
});

test("slab, stair, lamp and template caps preserve real box extents, material and owner-local UVs", () => {
  const tileSpecs = [];
  const resolver = createStandardSectionVoxelResolver({
    resolveTileId(spec) { tileSpecs.push(spec); return spec.id === "minecraft:oak_log" ? 70_000 : 17; },
    templateFor: owner => owner.state === "test:template" ? { boxes: [{
      min: [0, 0.125, 0.25], max: [1, 0.625, 0.75], material: "minecraft:oak_log[axis=x]", uvOffset: [0, 0.25, 0],
      key: "piece", faceMask: 1,
    }] } : undefined,
  });
  const ownerStates = [
    "minecraft:stone_slab[type=bottom]", "minecraft:stone_stairs[facing=east,half=bottom,shape=straight]",
    "minecraft:redstone_lamp[lit=true]", "test:template", "minecraft:redstone_wire[power=15,east=side]",
  ];
  const handle = indexOf(ownerStates.flatMap((state, z) => [block(1, 1, z, state), block(2, 1, z)])).handle();
  const state = forClip(handle, clip(1, 1, 0, 1, 1, 4), { resolver });
  const result = buildSectionCapMesh(state);
  const faces = meshQuads(result);
  assert(result.opaque.tileIds instanceof Uint32Array);
  assert.equal(measureMeshResultBytes(result), result.byteLength);
  assert.deepEqual(faces.map(quad => quad.owner.z), [0, 1, 1, 1, 1, 2, 3]);
  assert.equal(Math.max(...faces[0].points.map(point => point[1])), 1.5);
  assert.deepEqual(new Set(faces.slice(1, 5).map(quad => JSON.stringify(quad.points))).size, 4);
  assert(faces.every(quad => axisAlignedFace(quad).axis === 0 && axisAlignedFace(quad).sign === 1));
  assert.deepEqual(faces[5].color, [240, 240, 240]);
  assert.deepEqual(tileSpecs.at(-2), { id: "minecraft:redstone_lamp", variant: "redstone-lamp-lit" });
  assert.deepEqual(tileSpecs.at(-1), { id: "minecraft:oak_log", variant: "end" });
  assert.equal(faces[6].tileId, 70_000);
  assert.deepEqual(faces[6].uvs, [0.25, 0.625, 0.25, 0.125, 0.75, 0.125, 0.75, 0.625]);

  assert.deepEqual(pick(state, ray(1.2, 4, 0.25, 0, -1, 0)), hit(1, 1, 0, 1, 1, 0.5));
  assert.deepEqual(pick(state, ray(1.25, 4, 1.25, 0, -1, 0)), hit(1, 1, 1, 1, 1, 0.5));
  assert.deepEqual(pick(state, ray(1.75, 4, 1.25, 0, -1, 0)), hit(1, 1, 1, 1, 1, 1));
  assert.deepEqual(pick(state, ray(1.83, 4, 4.5, 0, -1, 0)), hit(1, 1, 4, 1, 1, 1 / 32));
  assert.equal(tileSpecs.length, faces.length, "Picking does not resolve or allocate atlas tiles");
});

test("authored overhang faces stay whole, and rotated faces use their real triangles", () => {
  const overhangState = "test:overhang", rotatedState = "test:rotated";
  const model = preview([{ from: [0, 2, 0], to: [24, 14, 16], shade: false, faces: {
    west: { texture: "#side", cullface: "west" }, east: { texture: "#side" }, up: { texture: "#side" },
    north: { texture: "#side", cullface: "north" },
  } }]);
  const rotated = preview([{ from: [3, 3, 6], to: [13, 13, 11], rotation: { origin: [8, 8, 8], axis: "y", angle: 22.5 },
    faces: { north: { texture: "#side", cullface: "north", uv: [2, 4, 14, 12] } } }]);
  const resolver = createStandardSectionVoxelResolver({
    previews: new Map([[overhangState, model], [rotatedState, rotated]]),
    resolveTileId(spec) { assert(spec.texture instanceof Uint8Array); return 81; },
  });
  const kept = position(1, 1, 1), removed = position(2, 1, 3);
  const cells = [block(1, 1, 1, overhangState), block(0, 1, 1), block(1, 1, 0),
    block(2, 1, 3, overhangState), block(1, 1, 4, rotatedState), block(1, 1, 3)];
  const handle = indexOf(cells).handle();
  const state = forClip(handle, clip(1, 1, 1, 1, 1, 4), { resolver });
  const result = buildSectionCapMesh(state);
  const quads = meshQuads(result);
  // The rotated neighbor is retained here. The overhang's north cap keeps its protruding corner.
  assert.equal(quads.length, 2);
  assert(quads.every(quad => pointKey(quad.owner) === pointKey(kept) && quad.tileId === 81));
  assert.deepEqual(quads[0].color, [255, 255, 255]);
  assert.equal(result.bounds.max.x, 2.5);
  const overhangs = [kept, removed];
  assert.deepEqual(pick(state, ray(2.25, 3, 1.5, 0, -2, 0), { overhangs }), hit(1, 1, 1, 1, 1, 0.875));
  assert.deepEqual(pick(state, ray(3.5, 1.5, 1.5, -1, 0, 0), { overhangs }), hit(1, 1, 1, 0, 1, 1.5));
  assert.deepEqual(pick(state, ray(2.25, 3, 3.5, 0, -1, 0), { overhangs }),
    { x: 2, y: -1, z: 3, adjacent: position(2, 0, 3) });

  const rotatedCut = forClip(handle, clip(1, 1, 4, 1, 1, 4), { resolver });
  const [authored] = meshQuads(buildSectionCapMesh(rotatedCut));
  assert(authored.points[0][2] !== authored.points[2][2]);
  assert.deepEqual(new Set(authored.uvs), new Set([0.125, 0.25, 0.875, 0.75]));
  const original = blockPreviewGeometry(rotated, rotatedState).boxes[0];
  assert.deepEqual(pick(rotatedCut, ray(1.5, 1.5, 2.7, 0, 0, 1)), hit(1, 1, 4, 2, -1, original.min[2]));
  assert.equal(pick(rotatedCut, ray(1.16, 1.5, 2.7, 0, 0, 1)), null);
});

test("a custom face exposed by two removed neighbors is emitted once and still respects a retained blocker", () => {
  const standard = createStandardSectionVoxelResolver();
  const resolver = { ...standard, isFaceVisible(voxel, boxIndex, faceIndex, neighbor) {
    if (voxel.block.state !== "test:multi") return standard.isFaceVisible(voxel, boxIndex, faceIndex, neighbor);
    if (faceIndex !== 0) return false;
    const east = neighbor(0), top = neighbor(2);
    return !east && !top;
  } };
  const handle = indexOf([block(1, 1, 1, "test:multi"), block(2, 1, 1), block(1, 2, 1)]).handle();
  const both = buildSectionCapMesh(forClip(handle, clip(1, 1, 1, 1, 1, 1), { resolver }));
  assert.equal(both.opaque.quadCount, 1);
  const one = buildSectionCapMesh(forClip(handle, clip(1, 1, 1, 1, 2, 1), { resolver }));
  assert.equal(one.opaque.quadCount, 0);
});

test("large cap advances across frame budgets, matches all synchronous buffers, and drops replaced jobs", t => {
  const source = clip(0, 0, 0, 65, 33, 65);
  const bounds = clip(1, 1, 1, 64, 32, 64);
  const handle = indexOf(volume(source)).handle();
  const guarded = guardQueries(handle, bounds);
  const state = forClip(guarded.handle, bounds);
  const sync = buildSectionCapMesh(forClip(handle, bounds));
  const session = new SectionCapBuildSession(state);
  assert.equal(guarded.regions.length, 0);
  const { elapsedMs, ...paused } = session.step({ maxMs: 0, maxCells: 259 });
  assert.deepEqual(paused, { done: false, processedCells: 0, emittedQuads: 0 });
  assert(elapsedMs >= 0);

  let frames = 0, cells = 0, emitted = 0, maxElapsedMs = 0;
  while (!session.result) {
    const progress = session.step({ maxCells: 259, maxMs: frames === 0 ? 0.001 : Infinity });
    assert(progress.processedCells > 0 && progress.processedCells <= 259);
    assert.equal(progress.done, session.result !== null);
    frames++;
    cells += progress.processedCells;
    emitted += progress.emittedQuads;
    maxElapsedMs = Math.max(maxElapsedMs, progress.elapsedMs);
  }
  const result = session.result;
  assert.equal(cells, 16_384);
  assert.equal(emitted, 16_384);
  assert.equal(result.opaque.quadCount, 16_384);
  assert.equal(result.byteLength, 2_818_048);
  assert(frames > 60);
  assert.deepEqual({ ...result, buildMs: 0 }, { ...sync, buildMs: 0 });
  assert.deepEqual(structuredClone(result), result);
  assert.equal(measureMeshResultBytes(result), result.byteLength);
  assert.deepEqual(session.step(), { done: true, processedCells: 0, emittedQuads: 0, elapsedMs: 0 });

  const replaced = new SectionCapBuildSession(state);
  assert.equal(replaced.step({ maxCells: 10 }).emittedQuads, 10);
  replaced.cancel();
  assert.equal(replaced.result, null);
  assert.equal(replaced.cancelled, true);
  assert.deepEqual(replaced.step(), { done: true, processedCells: 0, emittedQuads: 0, elapsedMs: 0 });
  const replacement = buildSectionCapMesh(forClip(handle, clip(1, 1, 1, 2, 2, 2), { jobId: "replacement" }));
  assert.equal(replacement.opaque.quadCount, 24);
  assert.equal(replacement.jobId, "replacement");
  assert(!isMeshResultCurrent(replacement.token, result));

  t.diagnostic("64×32×64 retained: " + emitted + " quads, " + result.byteLength + " bytes, "
    + sync.buildMs.toFixed(3) + " ms sync, " + result.buildMs.toFixed(3) + " ms across " + frames
    + " frames (max step " + maxElapsedMs.toFixed(3) + " ms)");
});

test("rapid A–B–A picking is bound to the drawn tokens, with exact cut faces and ground fallback", () => {
  const overhangState = "test:overhang";
  const model = preview([{ from: [0, 0, 0], to: [24, 16, 16], faces: {
    up: { texture: "#side" }, east: { texture: "#side" },
  } }]);
  const resolver = createStandardSectionVoxelResolver({ previews: new Map([[overhangState, model]]) });
  const overhangOwner = position(1, 1, 3);
  const index = indexOf([block(0, 1, 1), block(1, 1, 1), block(2, 1, 1), block(3, 1, 1),
    { ...overhangOwner, state: overhangState, entity: Uint8Array.of(10, 0, 0, 0) }, block(5, 1, 5)]);
  const snapshot = createSectionSnapshotQuery(structuredClone(index.handle().exportSnapshot()));
  const points = [];
  const handle = { token: snapshot.token, blockAt(x, y, z) {
    points.push(position(x, y, z));
    return snapshot.blockAt(x, y, z);
  } };
  const a = forClip(handle, clip(1, 1, 1, 1, 1, 3), { resolver });
  const b = forClip(handle, clip(2, 1, 1, 3, 1, 3), { resolver });
  const overhangs = { candidates(viewRay) { assert(viewRay.origin); return [overhangOwner]; } };
  const front = ray(7, 1.5, 1.5, -2, 0, 0), rear = ray(0, 1.5, 1.5, 1, 0, 0);
  const overhangRay = ray(2.25, 6, 3.5, 0, -1, 0);
  const verifyA = () => {
    points.length = 0;
    assert.deepEqual(pick(a, front), hit(1, 1, 1, 0, 1, 1));
    assert.deepEqual(pick(a, rear), hit(1, 1, 1, 0, -1, 0));
    assert.deepEqual(pick(a, overhangRay, { overhangs }), hit(1, 1, 3, 1, 1, 1));
    assert(points.every(owner => owner.x === 1 && owner.y === 1 && owner.z >= 1 && owner.z <= 3));
  };
  verifyA();
  points.length = 0;
  assert.deepEqual(pick(b, front), hit(3, 1, 1, 0, 1, 1));
  assert.deepEqual(pick(b, rear), hit(2, 1, 1, 0, -1, 0));
  assert.deepEqual(pick(b, overhangRay, { overhangs }), { x: 2, y: -1, z: 3, adjacent: position(2, 0, 3) });
  assert(points.every(owner => owner.x >= 2 && owner.x <= 3 && owner.y === 1 && owner.z >= 1 && owner.z <= 3));
  verifyA();
  assert.equal(pick(a, front, { presented: { ...b.token, ready } }), null);
  assert.equal(pick(a, front, { presented: { ...a.token, ready: { ...ready, clip: false } } }), null);

  // P3-B invalidates borrows on block edits. The retained snapshot still serves the drawn frame.
  index.rebuild({ forEachBlock() {} }, { ...revision, blockRevision: 10 });
  assert.equal(pick(a, front, { handle: index.handle() }), null);
  verifyA();
  const entity = snapshot.blockAt(...Object.values(overhangOwner)).entity;
  entity[0] = 0;
  assert.equal(snapshot.blockAt(...Object.values(overhangOwner)).entity[0], 10);
  assert.deepEqual(pick(a, ray(5.5, 7, 5.5, 0, -1, 0)), { x: 5, y: -1, z: 5, adjacent: position(5, 0, 5) });
  assert.deepEqual(pick(a, ray(5.5, 7, 5.5, 0, -1, 0), { ground: 0.5 }),
    { x: 5, y: -1, z: 5, adjacent: position(5, 0.5, 5) });
  const noGround = options(handle, normalizeFilterSpec({ cut: a.filter.clipBounds, display: { showGround: false } }));
  assert.equal(pick(noGround, ray(5.5, 7, 5.5, 0, -1, 0)), null);
});

test("DDA reports all six cut normals and advances all axes at diagonal grid crossings", () => {
  const handle = indexOf(volume(clip(0, 0, 0, 4, 4, 4))).handle();
  const state = forClip(handle, clip(2, 2, 2, 2, 2, 2));
  for (const [axis, sign] of sides) {
    const origin = [2.5, 2.5, 2.5], direction = [0, 0, 0];
    origin[axis] += 4 * sign;
    direction[axis] = -3 * sign;
    assert.deepEqual(pick(state, ray(...origin, ...direction)), hit(2, 2, 2, axis, sign, sign > 0 ? 1 : 0));
  }
  assert.deepEqual(pick(state, ray(2.5, 2.5, 2.5, 0, 0, 1)), hit(2, 2, 2, 2, 1, 1));
  assert.equal(pick(state, ray(2.5, 2.5, 2.5, 0, 0, 0)), null);

  const visits = [];
  const diagonalIndex = indexOf([block(3, 3, 3), block(1, 0, 0)]).handle();
  const diagonalHandle = { token: diagonalIndex.token, blockAt(x, y, z) {
    visits.push([x, y, z]);
    return diagonalIndex.blockAt(x, y, z);
  } };
  const diagonal = forClip(diagonalHandle, clip(0, 0, 0, 3, 3, 3));
  assert.deepEqual(pick(diagonal, ray(-1, -1, -1, 1, 1, 1)), hit(3, 3, 3, 0, -1, 0));
  assert.deepEqual(visits.slice(0, 4), [[0, 0, 0], [1, 1, 1], [2, 2, 2], [3, 3, 3]]);
});
