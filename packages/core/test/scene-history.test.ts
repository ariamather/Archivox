import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory, type SceneBlock } from "../src/index.ts";

const stone: SceneBlock = { x: -3, y: 0, z: 4, state: "minecraft:stone" };
const stairs: SceneBlock = {
  x: -3,
  y: 1,
  z: 4,
  state: "minecraft:oak_stairs[facing=east,half=top,waterlogged=true]",
};
const bricks = { ...stairs, state: "minecraft:bricks" };
const air = { ...stairs, state: "minecraft:air" };
const copycat: SceneBlock = { ...stone, state: "copycats:copycat_step[facing=west,half=bottom]" };

test("moving to an earlier version keeps the original undo and redo sequence", () => {
  const scene = new SceneHistory([stone]);
  assert.equal(scene.undo(), false);
  assert.equal(scene.revision, 0);

  assert.equal(scene.apply([stairs]), true);
  assert.equal(scene.apply([bricks]), true);
  assert.equal(scene.apply([air]), true);
  assert.deepEqual(scene.blocks(), [stone]);

  assert.equal(scene.restoreVersion(1), true);
  assert.equal(scene.version, 1);
  assert.equal(scene.revision, 4);
  assert.deepEqual(scene.blocks(), [stone, stairs]);
  assert.equal(scene.restoreVersion(1), false);
  assert.equal(scene.revision, 4);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [stone]);
  assert.equal(scene.canUndo, false);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [stone, stairs]);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [stone, bricks]);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [stone]);
  assert.equal(scene.redo(), false);
  assert.equal(scene.canRedo, false);
  assert.equal(scene.revision, 8);
});

test("only a successful new edit discards the redo sequence", () => {
  const scene = new SceneHistory([stone]);
  scene.apply([stairs]);
  scene.apply([bricks]);
  scene.undo();

  assert.equal(scene.apply([]), false);
  assert.equal(scene.apply([air, bricks, stairs]), false);
  assert.equal(scene.canRedo, true);
  assert.equal(scene.revision, 3);

  const replacement = { ...stairs, state: "minecraft:oak_slab[type=top,waterlogged=true]" };
  assert.equal(scene.apply([bricks, replacement, { ...stone, state: "minecraft:air" }]), true);
  assert.deepEqual(scene.blocks(), [replacement]);
  assert.equal(scene.canRedo, false);
  assert.equal(scene.version, 2);
  assert.equal(scene.revision, 4);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [stone, stairs]);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [replacement]);
});

test("retained version previews and paged diffs leave the current scene untouched", () => {
  const initial = { ...copycat, entity: new Uint8Array([1]) };
  const updated = { ...copycat, entity: new Uint8Array([2]) };
  const part = { id: "roof", name: "Roof", min: stairs, max: stairs };
  const scene = new SceneHistory([initial]);
  scene.apply([updated, stairs], [part]);
  scene.apply([air]);
  assert.deepEqual(scene.layerAtVersion(1, 1), [stairs]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.layerAtVersion(2, 1), []);
  assert.deepEqual(scene.layerAtVersion(0, 0), [initial]);
  const before = scene.exportSnapshot();

  assert.deepEqual(scene.changeCounts(1), { blocks: 2, added: 1, removed: 0, changed: 1, parts: 1 });
  assert.deepEqual(scene.changeCounts(2), { blocks: 1, added: 0, removed: 1, changed: 0, parts: 0 });
  assert.deepEqual(scene.changesAtVersion(1, 0, 1), [{ kind: "block", position: { x: -3, y: 0, z: 4 },
    before: copycat.state, after: copycat.state, entityChanged: true }]);
  const [third] = scene.changesAtVersion(1, 2, 1);
  assert.equal(third.kind, "part");
  assert.equal(third.after?.name, "Roof");
  if (third.after) third.after.name = "Changed preview";
  scene.layerAtVersion(1, 0)[0].entity?.fill(9);
  assert.deepEqual(scene.exportSnapshot(), before);
});

test("an invalid write anywhere in a batch leaves scene and history untouched", () => {
  const scene = new SceneHistory([stone]);
  scene.apply([stairs]);
  scene.undo();
  const snapshot = scene.exportSnapshot();

  assert.throws(() => scene.apply([bricks, { ...stone, x: 1.5 }, stone]), RangeError);
  assert.throws(() => scene.apply([bricks, { ...stone, x: 2 ** 53 }]), RangeError);
  assert.throws(() => scene.apply([bricks, { ...stone, state: "stone" }]), TypeError);
  assert.throws(() => scene.apply([bricks, { ...stone, state: "minecraft:stone[bad]" }]), TypeError);
  assert.throws(() => scene.apply([bricks, { ...stone, state: "minecraft:stone\n" }]), TypeError);
  assert.throws(() => scene.apply([bricks, { ...stone, entity: [] as unknown as Uint8Array }]), TypeError);
  assert.throws(() => scene.restoreVersion(2), RangeError);
  assert.deepEqual(scene.blocks(), [stone]);
  assert.deepEqual(scene.exportSnapshot(), snapshot);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [stone, stairs]);
});

test("typed NBT bytes are copied on input and output and preserved through edits", () => {
  const initialBytes = new Uint8Array([255, 0, 127]);
  const initialBlock = { ...copycat, entity: initialBytes };
  const scene = new SceneHistory([initialBlock]);
  initialBytes.fill(88);
  initialBlock.state = "minecraft:stone";
  const [returnedBlock] = scene.blocks();
  returnedBlock.state = "minecraft:bricks";
  returnedBlock.entity?.fill(99);
  assert.deepEqual(scene.blocks(), [{ ...copycat, entity: new Uint8Array([255, 0, 127]) }]);

  const replacementBytes = Buffer.from([8, 9, 10]).subarray(1);
  const expectedBlock = { ...copycat, entity: new Uint8Array([9, 10]) };
  assert.equal(scene.apply([{ ...copycat, entity: replacementBytes }]), true);
  replacementBytes.fill(0);
  assert.deepEqual(scene.blocks(), [expectedBlock]);
  assert.equal(scene.apply([{ ...copycat, entity: new Uint8Array([9, 10]) }]), false);

  assert.equal(scene.apply([copycat]), true);
  assert.deepEqual(scene.blocks(), [copycat]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [expectedBlock]);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [{ ...copycat, entity: new Uint8Array([255, 0, 127]) }]);
  assert.equal(scene.redo(), true);
  assert.deepEqual(scene.blocks(), [expectedBlock]);

  assert.equal(scene.apply([{ ...copycat, entity: new Uint8Array() }]), true);
  assert.deepEqual(scene.blocks(), [{ ...copycat, entity: new Uint8Array() }]);
  assert.equal(scene.apply([{ ...copycat, state: "minecraft:air" }]), true);
  assert.deepEqual(scene.blocks(), []);
  assert.equal(scene.undo(), true);
  assert.deepEqual(scene.blocks(), [{ ...copycat, entity: new Uint8Array() }]);
});

test("JSON reopening preserves active version, revision, and both directions of history", () => {
  const scene = new SceneHistory([{ ...copycat, entity: new Uint8Array([10, 0, 255]) }]);
  scene.apply([stairs]);
  scene.apply([{ ...copycat, entity: new Uint8Array([10, 0, 1]) }]);
  scene.apply([air]);
  scene.restoreVersion(1);

  const encoded = JSON.stringify(scene.exportSnapshot());
  const reopened = SceneHistory.fromSnapshot(JSON.parse(encoded));
  assert.deepEqual(reopened.blocks(), scene.blocks());
  assert.equal(reopened.version, 1);
  assert.equal(reopened.revision, 4);
  assert.equal(reopened.canUndo, true);
  assert.equal(reopened.canRedo, true);
  assert.equal(JSON.stringify(reopened.exportSnapshot()), encoded);

  assert.equal(reopened.undo(), true);
  assert.deepEqual(reopened.blocks(), [{ ...copycat, entity: new Uint8Array([10, 0, 255]) }]);
  assert.equal(reopened.restoreVersion(3), true);
  assert.equal(reopened.revision, 6);
  assert.deepEqual(reopened.blocks(), [{ ...copycat, entity: new Uint8Array([10, 0, 1]) }]);
  assert.equal(reopened.canRedo, false);
});

test("snapshot data is isolated from the source and reopened history", () => {
  const scene = new SceneHistory([{ ...copycat, entity: new Uint8Array([1, 2, 3]) }]);
  scene.apply([{ ...copycat, entity: new Uint8Array([4, 5, 6]) }]);
  scene.undo();
  const snapshot = scene.exportSnapshot();
  const reopened = SceneHistory.fromSnapshot(snapshot);

  snapshot.base[0].entity?.fill(15);
  snapshot.base[0].state = "minecraft:stone";
  snapshot.edits[0][0].entity?.fill(20);
  snapshot.edits.length = 0;

  assert.deepEqual(scene.blocks(), [{ ...copycat, entity: new Uint8Array([1, 2, 3]) }]);
  assert.deepEqual(reopened.blocks(), scene.blocks());
  assert.equal(scene.redo(), true);
  assert.equal(reopened.redo(), true);
  assert.deepEqual(reopened.blocks(), [{ ...copycat, entity: new Uint8Array([4, 5, 6]) }]);
  assert.deepEqual(reopened.blocks(), scene.blocks());
});

test("malformed saved history is rejected", () => {
  const snapshot = new SceneHistory([stone]).exportSnapshot();
  assert.throws(() => SceneHistory.fromSnapshot(null), TypeError);
  assert.throws(() => SceneHistory.fromSnapshot({ ...snapshot, formatVersion: 2 }), TypeError);
  assert.throws(() => SceneHistory.fromSnapshot({ ...snapshot, cursor: 1 }), RangeError);
  assert.throws(() => SceneHistory.fromSnapshot({ ...snapshot, revision: -1 }), RangeError);
  assert.throws(() => SceneHistory.fromSnapshot({ ...snapshot, base: [{ ...stone, entity: [-1] }] }), RangeError);
  assert.throws(() => SceneHistory.fromSnapshot({ ...snapshot, edits: [[stone]], revision: 2 }), TypeError);
});

test("placing a named asset commits its geometry and part as one reversible edit", () => {
  const scene = new SceneHistory([stone]);
  const part = { id: "gable", name: "山墙", min: { x: -3, y: 0, z: 4 }, max: { x: -3, y: 3, z: 4 } };
  assert.equal(scene.apply([stairs], [part]), true);
  part.min.x = 0;
  scene.parts()[0].max.y = 10;
  assert.equal(scene.parts()[0].min.x, -3);
  assert.equal(scene.parts()[0].max.y, 3);
  scene.apply([], [{ ...scene.parts()[0], name: "东山墙" }]);
  scene.undo();
  const reopened = SceneHistory.fromSnapshot(scene.exportSnapshot());
  assert.equal(reopened.parts()[0].name, "山墙");
  assert.equal(reopened.redo(), true);
  assert.equal(reopened.parts()[0].name, "东山墙");
  reopened.restoreVersion(0);
  assert.deepEqual(reopened.blocks(), [stone]);
  assert.deepEqual(reopened.parts(), []);
  reopened.redo();
  assert.deepEqual(reopened.blocks(), [stone, stairs]);
  assert.equal(reopened.parts()[0].name, "山墙");
  reopened.apply([], [{ id: "gable", removed: true }]);
  assert.deepEqual(reopened.parts(), []);
  assert.deepEqual(reopened.blocks(), [stone, stairs]);
  assert.equal(reopened.canRedo, false);
  reopened.undo();
  assert.equal(reopened.parts()[0].name, "山墙");
});

test("invalid part edits preserve the original state and reject malformed snapshots", () => {
  const scene = new SceneHistory([stone]);
  scene.apply([stairs]);
  scene.undo();
  const before = scene.exportSnapshot();
  const part = { id: "a", name: "梁", min: { x: 1, y: 0, z: 0 }, max: { x: 0, y: 0, z: 0 } };
  assert.throws(() => scene.apply([bricks], [part]), /bounds/);
  assert.deepEqual(scene.exportSnapshot(), before);
  for (const partEdits of [[{ at: -1, changes: [part] }], [{ at: 0, changes: [] }], [{ at: 0, changes: [part] }]]) {
    assert.throws(() => SceneHistory.fromSnapshot({ ...before, partEdits }));
  }
});
