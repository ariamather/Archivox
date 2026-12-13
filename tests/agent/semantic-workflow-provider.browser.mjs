import assert from "node:assert/strict";
import test from "node:test";
import { plannedWholeGraph, plannedShellGraph, plannedImportedGraph, strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { sandbox } from "../studio/workflow-service-harness.mjs";

for (const [template, makeGraph, path] of [
  ["whole_build", plannedWholeGraph, ["plan.plot"]],
  ["shell_then_interior", plannedShellGraph, ["plan.shell"]],
  ["imported_fitout", plannedImportedGraph, ["base.shell", "plan.rooms"]],
  ["photo_replica", strictPhotoGraph, ["ref.photo"]],
]) test("browser provider follows " + template + " instance contracts and human gates", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async ({ template, graph }) => {
    const { runWorkflowWithProvider } = await import("/src/agentWorkflowProvider.ts");
    const blocks = [];
    if (template === "imported_fitout") {
      for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) {
        blocks.push({ x, y: 0, z, state: "minecraft:stone" });
      }
      blocks.push({ x: 0, y: 1, z: 0, state: "minecraft:stone" }, { x: 0, y: 2, z: 0, state: "minecraft:stone" });
    }
    await seed({ width: 6, height: 5, length: 6 }, false, [], blocks);
    const preset = template === "photo_replica" ? "replication" : "standard";
    const before = read().blocks, seen = [], contracts = [], writes = [], denied = [];
    const originalFetch = window.fetch;
    window.fetch = async (url, options) => {
      if (!String(url).endsWith("/chat/completions")) return originalFetch(url, options);
      const { messages, tools } = JSON.parse(options.body);
      if (/\b(?:scene_inspect|scene_render)\b/.test(messages[0].content) ||
          tools.some(tool => ["scene_inspect", "scene_render"].includes(tool.function.name))) {
        throw new Error("Candidate scene tools leaked into the workflow profile.");
      }
      const prompt = JSON.parse(messages[1].content);
      const { run } = prompt.workflow;
      const { nodeId, context } = prompt;
      const contract = run.nodeContract;
      const schema = prompt.step.inputSchema;
      if (nodeId !== run.currentInstance || contract.nodeId !== nodeId || !new RegExp(schema.properties.nodeId.pattern).test(nodeId)) {
        throw new Error("The provider did not receive the active semantic instance and its contract.");
      }
      if (messages.length > 2) {
        denied.push(JSON.parse(messages.at(-1).content).error?.code);
        return Response.json({ choices: [{ message: { content: "Waiting for the Studio user." } }] });
      }
      contracts.push(contract);
      const reference = contract.action === "configure";
      const action = reference ? "approve" : contract.action;
      const input = reference ? { operation: "G0" } :
        template === "whole_build" ? { ...contract.exampleInput, delivery: { kind: "structure" } } : contract.exampleInput;
      const request = { guards: { projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision }, runId: run.runId, expectedRunVersion: run.runVersion,
        nodeId, action, opId: crypto.randomUUID(), input };
      return Response.json({ choices: [{ message: { tool_calls: [{ id: crypto.randomUUID(), type: "function",
        function: { name: "domain_call", arguments: JSON.stringify({ domain: "workflow", action: "step", args: request }) } }] } }] });
    };
    try {
      const outcome = await runWorkflowWithProvider({ kind: "byok", baseUrl: "http://127.0.0.1:1234/v1", model: "fixture" },
        "Plan a small building", { context: read, allowImages: false, onNode: node => seen.push(node),
          creation: () => ({ preset, graph, choice: template, humanApproval: true }),
          call: (name, args, ...rest) => {
            if (name === "workflow.step") writes.push([args.nodeId, args.action]);
            return invoke(name, args, ...rest);
          },
          read: () => { throw new Error("Unexpected provider read"); } }, new AbortController().signal);
      const after = await readRun();
      return { outcome, seen, contracts, writes, denied, current: after.run.currentInstance,
        sceneUnchanged: JSON.stringify(before) === JSON.stringify(read().blocks),
        approved: after.run.nodes[after.run.currentInstance].status === "succeeded" };
    } finally {
      window.fetch = originalFetch;
    }
  }, { template, graph: makeGraph() });
  assert.deepEqual(result.seen, path);
  assert.deepEqual(result.contracts.map(contract => contract.nodeId), path);
  assert.equal(result.current, path.at(-1));
  assert.equal(result.outcome.status, "waiting_for_user");
  assert.equal(result.approved, false);
  assert.equal(result.sceneUnchanged, true);
  if (template === "photo_replica") {
    assert.deepEqual(result.writes, []);
    assert.deepEqual(result.denied, ["waiting_for_user"]);
    assert.equal(result.contracts[0].exampleInput.operation, "reference");
  } else {
    assert.deepEqual(result.writes, path.map(id => [id, "execute"]));
    assert.deepEqual(result.denied, []);
    assert.equal(result.contracts.at(-1).approve.requiresHuman, true);
  }
});
