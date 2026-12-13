import assert from "node:assert/strict";
import test from "node:test";
import { requestProviderProposal } from "../../apps/studio/src/agentProvider.ts";
import { runWorkflowWithProvider } from "../../apps/studio/src/agentWorkflowProvider.ts";

const config = { kind: "byok", baseUrl: "http://127.0.0.1:1234/v1", model: "fixture" };
const context = { projectId: "house", revision: 1, contextRevision: 0 };
const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: args } });
for (const mode of ["general", "workflow"]) for (const attempts of [1, 2, 3]) {
  test(mode + " with " + attempts + " malformed replies", async t => {
    let requests = 0, reads = 0, writes = 0;
    const errors = [];
    t.mock.method(globalThis, "fetch", async (_url, request) => {
      const { messages, tools } = JSON.parse(request.body);
      if (mode === "workflow") assert.ok(tools.some(tool => tool.function.name === "domain_call"));
      if (requests) {
        const feedback = mode === "workflow" ? JSON.parse(messages[1].content).context.correction : JSON.parse(messages.at(-1).content);
        errors.push(feedback.error.code);
      }
      const guards = { projectId: "house", revision: 1, contextRevision: 0 };
      const step = mode === "general" ? { domain: "construction", action: "preview_operations", args: {
        guards, opId: "op", label: "Roof", operations: [{ type: "set", from: { x: 0, y: 0, z: 0 }, block: "oak_planks" }],
      } } : { domain: "workflow", action: "step", args: {
        guards, expectedRunVersion: 1, runId: "r", opId: "op", nodeId: "plan.brief", action: "execute",
      } };
      const turns = [[call("a", "scene_state", "{")],
        [call("b", "scene_state", "{}"), call("c", "domain_call", JSON.stringify(step))],
        [call("d", "scene_state", '{"unexpected":true}')]];
      const message = requests < attempts ? { tool_calls: turns[requests] } : { content: "fixed" };
      requests++;
      return Response.json({ choices: [{ message }] });
    });
    const read = async () => { reads++; };
    const signal = new AbortController().signal;
    const result = mode === "general"
      ? requestProviderProposal(config, "House", { blockCount: 0, materials: [] }, signal, { read, allowBuildOperations: true })
      : runWorkflowWithProvider(config, "House", { read, context: () => context, allowImages: false, call: async name => {
        if (name !== "workflow.get") writes++;
        return { status: "ready", run: { ...context, runId: "r", runVersion: 1, currentInstance: "plan.brief", nodes: {},
          instances: [{ id: "plan.brief", typeId: "brief", config: {} }] } };
      } }, signal);
    if (attempts === 3) await assert.rejects(result, /工作台协议|工作流工具调用无效/);
    else assert.equal((await result).message, "fixed");
    assert.equal(requests, Math.min(attempts + 1, 3));
    assert.deepEqual(errors, attempts === 1 ? ["json"] : ["json", "batch"]);
    assert.equal(reads + writes, 0);
  });
}

test("native protocol rejections carry safe correction guidance through the existing task field", async t => {
  const sent = [];
  const native = { invoke: async (name, args) => {
    if (name !== "provider_propose") return;
    sent.push(args.task);
    if (sent.length === 1) throw "response";
    return { kind: "message", message: "fixed" };
  } };
  t.after(() => { delete globalThis.window; });
  globalThis.window = { __TAURI__: { core: native } };
  const result = await requestProviderProposal(config, "Replace the roof", { blockCount: 1,
    materials: [{ blockId: "minecraft:stone", count: 1 }] }, new AbortController().signal);
  assert.equal(result.message, "fixed");
  assert.equal(sent[0], "Replace the roof");
  assert.equal(JSON.parse(sent[1].slice(sent[0].length)).error.code, "protocol");
});

test("native retries preserve every character of a task at the bridge limit", async t => {
  const task = "建".repeat(3999) + "完";
  const sent = [];
  globalThis.window = { __TAURI__: { core: { invoke: async (name, args) => {
    if (name !== "provider_propose") return;
    sent.push(args.task);
    throw "response";
  } } } };
  t.after(() => { delete globalThis.window; });
  await assert.rejects(requestProviderProposal(config, task, { blockCount: 1,
    materials: [{ blockId: "minecraft:stone", count: 1 }] }, new AbortController().signal), /工作台协议/);
  assert.deepEqual(sent, [task, task, task]);
});
