import { strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestSsr, viteFsUrl } from "../support/test-host.mjs";

const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
// Vite's SSR loader takes a filesystem path here, unlike browser-facing Vite URLs.
const core = decodeURI(viteFsUrl(new URL("../../packages/core/src/", import.meta.url)));
let vite, newWorkflowRun, reduceWorkflowRun;
let analyzeWorkflowRunGraph, analyzeWorkflowGraphSnapshot;
let SceneHistory, summarizeWorkflow, workflowAvailableCommands, workflowNodeContract;
let createTemplateGraph;

before(async () => {
  vite = await createTestSsr({ root: studio, configFile: false });
  ({ SceneHistory } = await vite.ssrLoadModule(`${core}index.ts`));
  ({ createTemplateGraph } = await vite.ssrLoadModule(`${core}workflowTemplates.ts`));
  ({ analyzeWorkflowRunGraph } = await vite.ssrLoadModule(`${core}workflowRunProjection.ts`));
  ({ analyzeWorkflowGraphSnapshot } = await vite.ssrLoadModule(`${core}workflowGraphAnalysis.ts`));
  ({ newWorkflowRun, reduceWorkflowRun } = await vite.ssrLoadModule("/src/workflowRunState.ts"));
  ({ summarizeWorkflow } = await vite.ssrLoadModule("/src/workflowArtifacts.ts"));
  ({ workflowAvailableCommands } = await vite.ssrLoadModule("/src/workflowCommandDispatcher.ts"));
  ({ workflowNodeContract } = await vite.ssrLoadModule("/src/workflowNodeContract.ts"));
});

after(async () => { await vite?.close(); });

const graphFixture = () => ({
  instances: [
    { id: "brief.linked", typeId: "brief", config: {} },
    { id: "ref.style", typeId: "reference", config: { mode: "style" } },
    { id: "brief.free", typeId: "brief", config: {} },
  ],
  edges: [{ from: "ref.style", to: "brief.linked", type: "STYLE_REFERENCE" }],
});

const discovery = { stale: false, layoutRepair: () => false, layoutRestart: () => true };

test("named automatic approval discovery requires a fresh review and its eligibility predicate", () => {
  const { run } = newWorkflowRun("audit", "base", "replication", 1, { graph: strictPhotoGraph() });
  for (const node of Object.values(run.nodes)) node.status = "succeeded";
  for (const [nodeId, operation] of [["plan.macro", "G1"], ["review.g2", "G2"]]) {
    run.nodes[nodeId].status = "awaiting_review";
    const options = { ...discovery, projectMode: "strict_replication",
      automaticReplicationApproval: (id, gate) => id === nodeId && gate === operation };
    const expected = [{ nodeId, operation, action: "approve" }];
    const approvals = (caller, options) => workflowAvailableCommands(run, caller, options).filter(command => command.action === "approve");
    for (const caller of ["user", "mcp", "provider"]) {
      assert.deepEqual(approvals(caller, options), expected);
      assert.deepEqual(approvals(caller, { ...options, stale: true }), []);
      assert.deepEqual(approvals(caller, discovery), []);
    }
    run.nodes[nodeId].status = "succeeded";
  }
});

function analysisReads(run) {
  let reads = 0;
  run.graph = new Proxy(run.graph, {
    ownKeys(graph) {
      reads++;
      return Reflect.ownKeys(graph);
    },
  });
  return () => reads;
}

test("one analysis supports the same ordered discovery in either read order", () => {
  const row = newWorkflowRun("audit", "checkpoint:0:0", "standard", 1, { graph: graphFixture() });
  const { run } = row;
  const reads = analysisReads(run);
  const history = new SceneHistory();
  const request = first => {
    const analysis = analyzeWorkflowRunGraph(run);
    const summarize = () => summarizeWorkflow(row, 0, history, 0, undefined, undefined, undefined, analysis);
    const contractFor = () => workflowNodeContract("ref.style", run, () => history.workflowState(), { analysis });
    const commandsFor = () => workflowAvailableCommands(run, "user", discovery, analysis);
    const commands = first === "commands" ? commandsFor() : undefined;
    const contract = first === "contract" ? contractFor() : undefined;
    const summary = summarize();
    return { summary, contract: contract ?? contractFor(), commands: commands ?? commandsFor() };
  };
  const summarized = request("summary");
  assert.equal(reads(), 1);
  assert.deepEqual(request("contract"), summarized);
  assert.equal(reads(), 2);
  assert.deepEqual(request("commands"), summarized);
  assert.equal(reads(), 3);
  assert.deepEqual(summarized.summary.run.instances.map(({ id }) => id), ["ref.style", "brief.linked", "brief.free"]);
  assert.equal(summarized.summary.run.currentInstance, "ref.style");
  assert.equal(summarized.summary.protocol.projectionNodeId, "ref.style");
  assert.equal(summarized.contract.exampleInput.pack.mode, "style");
  assert.deepEqual(summarized.commands, [
    { nodeId: "ref.style", action: "configure", operation: "mode" },
    { nodeId: "brief.linked", action: "configure" },
    { nodeId: "ref.style", action: "configure", operation: "reference" },
    { nodeId: "brief.free", action: "configure" },
  ]);
  assert.deepEqual(workflowAvailableCommands(run, "user", discovery), summarized.commands);
  assert.deepEqual(workflowAvailableCommands(run, "user", discovery), summarized.commands);
  assert.equal(reads(), 5);
});

test("graph and reference configuration changes get detached analyses", () => {
  const graph = graphFixture();
  const original = analyzeWorkflowGraphSnapshot(graph);
  graph.edges[0].to = "brief.free";
  graph.instances[1].config.mode = "strict";
  graph.edges[0].type = "REFERENCE_PACK";
  const edited = analyzeWorkflowGraphSnapshot(graph);

  assert.deepEqual(original.compiled.order, ["ref.style", "brief.linked", "brief.free"]);
  assert.deepEqual(edited.compiled.order, ["brief.linked", "ref.style", "brief.free"]);
  assert.equal(original.compiled.inputs["brief.linked"].STYLE_REFERENCE, "ref.style");
  assert.equal(edited.compiled.inputs["brief.free"].REFERENCE_PACK, "ref.style");
  assert.deepEqual(original.compiled.downstream["ref.style"], ["brief.linked"]);
  assert.deepEqual(edited.compiled.downstream["ref.style"], ["brief.free"]);
  assert.equal(original.instance("ref.style").config.mode, "style");
  assert.equal(edited.instance("ref.style").config.mode, "strict");
  assert.throws(() => original.compiled.order.reverse(), TypeError);
  assert.throws(() => { original.graph.edges[0].to = "brief.free"; }, TypeError);
});

test("concurrent discovery reads fresh run state for the same graph", async () => {
  const { run } = newWorkflowRun("audit", "base", "standard", 1, { graph: graphFixture() });
  const reads = analysisReads(run);
  const active = { ...run, nodes: { ...run.nodes, "ref.style": { ...run.nodes["ref.style"], status: "running" } } };
  const read = async (run, caller) => {
    const analysis = analyzeWorkflowRunGraph(run);
    await Promise.resolve();
    return workflowAvailableCommands(run, caller, discovery, analysis);
  };
  const [human, running, mcp] = await Promise.all([read(run, "user"), read(active, "user"), read(run, "mcp")]);
  assert.equal(reads(), 3);
  assert.equal(human[0].operation, "mode");
  assert.deepEqual(running, []);
  assert.ok(mcp.every(command => command.operation !== "mode"));
});

test("an explicit graph edit uses the new topology while retaining the prior analysis", async () => {
  const row = newWorkflowRun("audit", "base", "standard", 1, { graph: graphFixture() });
  const before = analyzeWorkflowRunGraph(row.run);
  const graph = graphFixture();
  graph.edges[0].to = "brief.free";
  const edited = await reduceWorkflowRun(row, { nodeId: "brief.linked", action: "configure", graph, expectedRunVersion: 1, opId: "rewire" },
    { projectGeneration: 0, caller: "user" }, before);
  assert.equal(row.run.currentInstance, "ref.style");
  assert.equal(edited.run.currentInstance, "brief.linked");
  assert.equal(before.compiled.inputs["brief.linked"].STYLE_REFERENCE, "ref.style");
  assert.equal(analyzeWorkflowRunGraph(edited.run).compiled.inputs["brief.free"].STYLE_REFERENCE, "ref.style");
});

test("a saved interior graph carries its explicit basis into discovery", () => {
  const graph = {
    instances: [
      { id: "plan.macro", typeId: "layout", config: { scope: "exterior", guides: "authored" } },
      { id: "plan.rooms", typeId: "layout", config: { scope: "interior", guides: "authored", basis: "macro" } },
    ],
    edges: [{ from: "plan.macro", to: "plan.rooms", type: "MACRO_GUIDES" }],
  };
  const row = newWorkflowRun("audit", "checkpoint:0:0", "standard", 1, { graph });
  const stored = structuredClone(row.run);
  const run = stored;
  const graphAnalysis = analyzeWorkflowRunGraph(run);
  assert.deepEqual(graphAnalysis.compiled.interiorBasis["plan.rooms"], { basis: "macro", producerId: "plan.macro" });
  const reads = analysisReads(run);
  const summary = summarizeWorkflow({ ...row, run }, 0, new SceneHistory(), 0, undefined, undefined, undefined, graphAnalysis);
  assert.equal(summary.run.instances[1].interiorBasis.producerId, "plan.macro");
  assert.deepEqual(workflowAvailableCommands(run, "user", discovery, graphAnalysis), workflowAvailableCommands(row.run, "user", discovery));
  assert.equal(reads(), 0);
});
