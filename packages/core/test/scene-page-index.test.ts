import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  SceneHistory, SceneOverlay, ScenePageIndex, isOwnerInsideClip, scenePageCoords, scenePageKey, scenePageLocalIndex,
  type ClipBounds, type SceneBlock, type ScenePageSource, type ScenePatch, type SceneQueryHandle, type SceneQueryRevision,
} from "../src/index.ts";

const nbt = new Uint8Array([10, 0, 0, 1, 0, 1, 97, 3, 0]);
const air = "minecraft:air";
const stone = "minecraft:stone";
const dirt = "minecraft:dirt";
const bricks = "minecraft:bricks";

function token(scene: SceneHistory | SceneOverlay, confirmed = scene): SceneQueryRevision {
  return {
    projectId: "scene-page-tests",
    confirmedGeneration: confirmed.revision,
    confirmedRevision: confirmed.revision,
    draftRevision: scene.revision,
    blockRevision: scene.blockRevision,
    cursor: scene.version,
  };
}

function stage(overlay: SceneOverlay, ...blocks: SceneBlock[]): ScenePatch {
  const patch = overlay.stageEdit({ blocks });
  assert.ok(patch);
  return patch;
}

function sorted(blocks: SceneBlock[]): SceneBlock[] {
  return blocks.sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
}

function assertMatchesScene(handle: SceneQueryHandle, scene: SceneHistory | SceneOverlay): void {
  const expected = scene.blocks();
  const visited: SceneBlock[] = [];
  const expectedLayers = new Map<number, SceneBlock[]>();
  assert.equal(handle.blockCount, expected.length);
  handle.forEachBlock(block => visited.push(block));
  assert.deepEqual(sorted(visited), expected);

  const expectedKeys = new Set<string>();
  for (const block of expected) {
    const { x, y, z } = block;
    const page = scenePageCoords(x, y, z);
    const localIndex = scenePageLocalIndex(x, y, z);
    const borrow = handle.pageAt(page.px, page.py, page.pz);
    assert.ok(borrow);
    assert.deepEqual(handle.blockAt(x, y, z), scene.blockAt(block));
    assert.deepEqual(borrow.blockAt(localIndex), block);
    assert.equal(borrow.stateForId(borrow.stateIdAt(localIndex)), block.state);
    expectedKeys.add(scenePageKey(page));
    const layer = expectedLayers.get(y) ?? [];
    layer.push(block);
    expectedLayers.set(y, layer);
  }
  assert.deepEqual(new Set(handle.pageKeys()), expectedKeys);

  const counts = new Map<number, number>();
  handle.forEachLayer((y, count) => counts.set(y, count));
  assert.deepEqual(counts, new Map([...expectedLayers].map(([y, blocks]) => [y, blocks.length])));
  for (const [y, blocks] of expectedLayers) {
    const layer: SceneBlock[] = [];
    assert.equal(handle.layerCount(y), blocks.length);
    handle.forEachInLayer(y, block => layer.push(block));
    assert.deepEqual(sorted(layer), blocks);
  }
}

test("cold-loads History and Overlay through forEachBlock and matches point, layer and inclusive bounds reads", () => {
  const origin = { x: -16, y: -1, z: 16 };
  const history = new SceneHistory([
    { x: -33, y: -17, z: -17, state: dirt },
    { x: -17, y: -1, z: 15, state: stone },
    { ...origin, state: stone, entity: nbt },
    { x: -16, y: 0, z: 16, state: bricks },
    { x: -1, y: 15, z: -1, state: stone },
    { x: 0, y: 15, z: 0, state: dirt },
    { x: 15, y: 16, z: 15, state: bricks },
    { x: 16, y: 16, z: 16, state: dirt, entity: new Uint8Array() },
    { x: 32, y: 17, z: 32, state: stone },
  ]);
  const overlay = new SceneOverlay(history);
  stage(overlay,
    { ...origin, state: bricks, entity: nbt },
    { x: -17, y: -1, z: 15, state: air },
    { x: 1, y: 15, z: -1, state: bricks },
  );

  const bounds: ClipBounds[] = [
    { minX: -17, minY: -1, minZ: -1, maxX: 16, maxY: 16, maxZ: 16 },
    { minX: -16, minY: -1, minZ: 16, maxX: -16, maxY: -1, maxZ: 16 },
    { minX: 1, minY: -10, minZ: -10, maxX: 0, maxY: 10, maxZ: 10 },
  ];

  for (const scene of [history, overlay]) {
    let loads = 0;
    const index = new ScenePageIndex({
      forEachBlock(visit) {
        loads++;
        scene.forEachBlock(visit);
      },
    }, token(scene, history));
    const handle = index.handle();
    assertMatchesScene(handle, scene);
    for (const clip of bounds) {
      const actual: SceneBlock[] = [];
      handle.forEachInBounds(clip, block => actual.push(block));
      assert.deepEqual(sorted(actual), scene.blocks().filter(block => isOwnerInsideClip(block, clip)));
    }
    const untouched: SceneBlock[] = [];
    handle.forEachInLayer(1024, block => untouched.push(block));
    assert.equal(handle.layerCount(1024), 0);
    assert.deepEqual(untouched, []);
    assert.equal(handle.blockAt(-16.5, -1, 16), undefined);
    assert.equal(handle.blockAt(-16, -1, 17), undefined);
    assert.equal(handle.pageAt(8, 8, 8), undefined);
    const block = handle.blockAt(origin.x, origin.y, origin.z)!;
    block.state = dirt;
    block.entity!.fill(0);
    assert.deepEqual(handle.blockAt(origin.x, origin.y, origin.z), scene.blockAt(origin));
    assert.equal(loads, 1);
  }

  assertMatchesScene(new ScenePageIndex(history, token(history)).handle(), history);
  assertMatchesScene(new ScenePageIndex(overlay, token(overlay, history)).handle(), overlay);
});

test("bounds queries handle sparse gaps and extreme safe-integer coordinates across axis cache changes", () => {
  const min = Number.MIN_SAFE_INTEGER;
  const max = Number.MAX_SAFE_INTEGER;
  const history = new SceneHistory([
    { x: min, y: min, z: min, state: stone },
    { x: -1, y: -1, z: -1, state: dirt },
    { x: max, y: max, z: max, state: bricks },
  ]);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  const whole: ClipBounds = { minX: min, minY: min, minZ: min, maxX: max, maxY: max, maxZ: max };
  const assertBounds = () => {
    const handle = index.handle();
    const actual: SceneBlock[] = [];
    handle.forEachInBounds(whole, block => actual.push(block));
    assert.deepEqual(sorted(actual), overlay.blocks());
    assert.equal(handle.blockAt(max, max, max)?.state, bricks);
    assert.equal(handle.blockAt(min, min, min)?.state, stone);
  };
  assertBounds();
  const patch = stage(overlay,
    { x: -1, y: -1, z: -1, state: air },
    { x: -300, y: 1024, z: 10_000, state: stone },
  );
  index.applyPatch(patch, token(overlay, history));
  assertBounds();
  const quadrant: SceneBlock[] = [];
  index.handle().forEachInBounds({ ...whole, maxX: 0, minY: 0 }, block => quadrant.push(block));
  assert.deepEqual(quadrant, [{ x: -300, y: 1024, z: 10_000, state: stone }]);
});

test("single-cell patches dirty exactly the owner and the face neighbors selected by local coordinates", () => {
  const history = new SceneHistory();
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  for (const { position, dirtyPages } of [
    { position: { x: 3, y: 4, z: 5 }, dirtyPages: ["0,0,0"] },
    { position: { x: 15, y: 4, z: 5 }, dirtyPages: ["0,0,0", "1,0,0"] },
    { position: { x: -16, y: 15, z: 5 }, dirtyPages: ["-1,0,0", "-2,0,0", "-1,1,0"] },
    { position: { x: -16, y: -16, z: -16 }, dirtyPages: ["-1,-1,-1", "-2,-1,-1", "-1,-2,-1", "-1,-1,-2"] },
  ]) {
    const patch = stage(overlay, { ...position, state: stone });
    const nextToken = token(overlay, history);
    const update = index.applyPatch(patch, nextToken);
    assert.deepEqual(update.effects.dirtyPages, dirtyPages);
    assert.deepEqual(update.token, nextToken);
    assert.equal(update.effects.added, 1);
    assert.equal(update.effects.blockCountDelta, 1);
    assertMatchesScene(index.handle(), overlay);
  }
});

test("net patch batches skip transient states, entity writes and writes back to the original block", () => {
  const base = { x: 15, y: 16, z: 0, state: stone, entity: nbt };
  const empty = { x: 32, y: 0, z: -1 };
  const history = new SceneHistory([base]);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  const oldHandle = index.handle();
  const oldPage = oldHandle.pageAt(0, 1, 0);
  const patches = [
    stage(overlay, { ...base, state: bricks }, { ...empty, state: dirt }),
    stage(overlay, { ...base, state: dirt }, { ...empty, state: bricks }),
    stage(overlay, { ...base, state: dirt, entity: new Uint8Array([1, 9]) }),
    stage(overlay, { ...base, state: air }, { ...empty, state: air }),
    stage(overlay, { ...base, entity: new Uint8Array(nbt) }),
  ];

  assert.throws(() => index.applyPatches([patches[0], patches[2]], token(overlay, history)), /contiguous/);
  assert.equal(index.handle(), oldHandle);
  const update = index.applyPatches(patches, token(overlay, history));
  assert.deepEqual(update.effects, {
    cells: [], dirtyPages: [], added: 0, removed: 0, changed: 0, blockCountDelta: 0,
  });
  assert.deepEqual(index.handle().token, token(overlay, history));
  assert.equal(index.handle().pageAt(0, 1, 0), oldPage);
  assertMatchesScene(index.handle(), overlay);
  assertMatchesScene(oldHandle, history);

  const current = index.handle();
  overlay.discard();
  assert.deepEqual(index.revertPatches(patches, token(history)).effects.dirtyPages, []);
  assert.throws(() => current.blockCount, /Stale scene query/);
  assertMatchesScene(index.handle(), history);
});

test("revertPatches discards multiple visible drafts and restores the confirmed scene and entities exactly", () => {
  const base = { x: -16, y: 0, z: 15, state: stone, entity: nbt };
  const removed = { x: 0, y: -1, z: -1, state: bricks, entity: new Uint8Array() };
  const same = { x: -1, y: 0, z: 16, state: dirt };
  const added = { x: 21, y: 20, z: 21, state: stone, entity: new Uint8Array([7]) };
  const transient = { x: 64, y: 16, z: 64 };
  const history = new SceneHistory([base, removed, same]);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  const patches: ScenePatch[] = [];
  const apply = (...blocks: SceneBlock[]) => {
    const patch = stage(overlay, ...blocks);
    patches.push(patch);
    const current = index.handle();
    index.applyPatch(patch, token(overlay, history));
    assert.throws(() => current.blockCount, /Stale scene query/);
    assertMatchesScene(index.handle(), overlay);
  };

  apply({ ...base, state: air }, { ...transient, state: stone }, { ...removed, state: air });
  apply({ ...base, state: dirt }, { ...transient, state: dirt }, added, { ...same, state: stone });
  apply({ ...base, state: dirt, entity: new Uint8Array([2]) }, { ...transient, state: air }, same);
  const preview = index.handle();
  const previewPage = preview.pageAt(-1, 0, 0)!;
  overlay.discard();
  const update = index.revertPatches(patches, token(overlay, history));
  assert.equal(update.effects.changed, 1);
  assert.equal(update.effects.added, 1);
  assert.equal(update.effects.removed, 1);
  assert.equal(update.effects.blockCountDelta, 0);
  assert.deepEqual(update.effects.dirtyPages, [
    "-1,0,0", "-2,0,0", "-1,-1,0", "-1,0,1",
    "0,-1,-1", "-1,-1,-1", "0,0,-1", "0,-1,0", "1,1,1",
  ]);
  assert.throws(() => preview.blockCount, /Stale scene query/);
  assert.throws(() => previewPage.nonEmptyCount, /Stale scene query/);
  assertMatchesScene(index.handle(), history);
  assertMatchesScene(index.handle(), overlay);
  assert.equal(index.handle().pageAt(1, 1, 1), undefined);
  assert.equal(index.handle().pageAt(4, 1, 4), undefined);
  assert.equal(index.handle().layerCount(20), 0);
});

test("promotes pages at the 256th live state and reclaims the last occupied cell and layer", () => {
  const first = Array.from({ length: 255 }, (_, i) => ({
    x: i % 16, y: 0, z: Math.floor(i / 16), state: "fixture:state_" + i,
  }));
  const history = new SceneHistory(first);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  assert.equal(index.memoryUsage().uint8Pages, 1);
  assert.equal(index.memoryUsage().stateBytes, 4096);
  assert.equal(index.handle().pageAt(0, 0, 0)!.paletteSize, 255);
  assert.ok(index.handle().pageAt(0, 0, 0)!.exportSnapshot().stateIds instanceof Uint8Array);

  const distinct = { x: 15, y: 0, z: 15, state: "fixture:state_255", entity: nbt };
  const patch = stage(overlay, distinct);
  index.applyPatch(patch, token(overlay, history));
  const page = index.handle().pageAt(0, 0, 0)!;
  assert.equal(page.paletteSize, 256);
  const data = page.exportSnapshot();
  assert.ok(data.stateIds instanceof Uint16Array);
  assert.equal(data.stateIds[255], 256);
  assert.equal(data.palette[255], distinct.state);
  assert.deepEqual(data.entities, [{ index: 255, bytes: nbt }]);
  assert.deepEqual(index.memoryUsage(), {
    pageCount: 1, uniformPages: 0, sparsePages: 0, uint8Pages: 0, uint16Pages: 1,
    stateBytes: 8192, entityBytes: nbt.byteLength, typedArrayBytes: 8192 + nbt.byteLength,
  });
  assertMatchesScene(index.handle(), overlay);

  const eraseMost = stage(overlay, ...first.map(block => ({ ...block, state: air })));
  index.applyPatch(eraseMost, token(overlay, history));
  assert.equal(index.memoryUsage().sparsePages, 1);
  assert.equal(index.typedArrayBytes(), nbt.length);
  assertMatchesScene(index.handle(), overlay);

  const eraseLast = stage(overlay, { ...distinct, state: air });
  index.applyPatch(eraseLast, token(overlay, history));
  assert.equal(index.handle().pageAt(0, 0, 0), undefined);
  assert.deepEqual([...index.handle().pageKeys()], []);
  assert.equal(index.handle().layerCount(0), 0);
  assert.equal(index.typedArrayBytes(), 0);
  assertMatchesScene(index.handle(), overlay);
});

test("full uniform pages drop their state buffers and keep independent per-cell entities", () => {
  const base = { x: 2, y: 3, z: 4, state: stone, entity: nbt };
  const reused: SceneBlock = { x: 0, y: 0, z: 0, state: stone };
  const source: ScenePageSource = {
    forEachBlock(visit) {
      for (let y = 0; y < 16; y++) {
        for (let z = 0; z < 16; z++) {
          for (let x = 0; x < 16; x++) {
            Object.assign(reused, { x, y, z, entity: x === base.x && y === base.y && z === base.z ? nbt : undefined });
            visit(reused);
          }
        }
      }
    },
  };
  const history = new SceneHistory([base]);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(source, token(history));
  assert.equal(index.memoryUsage().uniformPages, 1);
  assert.equal(index.typedArrayBytes(), nbt.length);
  assert.equal(index.handle().layerCount(3), 256);
  const page = index.handle().pageAt(0, 0, 0)!;
  const snapshot = page.exportSnapshot();
  assert.equal(page.paletteSize, 1);
  assert.equal(snapshot.stateIds.byteLength, 4096);
  assert.ok(snapshot.stateIds.every(id => id === 1));
  assert.equal(page.stateForId(0), undefined);
  assert.throws(() => page.stateIdAt(4096), /Invalid scene page index/);
  assert.throws(() => page.blockAt(-1), /Invalid scene page index/);

  const erase = stage(overlay, { ...base, state: air });
  index.applyPatch(erase, token(overlay, history));
  assert.equal(index.memoryUsage().uint8Pages, 1);
  assert.equal(index.typedArrayBytes(), 4096);
  assert.equal(index.handle().layerCount(base.y), 255);
  const localIndex = scenePageLocalIndex(base.x, base.y, base.z);
  assert.equal(index.handle().pageAt(0, 0, 0)!.stateIdAt(localIndex), 0);
  assert.equal(index.handle().blockAt(base.x, base.y, base.z), undefined);

  const restore = stage(overlay, base);
  index.applyPatch(restore, token(overlay, history));
  assert.equal(index.memoryUsage().uniformPages, 1);
  assert.equal(index.typedArrayBytes(), nbt.length);
  assert.deepEqual(index.handle().blockAt(base.x, base.y, base.z), base);
});

test("ACK-only token updates retain every existing borrowed page and preserve previously issued tokens", () => {
  const first = { x: 1, y: 2, z: 3, state: stone };
  const second = { x: -17, y: 16, z: -1, state: stone, entity: nbt };
  const history = new SceneHistory([first, second]);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  const staged = stage(overlay, { ...first, state: dirt });
  index.applyPatch(staged, token(overlay, history));
  const draft = index.handle();
  const draftToken = draft.token;
  const draftPages = [draft.pageAt(0, 0, 0), draft.pageAt(-2, 1, -1)];
  const draftUsage = index.memoryUsage();
  overlay.confirm(staged);

  const nextToken = { ...token(overlay, history), confirmedGeneration: 42 };
  const update = index.updateToken(nextToken);
  const confirmed = index.handle();
  assert.deepEqual(update.effects.dirtyPages, []);
  assert.equal(update.effects.blockCountDelta, 0);
  assert.equal(confirmed.token, update.token);
  assert.deepEqual(confirmed.token, nextToken);
  assert.equal(draft.token, draftToken);
  assert.equal(draft.exportSnapshot().token.confirmedGeneration, 0);
  assert.equal(confirmed.pageAt(0, 0, 0), draftPages[0]);
  assert.equal(confirmed.pageAt(-2, 1, -1), draftPages[1]);
  assert.deepEqual(index.memoryUsage(), draftUsage);
  nextToken.confirmedGeneration = 99;
  assert.equal(confirmed.token.confirmedGeneration, 42);
  assertMatchesScene(confirmed, history);
});

test("page borrows and iterators fail after mutation while independently cloned snapshots survive edits and rebuild", () => {
  const original = { x: 0, y: 0, z: 0, state: stone, entity: nbt };
  const untouched = { x: 32, y: 0, z: 0, state: bricks };
  const history = new SceneHistory([original, untouched]);
  const overlay = new SceneOverlay(history);
  const index = new ScenePageIndex(history, token(history));
  const handle = index.handle();
  const page = handle.pageAt(0, 0, 0)!;
  const otherPage = handle.pageAt(2, 0, 0)!;
  const snapshot = handle.exportSnapshot();
  const cloned = structuredClone(snapshot);
  const pageCopy = page.exportSnapshot();
  assert.deepEqual(cloned, snapshot);
  const [pageData] = snapshot.pages;
  assert.notEqual(pageCopy.stateIds.buffer, pageData.stateIds.buffer);
  assert.notEqual(pageCopy.palette, pageData.palette);
  assert.notEqual(pageCopy.entities![0].bytes.buffer, pageData.entities![0].bytes.buffer);
  assert.notEqual(snapshot.token, handle.token);
  const borrowedBlock = page.blockAt(0)!;
  borrowedBlock.entity!.fill(0);
  pageCopy.entities![0].bytes.fill(0);
  pageCopy.stateIds.fill(0);
  assert.deepEqual(page.blockAt(0), original);

  const keys = handle.pageKeys();
  const iterator = keys[Symbol.iterator]();
  assert.equal(iterator.next().done, false);
  const patch = stage(overlay, { ...original, state: dirt, entity: undefined });
  index.applyPatch(patch, token(overlay, history));

  for (const read of [
    () => handle.token, () => handle.blockCount, () => handle.blockAt(0, 0, 0),
    () => handle.pageAt(0, 0, 0), () => handle.pageKeys(), () => [...keys], () => iterator.next(),
    () => handle.layerCount(0), () => handle.forEachLayer(() => {}), () => handle.forEachInLayer(0, () => {}),
    () => handle.forEachBlock(() => {}), () => handle.exportSnapshot(), () => page.px, () => page.py, () => page.pz,
    () => page.nonEmptyCount, () => page.paletteSize, () => page.blockAt(0), () => page.stateForId(1),
    () => page.stateIdAt(0), () => page.exportSnapshot(), () => otherPage.stateIdAt(0),
  ]) assert.throws(read, /Stale scene query/);

  const current = index.handle();
  assert.throws(() => index.applyPatch(patch, token(overlay, history)), /does not match/);
  assert.equal(index.handle(), current);
  assert.equal(current.blockAt(0, 0, 0)?.entity, undefined);
  // Reentrant publication cannot silently continue an old traversal.
  assert.throws(() => current.forEachBlock(() => index.rebuild(history, token(history))), /Stale scene query/);
  assertMatchesScene(index.handle(), history);
  assert.deepEqual(snapshot, cloned);
  assert.deepEqual(cloned.pages[0].entities![0].bytes, nbt);
  assert.equal(cloned.pages[0].palette[cloned.pages[0].stateIds[0] - 1], stone);
});

const materials = [stone, dirt, bricks, "minecraft:grass_block", "minecraft:glass", "minecraft:oak_planks", "minecraft:sand"];
function fixtureState(x: number, y: number, z: number): string {
  return materials[(x + 3 * y + 5 * z) % materials.length];
}

for (const { width, height, depth, count, limit } of [
  { width: 192, height: 16, depth: 192, count: 589_824, limit: 4 * 2 ** 20 },
  { width: 128, height: 125, depth: 125, count: 2_000_000, limit: 12 * 2 ** 20 },
]) {
  test("measures resident page buffers at " + count.toLocaleString("en-US") + " blocks", context => {
    let visits = 0;
    const source: ScenePageSource = {
      forEachBlock(visit) {
        for (let y = 0; y < height; y++) {
          for (let z = 0; z < depth; z++) {
            for (let x = 0; x < width; x++) {
              const state = fixtureState(x, y, z);
              visit(visits++ % 32_768 === 0 ? { x, y, z, state, entity: nbt } : { x, y, z, state });
            }
          }
        }
      },
    };

    const history = new SceneHistory([{ x: 1, y: 1, z: 1, state: fixtureState(1, 1, 1) }]);
    const start = performance.now();
    const index = new ScenePageIndex(source, token(history));
    const buildMs = performance.now() - start;
    const handle = index.handle();
    assert.equal(visits, count);
    assert.equal(handle.blockCount, count);
    assert.equal(handle.layerCount(height - 1), width * depth);
    assert.equal(handle.layerCount(height), 0);
    assert.equal(handle.blockAt(width - 1, height - 1, depth - 1)?.state, fixtureState(width - 1, height - 1, depth - 1));
    assert.deepEqual(handle.blockAt(0, 0, 0)?.entity, nbt);
    const usage = index.memoryUsage();
    assert.equal(usage.pageCount, Math.ceil(width / 16) * Math.ceil(height / 16) * Math.ceil(depth / 16));
    assert.equal(usage.uint8Pages, usage.pageCount);
    assert.equal(usage.stateBytes, usage.uint8Pages * 4096);
    assert.equal(usage.entityBytes, Math.ceil(count / 32_768) * nbt.byteLength);
    assert.equal(index.typedArrayBytes(), usage.stateBytes + usage.entityBytes);
    assert.ok(usage.typedArrayBytes <= limit, "resident typed arrays exceeded the byte limit");

    const overlay = new SceneOverlay(history);
    const patch = stage(overlay, { x: 1, y: 1, z: 1, state: "minecraft:obsidian" });
    const nextToken = token(overlay, history);
    const updateStart = performance.now();
    const update = index.applyPatch(patch, nextToken);
    const updateMs = performance.now() - updateStart;
    assert.deepEqual(update.effects.dirtyPages, ["0,0,0"]);
    assert.equal(index.handle().blockCount, count);
    assert.equal(index.handle().blockAt(1, 1, 1)?.state, "minecraft:obsidian");
    assert.equal(index.typedArrayBytes(), usage.typedArrayBytes);
    context.diagnostic(count + " blocks, " + usage.pageCount + " pages, " + usage.typedArrayBytes +
      " bytes (" + usage.entityBytes + " entity), cold " + buildMs.toFixed(3) +
      " ms, single-cell patch " + updateMs.toFixed(3) + " ms");
  });
}
