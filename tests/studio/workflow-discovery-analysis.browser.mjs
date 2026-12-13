import assert from "node:assert/strict";
import { test } from "node:test";
import { sandbox } from "./workflow-service-harness.mjs";

test("workflow.get analyzes the canonical graph once per read with the same ordered commands", async t => {
  const { page } = await sandbox(t);
  const { first, second, counts } = await page.evaluate(async () => {
    const graph = {
      instances: [
        { id: "discover.palette", typeId: "palette", config: {} },
        { id: "discover.plan", typeId: "brief", config: {} },
      ],
      edges: [{ from: "discover.plan", to: "discover.palette", type: "SEMANTIC_PLAN" }],
    };
    await seed(undefined, false, []);
    await create(graph);
    const describe = Object.getOwnPropertyDescriptor;
    let analyses = 0;
    Object.getOwnPropertyDescriptor = (record, key) => {
      if (key === "instances" && record?.instances?.[0]?.id === "discover.palette") analyses++;
      return describe(record, key);
    };
    try {
      const first = await invoke("workflow.get", {}, "user");
      const firstCount = analyses;
      const second = await invoke("workflow.get", {}, "user");
      return { first, second, counts: [firstCount, analyses - firstCount] };
    } finally {
      Object.getOwnPropertyDescriptor = describe;
    }
  });
  assert.deepEqual(counts, [1, 1]);
  assert.deepEqual(second, first);
  assert.deepEqual(first.run.instances.map(({ id }) => id), ["discover.plan", "discover.palette"]);
  assert.equal(first.run.nodeContract.nodeId, "discover.plan");
  assert.deepEqual(first.run.availableCommands, [
    { nodeId: "discover.plan", action: "configure", operation: "mode" },
    { nodeId: "discover.palette", action: "configure" },
    { nodeId: "discover.plan", action: "execute" },
    { nodeId: "discover.plan", action: "configure" },
  ]);
});
