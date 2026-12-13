import assert from "node:assert/strict";
import test from "node:test";
import { paintBlock } from "../../apps/studio/src/blockPaint.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";

test("painting mod state properties retains opaque fields, entity bytes and history on a no-op", () => {
  const point = { x: 3, y: 1, z: 2 };
  const block = { ...point, state: "example:post[waterlogged=true,axis=y,modstate=sample:brass]",
    entity: new Uint8Array([10, 0, 0, 0]) };
  const history = new SceneHistory([block]);
  assert.equal(history.apply([paintBlock(point, "example:post[axis=y]", block)]), false);
  const painted = paintBlock(point, "example:post[axis=x]", block);
  assert.deepEqual(painted, { ...block, state: block.state.replace("axis=y", "axis=x") });
  assert.equal(history.apply([painted]), true);
  assert.equal(history.undo(), true);
  assert.deepEqual(history.blocks(), [block]);
  assert.equal(history.redo(), true);
  assert.deepEqual(history.blocks(), [painted]);
  const replacement = paintBlock(point, "example:tile[axis=x]", painted);
  assert.deepEqual(replacement, { ...point, state: "example:tile[axis=x]" });
});
