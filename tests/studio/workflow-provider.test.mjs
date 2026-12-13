import assert from "node:assert/strict";
import test from "node:test";
import { toolLeaf } from "../../apps/relay/catalog.mjs";
import { authoredShellGraph, replicaFitoutGraph } from "./workflow-semantic-fixtures.mjs";
import { workflowStepFailure, workflowStepRecovery } from "../../apps/studio/src/workflowStepRecovery.ts";
import { runWorkflowWithProvider } from "../../apps/studio/src/agentWorkflowProvider.ts";

const context = { projectId: "house", revision: 3, contextRevision: 0 };
const config = { kind: "byok", baseUrl: "http://127.0.0.1:1234/v1", model: "fixture" };
const runId = "workflow";
const instancePattern = new RegExp(toolLeaf("workflow.step").wire.inputSchema.properties.nodeId.pattern);
const command = (nodeId, action, operation) => ({ nodeId, action, ...(operation && { operation }) });
const result = (nodeId, { preset = "standard", status = "ready", stageStatus = "ready", commands, ...rest } = {}) => ({
  ...context, status,
  run: { projectId: context.projectId, runId, runVersion: 1, preset,
    instances: (preset === "replication" ? replicaFitoutGraph() : authoredShellGraph({ roles: true, style: true })).instances,
    currentInstance: nodeId, nodes: { [nodeId]: { status: stageStatus } }, availableCommands: commands ?? [], ...rest },
});

function fixture(t, initial, turns, { allowImages = true, step, view } = {}) {
  const writes = [], visits = [], prompts = [], reads = [];
  let state = initial;
  t.mock.method(globalThis, "fetch", async (_endpoint, request) => {
    const { messages } = JSON.parse(request.body);
    const prompt = JSON.parse(messages[1].content);
    const replies = messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
    const images = messages.filter(message => message.role === "user" && Array.isArray(message.content));
    const index = prompts.length;
    prompts.push(prompt);
    const call = (name, args) => ({ id: "call-" + index, type: "function", function: { name, arguments: JSON.stringify(args) } });
    const invoke = (nodeId, action, input) => call("domain_call", { domain: "workflow", action: "step", args: {
      guards: { projectId: context.projectId, revision: state.revision, contextRevision: state.contextRevision },
      expectedRunVersion: state.run.runVersion, runId, opId: "op-" + index, nodeId, action, ...(input && { input }),
    } });
    const turn = turns[index];
    assert.ok(turn, "Unexpected model turn " + index);
    const answer = turn({ prompt, replies, images, call, invoke, tools: JSON.parse(request.body).tools });
    return Response.json({ choices: [{ message: typeof answer === "string" ? { content: answer } : { tool_calls: [answer] } }] });
  });
  const options = {
    context: () => ({ ...context, revision: state.revision }), allowImages, onNode: id => visits.push(id),
    read: async () => { throw new Error("Unexpected read"); },
    call: async (name, args, caller) => {
      assert.equal(caller, "provider");
      if (name === "workflow.get" && args.review && view) return view(args, state);
      if (name === "workflow.get") { reads.push(args); return state; }
      if (name === "workflow.view" && view) return view(args);
      assert.equal(name, "workflow.step");
      writes.push(args);
      const response = step?.(args);
      state = response?.live ?? response;
      return response?.receipt ?? state;
    },
  };
  return { writes, visits, prompts, reads, advance: () => runWorkflowWithProvider(config, "Build a house", options, new AbortController().signal) };
}

test("prepares a free ref.style and uses the next commands from the write without another read", async t => {
  const prepare = command("ref.style", "configure", "reference");
  const next = result("plan.brief");
  assert.ok(instancePattern.test("ref.style"));
  const wireNode = "ref.style";
  const service = fixture(t, result("ref.style", { commands: [prepare] }), [
    ({ prompt, invoke }) => {
      assert.equal(prompt.nodeId, "ref.style");
      assert.equal(prompt.workflow.run.currentInstance, "ref.style");
      assert.deepEqual(prompt.workflow.run.availableCommands, [prepare]);
      return invoke(wireNode, "configure", { operation: "reference", pack: { mode: "style" } });
    },
    ({ invoke }) => invoke("plan.brief", "execute"),
    ({ replies }) => {
      assert.equal(replies.at(-1).error.code, "workflow_node_scope");
      return "The provider has no planning command in this snapshot.";
    },
  ], { step: () => next });
  assert.match((await service.advance()).message, /no planning command/);
  assert.deepEqual(service.visits, ["ref.style", "plan.brief"]);
  assert.equal(service.writes.length, 1);
  assert.equal(service.writes[0].nodeId, wireNode);
  assert.deepEqual(service.reads, [{}]);
});

test("a strict reference draft pauses at G0 and cannot be approved by the provider", async t => {
  const prepare = command("ref.photo", "configure", "reference");
  const service = fixture(t, result("ref.photo", { preset: "replication", commands: [prepare] }), [
    ({ invoke }) => invoke("ref.photo", "approve", { operation: "G0" }),
    ({ invoke, replies }) => {
      assert.equal(replies.at(-1).error.code, "waiting_for_user");
      return invoke("ref.photo", "configure", { operation: "reference", pack: { mode: "strict" } });
    },
  ], { step: () => result("ref.photo", { preset: "replication", status: "waiting_for_user", stageStatus: "awaiting_review", commands: [prepare] }) });
  assert.deepEqual(await service.advance(), { status: "waiting_for_user", nodeId: "ref.photo", message: undefined });
  assert.deepEqual(await service.advance(), { status: "waiting_for_user", nodeId: "ref.photo" });
  assert.equal(service.writes.length, 1);
  assert.equal(service.prompts.length, 2);
});

test("a strict G1 draft stops before prompting the provider", async t => {
  const service = fixture(t, result("plan.macro", { preset: "replication", status: "waiting_for_user", stageStatus: "awaiting_review" }), []);
  assert.deepEqual(await service.advance(), { status: "waiting_for_user", nodeId: "plan.macro" });
  assert.deepEqual(service.prompts, []);
});

for (const nodeId of ["review.g2", "review.photo"]) test(nodeId + " may submit Check-2 evidence and leaves G2 for the user", async t => {
  const evidence = command(nodeId, "configure", "evidence");
  const instances = [{ id: nodeId, typeId: "review", config: { lock: "shell" } }];
  const pending = result(nodeId, { preset: "replication", status: "waiting_for_user", stageStatus: "awaiting_review",
    commands: [evidence], instances });
  const service = fixture(t, pending, [
    ({ invoke }) => invoke(nodeId, "approve", { operation: "G2" }),
    ({ invoke, replies }) => {
      assert.equal(replies.at(-1).error.code, "waiting_for_user");
      return invoke(nodeId, "configure", { operation: "evidence", receipt: {} });
    },
  ], { step: () => ({ ...pending, run: { ...pending.run, availableCommands: [] } }) });
  assert.equal((await service.advance()).status, "waiting_for_user");
  assert.deepEqual(await service.advance(), { status: "waiting_for_user", nodeId });
  assert.deepEqual(service.writes.map(({ action, input }) => [action, input.operation]), [["configure", "evidence"]]);
});

test("strict review.interior uses consent and matching candidate views like regular inspection", async t => {
  const request = { runId, candidateId: "interior-candidate", viewId: "interior-view" };
  const pending = result("review.interior", { preset: "replication", status: "waiting_for_user", stageStatus: "awaiting_review",
    instances: [{ id: "review.interior", typeId: "review", config: { lock: "none" } }],
    commands: [command("review.interior", "approve")] });
  const service = fixture(t, result("review.interior", { preset: "replication", commands: [command("review.interior", "execute")] }), [
    ({ invoke }) => invoke("review.interior", "execute"),
    ({ invoke, replies }) => {
      assert.deepEqual(replies.at(-1).run.availableCommands, pending.run.availableCommands);
      return invoke("review.interior", "approve", { candidateId: request.candidateId, verdict: "pass" });
    },
    ({ call, replies }) => {
      assert.equal(replies.at(-1).error.code, "waiting_for_user");
      return call("domain_call", { domain: "workflow", action: "view", args: request });
    },
    ({ invoke, images }) => {
      assert.equal(images.length, 1);
      return invoke("review.interior", "approve", { candidateId: request.candidateId, verdict: "pass" });
    },
  ], { step: ({ action }) => {
    if (action === "approve") return result(null, { preset: "replication", status: "succeeded" });
    return pending;
  },
    view: args => ({ ...args, image: { mimeType: "image/png", data: "iVBORw0KGgo=" } }) });
  assert.deepEqual(await service.advance(), { status: "succeeded" });
  assert.deepEqual(service.writes.map(({ action }) => action), ["execute", "approve"]);
});

test("strict review.interior can use its advertised scoped repair to return to build.interior", async t => {
  const pending = result("review.interior", { preset: "replication", status: "waiting_for_user", stageStatus: "awaiting_review",
    commands: [command("build.interior", "rerun")],
    instances: [{ id: "review.interior", typeId: "review", config: { lock: "none" } }],
    connections: [{ from: "build.interior", to: "review.interior", type: "CANDIDATE_SCENE" }] });
  const service = fixture(t, pending, [
    ({ invoke }) => invoke("build.interior", "rerun", { partIds: ["room"] }),
    ({ prompt }) => {
      assert.equal(prompt.nodeId, "build.interior");
      assert.equal(prompt.workflow.run.shellLock.baseMarker, "g2-shell");
      return "Repair is ready.";
    },
  ], { step: () => result("build.interior", { preset: "replication", shellLock: { baseMarker: "g2-shell" } }) });
  assert.equal((await service.advance()).message, "Repair is ready.");
  assert.deepEqual(service.writes[0].input, { partIds: ["room"] });
});

test("a semantic review reruns only the available build paired by its candidate edge", async t => {
  const review = "review.finish", build = "build.whole", other = "build.other";
  const instances = [{ id: review, typeId: "review", config: { lock: "none" } },
    { id: build, typeId: "build" }, { id: other, typeId: "build" }];
  const pending = result(review, { status: "waiting_for_user", stageStatus: "awaiting_review", instances,
    commands: [command(build, "rerun"), command(other, "rerun")],
    connections: [{ from: build, to: review, type: "CANDIDATE_SCENE" }] });
  const service = fixture(t, pending, [
    ({ invoke }) => invoke(other, "rerun", { partIds: ["roof"] }),
    ({ replies, invoke }) => {
      assert.equal(replies.at(-1).error.code, "workflow_node_scope");
      return invoke(build, "rerun", { partIds: ["roof"] });
    },
    () => "Repair is ready.",
  ], { step: () => result(build, { instances }) });
  assert.equal((await service.advance()).message, "Repair is ready.");
  assert.deepEqual(service.visits, [review, build]);
  assert.deepEqual(service.writes.map(({ nodeId }) => nodeId), [build]);
});

test("a semantic strict build dispatches its matching preview unchanged", async t => {
  const stage = "build.shell";
  const current = result(stage, { preset: "replication", commands: [command(stage, "execute")] });
  const preview = { previewId: "connection-preview", partId: "roof", guideId: "roof-guide" };
  const service = fixture(t, current, [({ prompt, invoke }) => {
    assert.equal(prompt.nodeId, stage);
    return invoke(stage, "execute", preview);
  }], { step: () => result(null, { status: "succeeded" }) });
  assert.equal((await service.advance()).status, "succeeded");
  assert.deepEqual(service.writes[0].input, preview);
});

const configureRef = command("ref.photo", "configure", "reference");
const strictApprove = (nodeId, gate) => command(nodeId, "approve", gate);
const execute = nodeId => command(nodeId, "execute");
const automatic = (nodeId, runVersion, commands, { status = "ready", required = [], exampleInput, ...rest } = {}) =>
  result(nodeId, { preset: "replication", humanApproval: false, status, stageStatus: status, runVersion, commands,
    nodeContract: { nodeId, action: nodeId === "ref.photo" ? "configure" : "execute", required,
      ...(exampleInput && { approve: { requiresHuman: false, exampleInput } }) }, ...rest });

test("automatic strict provider continues through G0, G1 and structural G2 without candidate image consent", async t => {
  const reference = { operation: "reference", pack: { mode: "strict" } };
  const layout = { macro: { front: "+z", guides: [] } };
  const transport = fixture(t, automatic("ref.photo", 1, [configureRef], { required: ["pack"] }), [
    ({ prompt, invoke, tools }) => {
      assert.equal(tools.some(tool => tool.function.name === "domain_call"), true);
      assert.deepEqual(prompt.context.authorCommands, [configureRef]);
      return invoke("ref.photo", "configure", reference);
    },
    ({ prompt, invoke }) => {
      assert.equal(prompt.nodeId, "plan.macro");
      return invoke("plan.macro", "execute", layout);
    },
  ], { allowImages: false, step: ({ expectedRunVersion }) => ({
    1: automatic("ref.photo", 2, [strictApprove("ref.photo", "G0")], { status: "awaiting_review" }),
    2: automatic("plan.macro", 3, [execute("plan.macro")], { required: ["macro.guides"] }),
    3: automatic("plan.macro", 5, [strictApprove("plan.macro", "G1")], { status: "awaiting_review" }),
    5: { ...automatic("review.g2", 6, [execute("review.g2")]), revision: 4 },
    6: { ...automatic("review.g2", 8, [strictApprove("review.g2", "G2")], { status: "awaiting_review" }), revision: 4 },
    8: { ...automatic(null, 9, [], { status: "succeeded" }), revision: 5 },
  })[expectedRunVersion] });
  assert.equal((await transport.advance()).status, "succeeded");
  assert.deepEqual(transport.writes.map(({ action, input, expectedRevision }) => [action, input, expectedRevision]), [
    ["configure", reference, 3], ["approve", { operation: "G0" }, 3], ["execute", layout, 3],
    ["approve", { operation: "G1" }, 3], ["execute", {}, 4], ["approve", { operation: "G2" }, 4],
  ]);
  assert.equal(transport.prompts.length, 2);
  assert.ok(transport.writes.every(({ opId }) => !opId.startsWith("op-")));
});

test("automatic strict hard review repairs a published rule then asks the model for scoped construction", async t => {
  const repair = command("review.g2", "rerun", "repair"), parts = ["roof"];
  const jobs = [{ partId: "roof", guideId: "shell", code: 'voxel.block(0,0,0,"minecraft:stone")' }];
  const state = automatic("review.g2", 5, [repair], { status: "awaiting_review" });
  const transport = fixture(t, state, [
    ({ prompt, invoke }) => {
      assert.equal(prompt.nodeId, "build.shell");
      assert.deepEqual(prompt.workflow.run.nodes["build.shell"].stalePartIds, parts);
      return invoke("build.shell", "execute", { useExample: true });
    },
    ({ invoke, replies }) => {
      assert.equal(replies.at(-1).error.code, "workflow_node_scope");
      return invoke("build.shell", "execute", { jobs });
    },
  ], {
    allowImages: false,
    view: ({ review }, live) => {
      assert.equal(review.scopeId, "root");
      return { ...context, gate: "G2", runId, runVersion: live.run.runVersion, inspectionRepairs: [
        { rule: "out_of_bounds", route: { kind: "Human" }, reason: "unresolved_route" },
        { rule: "circulation", route: { kind: "Build", partIds: parts } },
      ] };
    },
    step: ({ expectedRunVersion }) => ({
      5: automatic("build.shell", 6, [execute("build.shell")], { required: ["jobs"], nodes: { "build.shell": { status: "ready", stalePartIds: parts } } }),
      6: automatic("review.g2", 8, [execute("review.g2")]),
      8: automatic("review.g2", 10, [strictApprove("review.g2", "G2")], { status: "awaiting_review" }),
      10: automatic(null, 11, [], { status: "succeeded" }),
    })[expectedRunVersion],
  });
  assert.equal((await transport.advance()).status, "succeeded");
  assert.deepEqual(transport.writes.map(({ action, input }) => [action, input]), [
    ["rerun", { operation: "repair", rule: "circulation" }], ["execute", { jobs }], ["execute", {}],
    ["approve", { operation: "G2" }],
  ]);
});

test("model creation preserves the explicit run policy selected in the board", async t => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("Unexpected model turn"); });
  for (const humanApproval of [false, true]) {
    let state = { run: null }, reads = 0, contextRevision = context.contextRevision;
    const graph = authoredShellGraph({ roles: true });
    const options = { context: () => ({ ...context, contextRevision }), creation: () => ({ preset: "standard", graph, choice: "custom", humanApproval }),
      allowImages: false, read: async () => { throw new Error("Unexpected read"); },
      call: async (name, args, caller) => {
        assert.equal(caller, "provider");
        if (name === "workflow.create") {
          assert.equal(args.humanApproval, humanApproval);
          assert.deepEqual(args.graph, graph);
          contextRevision++;
          state = { ...result(null, { humanApproval, status: "succeeded" }), contextRevision,
            guards: { projectId: context.projectId, revision: context.revision, contextRevision } };
        } else {
          assert.equal(name, "workflow.get");
          reads++;
        }
        return state;
      } };
    assert.equal((await runWorkflowWithProvider(config, "Build a house", options, new AbortController().signal)).status, "succeeded");
    assert.equal(reads, 1);
  }
});

test("the provider receives the verified refusal and corrects the input with a fresh operation", async t => {
  const nodeId = "build.shell", execute = command(nodeId, "execute");
  const initial = result(nodeId, { commands: [execute] });
  const guards = { projectId: context.projectId, revision: context.revision, contextRevision: context.contextRevision };
  const key = { nodeId, action: "execute", input: {}, caller: "provider" };
  const error = { code: "invalid_workflow_input", message: "Specify a construction part. " + "部".repeat(600),
    details: { reason: "invalid_part", path: "input.partIds", nodeId } };
  const { recovery } = workflowStepRecovery(error, key, { runVersion: initial.run.runVersion,
    currentInstance: nodeId, availableCommands: [execute] }, false);
  const refusal = { ...initial, guards, error: { ...error, recovery },
    run: { ...initial.run, nodeContract: { nodeId, action: "execute", required: ["jobs[]"] } } };
  const service = fixture(t, initial, [
    ({ invoke }) => invoke(nodeId, "execute", {}),
    ({ invoke, replies }) => {
      assert.deepEqual(replies.at(-1), refusal);
      return invoke(nodeId, "execute", { jobs: [{ partId: "wall", code: 'voxel.block(0,0,0,"stone")' }] });
    },
  ], { step: args => args.input.jobs ? result(null, { status: "succeeded", runVersion: 3 }) : { live: initial, receipt: refusal } });
  assert.equal((await service.advance()).status, "succeeded");
  assert.deepEqual(service.writes.map(({ opId, expectedRunVersion }) => [opId, expectedRunVersion]), [["op-0", 1], ["op-1", 1]]);
  assert.deepEqual(service.reads, [{}]);
});

for (const [code, next] of [["project_conflict", "refresh"], ["result_unknown", "edit_receipt"]]) {
  test(`the provider preserves ${code} and requires ${next} before a new write`, async t => {
    const nodeId = "build.shell";
    const message = "Workflow receipt handling. " + "部".repeat(600);
    const service = fixture(t, result(nodeId, { commands: [command(nodeId, "execute")] }), [
      ({ invoke }) => invoke(nodeId, "execute", {}),
      ({ replies }) => {
        assert.deepEqual(replies.at(-1), workflowStepFailure(code, message));
        assert.equal(replies.at(-1).error.recovery.next, next);
        return "Waiting for receipt recovery.";
      },
    ], { step: () => { throw Object.assign(new Error(message), { code }); } });
    await service.advance();
    assert.equal(service.writes.length, 1);
  });
}

test("repair unavailable advertises a retry only when the caller can rerun the review", () => {
  const nodeId = "review.shell", error = { code: "invalid_workflow_input", message: "The paired repair is unavailable.",
    details: { reason: "repair_unavailable", nodeId } };
  const step = { caller: "provider", nodeId, action: "rerun", input: {} };
  const facts = { runVersion: 7, currentInstance: nodeId, availableCommands: [] };
  assert.equal(workflowStepRecovery(error, step, facts, false).recovery.retryable, false);
  assert.deepEqual(workflowStepRecovery(error, step, { ...facts, availableCommands: [command(nodeId, "rerun")] }, false).recovery,
    { retryable: true, next: "repair_then_reinspect", expectedRunVersion: 7, opId: "new" });
});
