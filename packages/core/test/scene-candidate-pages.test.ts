import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory, SceneOverlay, ScenePageRoot, createCandidatePageRoot, scenePageCoords, scenePageKey,
  scenePageLocalIndex, type SceneBlock, type SceneBlockVisitor } from "../src/index.ts";

const stone = "minecraft:stone", air = "minecraft:air";
const token = (revision: number) => ({ projectId: "test", confirmedGeneration: revision, confirmedRevision: revision,
  draftRevision: revision, blockRevision: revision, cursor: revision });
const cell = (x: number, y = 0, z = 0, state = stone): SceneBlock => ({ x, y, z, state });
const key = ({ x, y, z }: SceneBlock) => [x, y, z].join(",");
const sorted = (blocks: SceneBlock[]) => blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
const rootOf = (cells: SceneBlock[]) => ScenePageRoot.from({ forEachBlock: visit => cells.forEach(visit) }, token(0));

function assertOracle(root: ScenePageRoot, map: Map<string, SceneBlock>) {
  const expected = sorted([...map.values()]);
  const blocks: SceneBlock[] = [];
  root.query.forEachBlock(block => blocks.push(block));
  assert.deepEqual(sorted(blocks), expected);
  assert.equal(root.blockCount, expected.length);
  const layers = new Map<number, number>();
  for (const { x, y, z, state } of expected) {
    layers.set(y, (layers.get(y) ?? 0) + 1);
    const { px, py, pz } = scenePageCoords(x, y, z);
    const page = root.pageAt(px, py, pz)!;
    assert.equal(root.page(scenePageKey({ px, py, pz })), page);
    assert.equal(page.stateForId(page.stateIdAt(scenePageLocalIndex(x, y, z))), state);
    assert.deepEqual(root.getBlock({ x, y, z }), map.get([x, y, z].join(",")));
  }
  assert.deepEqual(new Set(root.pageKeys()), new Set(expected.map(b => scenePageKey(scenePageCoords(b.x, b.y, b.z)))));
  const counts = new Map<number, number>();
  root.forEachLayer((y, n) => counts.set(y, n));
  assert.deepEqual(counts, layers);
  for (const [y, n] of layers) {
    assert.equal(root.layerCount(y), n);
    const layer: SceneBlock[] = [];
    root.forEachInLayer(y, block => layer.push(block));
    assert.deepEqual(sorted(layer), expected.filter(b => b.y === y));
  }
  const xs = expected.map(b => b.x), ys = expected.map(b => b.y), zs = expected.map(b => b.z);
  assert.deepEqual(root.bounds, expected.length ? { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys),
    maxY: Math.max(...ys), minZ: Math.min(...zs), maxZ: Math.max(...zs) } : undefined);
  const cut: SceneBlock[] = [];
  root.forEachBlock(b => cut.push(b), { minX: -16, maxX: 16, minY: 0, maxY: 16, minZ: -17, maxZ: 15 });
  assert.deepEqual(sorted(cut), expected.filter(b => b.x >= -16 && b.x <= 16 && b.y >= 0 && b.y <= 16 && b.z >= -17 && b.z <= 15));
}

test("ordered page writes agree with a coordinate map across signed page and layer boundaries", () => {
  const origin = cell(Number.MIN_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER);
  let root = rootOf([origin]);
  const map = new Map([[key(origin), origin]]);
  let seed = 15;
  const random = (n: number) => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32 * n) | 0;
  const positions = [-33, -17, -16, -1, 0, 1, 15, 16, 31, 32];
  const axis = () => positions[random(positions.length)];
  for (let revision = 1; revision <= 18; revision++) {
    const writes: SceneBlock[] = [];
    for (let i = 0; i < 45; i++) {
      const block = cell(axis(), axis(), axis(), [stone, "minecraft:dirt", air, ""][random(4)]);
      if (random(3) === 0) block.entity = Uint8Array.of(i, revision);
      writes.push(block);
      if (block.state && block.state !== air) map.set(key(block), block);
      else map.delete(key(block));
    }
    const before = root;
    root = createCandidatePageRoot(root, writes, token(revision));
    assert.equal(root.pageAt(Math.floor(origin.x / 16), 0, Math.floor(origin.z / 16)),
      before.pageAt(Math.floor(origin.x / 16), 0, Math.floor(origin.z / 16)));
    assertOracle(root, map);
  }
  const empty = createCandidatePageRoot(root, [...map.values()].map(block => ({ ...block, state: air })), token(19));
  assertOracle(empty, new Map());
  assertOracle(root, map);
});

test("accepted patches and candidate writes share untouched pages and own all entity bytes", () => {
  const history = new SceneHistory([{ ...cell(15), entity: Uint8Array.of(1, 2) }, cell(16)]);
  const base = ScenePageRoot.from(history, token(0));
  const overlay = new SceneOverlay(history);
  const patch = overlay.stageEdit({ blocks: [{ ...cell(15), entity: Uint8Array.of(3) }] })!;
  overlay.confirm(patch);
  const accepted = base.applyPatch(patch, token(1));
  const entity = Uint8Array.of(4);
  const candidate = createCandidatePageRoot(accepted, [cell(15, 0, 0, air), { ...cell(15), entity }], token(2));
  entity.fill(99);
  candidate.blockAt(15, 0, 0)!.entity!.fill(88);
  candidate.pageAt(0, 0, 0)!.exportSnapshot().entities![0].bytes.fill(77);
  assert.deepEqual(candidate.blockAt(15, 0, 0)!.entity, Uint8Array.of(4));
  const noEntity = createCandidatePageRoot(candidate, [cell(15)], token(3));
  assert.equal(noEntity.blockAt(15, 0, 0)!.entity, undefined);
  assert.deepEqual(base.blockAt(15, 0, 0)!.entity, Uint8Array.of(1, 2));
  assert.deepEqual(accepted.blockAt(15, 0, 0)!.entity, Uint8Array.of(3));
  for (const root of [accepted, candidate, noEntity]) {
    assert.equal(root.pageAt(1, 0, 0), base.pageAt(1, 0, 0));
    assert.notEqual(root.pageAt(0, 0, 0), base.pageAt(0, 0, 0));
  }
});

test("empty deltas get an independent token and cancellation cannot publish a partial root", () => {
  const base = rootOf([cell(0), cell(16)]);
  const empty = createCandidatePageRoot(base, [], base.token);
  assert.notEqual(empty, base);
  assert.notEqual(empty.token, base.token);
  for (const px of [0, 1]) assert.equal(empty.pageAt(px, 0, 0), base.pageAt(px, 0, 0));
  assert.throws(() => createCandidatePageRoot(base, [], token(1), AbortSignal.abort()), { name: "AbortError" });
  const controller = new AbortController();
  const writes = Array.from({ length: 900 }, (_, i) => cell(16 * i));
  Object.defineProperty(writes, 260, { get() { controller.abort(); return cell(260); } });
  Object.defineProperty(writes, 600, { get() { assert.fail("read past cancellation interval"); } });
  assert.throws(() => createCandidatePageRoot(base, writes, token(1), controller.signal), { name: "AbortError" });
  assert.equal(base.blockCount, 2);
});

test("a retained construction visitor loses write access when the source returns", () => {
  let retained!: SceneBlockVisitor;
  const root = ScenePageRoot.from({ forEachBlock(visit) {
    retained = visit;
    visit(cell(0));
  } }, token(0));
  retained(cell(1));
  retained(cell(16));
  retained(cell(0, 0, 0, air));
  assertOracle(root, new Map([[key(cell(0)), cell(0)]]));
});
