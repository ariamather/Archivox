import assert from "node:assert/strict";
import test from "node:test";
import { exportAgentBlueprint } from "../../apps/studio/src/agentExport.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeBlueprint } from "../../packages/schematic/src/exchange.ts";

test("project.export crops a large native project without a source schematic", async () => {
  const block = { x: 180, y: 90, z: 190, state: "minecraft:stone" };
  const project = { title: "Large plot", generation: 4, history: new SceneHistory([block]), size: { width: 200, height: 100, length: 200 } };
  let downloaded;
  const result = await exportAgentBlueprint(project, { format: "schem", download: true }, () => {}, async (format, bytes) => {
    downloaded = await decodeBlueprint(format, bytes);
    return true;
  });
  assert.equal(result.version, "1.20.1");
  assert.equal(result.downloaded, true);
  assert.deepEqual(downloaded.size, { width: 1, height: 1, length: 1 });
  assert.deepEqual(downloaded.offset, [180, 90, 190]);
});
