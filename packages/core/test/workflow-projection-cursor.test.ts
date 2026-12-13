import assert from "node:assert/strict";
import test from "node:test";
import { inspectionRules, type WorkflowAssessment, type WorkflowDelivery } from "../src/workflowAssessment.ts";
import { compileWorkflowGraph, readWorkflowGraph, type WorkflowGraph } from "../src/workflowGraph.ts";
import { projectRunToProtocol } from "../src/workflowProtocolProjection.ts";
import type { WorkflowProjectionContext } from "../src/workflowRunArtifacts.ts";
import { strictPhotoGraph } from "./fixtures/workflow-graphs.ts";
import type { WorkflowArtifact, WorkflowCandidate, WorkflowInspectionReport, WorkflowRun } from "../src/workflow.ts";

const graph = readWorkflowGraph({
  instances: [
    { id: "brief.shell", typeId: "brief", config: {} },
    { id: "palette.shell", typeId: "palette", config: {} },
    { id: "brief.rooms", typeId: "brief", config: {} },
    { id: "palette.rooms", typeId: "palette", config: {} },
    { id: "layout.shell", typeId: "layout", config: { scope: "exterior", guides: "authored" } },
    { id: "build.shell", typeId: "build", config: { phase: "exterior", materials: "roles" } },
    { id: "review.shell", typeId: "review", config: { lock: "shell", shellDiff: "off", inspection: {} } },
    { id: "layout.rooms", typeId: "layout", config: { scope: "interior", guides: "authored", basis: "shell" } },
    { id: "build.rooms", typeId: "build", config: { phase: "interior", materials: "roles" } },
    { id: "review.rooms", typeId: "review", config: { lock: "none", shellDiff: "off", inspection: {} } },
  ],
  edges: [
    { from: "brief.shell", to: "palette.shell", type: "SEMANTIC_PLAN" },
    { from: "brief.rooms", to: "palette.rooms", type: "SEMANTIC_PLAN" },
    { from: "palette.shell", to: "layout.shell", type: "ROLE_PALETTE" },
    { from: "palette.shell", to: "layout.rooms", type: "ROLE_PALETTE" },
    { from: "palette.shell", to: "build.shell", type: "ROLE_PALETTE" },
    { from: "palette.rooms", to: "build.rooms", type: "ROLE_PALETTE" },
    { from: "layout.shell", to: "build.shell", type: "MACRO_GUIDES" },
    { from: "build.shell", to: "review.shell", type: "CANDIDATE_SCENE" },
    { from: "review.shell", to: "layout.rooms", type: "SHELL_LOCK" },
    { from: "review.shell", to: "build.rooms", type: "SHELL_LOCK" },
    { from: "layout.rooms", to: "build.rooms", type: "INTERIOR_GUIDES" },
    { from: "build.rooms", to: "review.rooms", type: "CANDIDATE_SCENE" },
  ],
} satisfies WorkflowGraph);

function fixture() {
  const artifacts: WorkflowRun["artifacts"] = {};
  const nodes: WorkflowRun["nodes"] = Object.fromEntries(graph.instances.map(({ id }) => [id, {
    nodeId: id, enabled: true, status: "succeeded", engine: "scoped_v2", attempt: 1, breakpoint: false, maxRetries: 2,
  }]));
  const put = (artifact: WorkflowArtifact) => { artifacts[artifact.nodeId] = artifact; };
  const delivery: Extract<WorkflowDelivery, { kind: "walkable" }> = {
    kind: "walkable", entry: [1, 0, 1], targets: [{ id: "door", name: "Door", feet: [2, 0, 1] }],
  };
  const rules = Object.fromEntries(inspectionRules.map(rule => [rule, { status: "not_applicable", eligible: 0, tested: 0 }])) as WorkflowAssessment["rules"];
  rules.circulation_reachability = { status: "checked", eligible: 1, tested: 1 };
  for (const branch of ["shell", "rooms"]) {
    const roleId = `@${branch}`;
    put({ nodeId: `brief.${branch}`, plan: { brief: branch, style: "plain", components: [], roles: [roleId] } });
    put({ nodeId: `palette.${branch}`, palette: { catalogHash: "catalog", roles: [{ roleId, state: "minecraft:stone", writable: true, forms: {} }] } });
    const candidate: WorkflowCandidate = { nodeId: `build.${branch}`, candidateId: branch, projectId: "project", baseMarker: "head",
      baseGeneration: 7, engine: "scoped_v2", changes: [], ownership: [], affectedPartIds: [], summary: { added: 1, removed: 0, replaced: 0 } };
    const report: WorkflowInspectionReport = { nodeId: `review.${branch}`, candidateId: branch, coverage: { complete: true, visited: 1 },
      issues: [], views: [], counts: Object.fromEntries(inspectionRules.map(rule => [rule, 0])) as WorkflowInspectionReport["counts"],
      assessment: { source: "candidate", model: "grounded_static_v1", delivery: "walkable", entry: delivery.entry,
        targets: delivery.targets.map(target => ({ ...target, status: "reached" })), reached: 1, total: 1, rules } };
    put({ nodeId: candidate.nodeId, candidate });
    put({ nodeId: report.nodeId, report });
  }
  put({ nodeId: "layout.shell", macro: { guides: [], front: "+z", storeys: [] }, delivery });
  put({ nodeId: "layout.rooms", interior: { guides: [], entry: { x: 0, y: 0, z: 0 }, portals: [], clearances: [], mechanicalAxes: [], permits: [] } });
  nodes["review.rooms"].status = "awaiting_review";
  const run: WorkflowRun = { schemaVersion: 2, graph, nodes, artifacts, runId: "run", runVersion: 7, projectId: "project", baseMarker: "head",
    currentInstance: "review.rooms", preset: "standard" };
  return { run, delivery };
}

test("projection uses the returned cursor and the consumed brief, palette, layout and delivery", () => {
  const { run, delivery } = fixture();
  const before = structuredClone(run);
  const order = compileWorkflowGraph(graph).order;
  const projection = projectRunToProtocol(run, { revision: 7 });
  assert.equal(projection.projectionNodeId, "review.rooms");
  assert.equal(projection.planSourceId, "brief.rooms");
  assert.deepEqual(projection.brief.plan?.roles, ["@rooms"]);
  assert.equal(projection.brief.palette?.roles[0].roleId, "@rooms");
  assert.equal(projection.candidate?.nodeId, "build.rooms");
  assert.equal(projection.review?.report.nodeId, "review.rooms");
  assert.deepEqual(projection.brief.delivery, delivery);
  assert.equal(projection.review?.verdict.eligible, true);

  const reordered = { ...graph, instances: [...graph.instances.slice(2, 4), ...graph.instances.slice(0, 2), ...graph.instances.slice(4)] };
  assert.deepEqual(projectRunToProtocol({ ...run, graph: reordered }, { revision: 7 }), projection);
  const next = projectRunToProtocol(run, { revision: 7 }, { currentInstance: "palette.shell" });
  assert.equal(next.projectionNodeId, "palette.shell");
  assert.equal(next.planSourceId, "brief.shell");
  assert.equal(next.candidate, null);
  assert.deepEqual(compileWorkflowGraph(graph).order, order);
  assert.deepEqual(run, before);

  delivery.targets[0] = { id: "lobby", name: "Lobby", feet: [3, 0, 1] };
  const changed = projectRunToProtocol(run, { revision: 7 });
  assert.deepEqual(changed.brief.delivery, delivery);
  assert.deepEqual(changed.review?.verdict.reasons, ["delivery_mismatch"]);
});

test("completed selection requires a unique head receipt and a viable planning source", () => {
  const { run } = fixture();
  run.nodes["review.rooms"].status = "succeeded";
  run.currentInstance = null;
  const receipt = { candidateId: "rooms", marker: run.baseMarker, generation: 8, verdict: "pass" as const };
  const context: WorkflowProjectionContext = { revision: 8, baseGeneration: 8, accepted: { "review.rooms": receipt } };
  assert.equal(projectRunToProtocol(run, context).projectionNodeId, "review.rooms");
  assert.equal(projectRunToProtocol(run, context).review?.accepted, true);
  for (const patch of [{ generation: 9 }, { marker: "other" }, { candidateId: "shell" }, { scopeId: "other" }]) {
    const miss = projectRunToProtocol(run, { ...context, accepted: { "review.rooms": { ...receipt, ...patch } } });
    assert.equal(miss.projectionNodeId, null);
    assert.equal(miss.planSourceId, null);
    assert.ok(miss.selectableNodeIds?.includes("review.rooms"));
  }
  const both = projectRunToProtocol(run, { ...context, accepted: { ...context.accepted, "review.shell": { ...receipt, candidateId: "shell" } } });
  assert.equal(both.projectionNodeId, "review.rooms");
  run.nodes["brief.shell"].enabled = false;
  assert.equal(projectRunToProtocol(run).planSourceId, "brief.rooms");
  run.nodes["brief.rooms"].status = "ready";
  assert.equal(projectRunToProtocol(run).brief.plan, null);
  const empty = projectRunToProtocol({ ...run, graph: { instances: [], edges: [] }, nodes: {}, artifacts: {} });
  assert.deepEqual(empty.selectableNodeIds, []);
  assert.equal(empty.brief.graphTemplate, "custom");
});

test("a matching review with a planning descendant is not the completed terminal", () => {
  const { run } = fixture();
  const suffix = new Set(["build.rooms", "review.rooms"]);
  run.graph = readWorkflowGraph({
    instances: graph.instances.filter(node => !suffix.has(node.id)),
    edges: [...graph.edges.filter(edge => !suffix.has(edge.from) && !suffix.has(edge.to)),
      { from: "review.shell", to: "build.shell", type: "INSPECTION_REPORT" }],
  });
  run.currentInstance = null;
  const receipt = { candidateId: "shell", marker: run.baseMarker, generation: 8, verdict: "pass" as const };
  const context: WorkflowProjectionContext = { revision: 8, baseGeneration: 8, accepted: { "review.shell": receipt } };
  const unselected = projectRunToProtocol(run, context);
  assert.equal(unselected.projectionNodeId, null);
  assert.equal(unselected.candidate, null);
  assert.ok(unselected.selectableNodeIds?.includes("layout.rooms"));
  run.nodes["layout.rooms"].enabled = false;
  assert.equal(projectRunToProtocol(run, context).projectionNodeId, "review.shell");
});

test("retry, scope and archived views keep current and retained evidence distinct", () => {
  const { run } = fixture();
  const context = { revision: 7, baseGeneration: 7, baseMarker: run.baseMarker };
  run.nodes["build.rooms"].status = "stale";
  run.nodes["review.rooms"].status = "stale";
  assert.equal(projectRunToProtocol(run, context).candidate, null);
  const historical = projectRunToProtocol(run, context, { projectionNodeId: "review.rooms" });
  assert.equal(historical.projectionStatus, "historical");
  assert.equal(historical.candidate?.candidateId, "rooms");
  assert.equal(historical.review?.accepted, false);
  run.nodes["build.rooms"].status = "succeeded";
  run.nodes["review.rooms"].status = "awaiting_review";
  const artifact = run.artifacts["build.rooms"]!;
  if (!("candidate" in artifact)) throw Error("Expected construction fixture");
  artifact.candidate.candidateId = "retry";
  assert.equal(projectRunToProtocol(run, context).candidate?.candidateId, "retry");
  assert.equal(projectRunToProtocol(run, context).review, null);
  run.artifacts["brief.rooms"]!.scopeId = "other";
  assert.equal(projectRunToProtocol(run, context).planSourceId, null);
  assert.ok(projectRunToProtocol(run, context).selectableNodeIds?.includes("brief.shell"));
  assert.equal(projectRunToProtocol(run, { ...context, baseMarker: "new" }).brief.plan, null);
  assert.ok(projectRunToProtocol(run, { ...context, baseMarker: "new" }).selectableNodeIds?.includes("review.rooms"));
  delete run.artifacts["brief.rooms"]!.scopeId;
  run.nodes["brief.rooms"].status = "awaiting_review";
  const unapproved = projectRunToProtocol(run, context, { currentInstance: "brief.rooms" });
  assert.equal(unapproved.planSourceId, null);
  assert.ok(unapproved.selectableNodeIds?.includes("palette.shell"));
  assert.equal(projectRunToProtocol(run, context, { archived: true }).projectionStatus, "historical");
});

test("origin survives config, edge and instance edits, while current template compares structure", () => {
  const { run } = fixture();
  const template = strictPhotoGraph();
  const named = { ...run, graph: template, originTemplate: "photo_replica" as const, currentInstance: null };
  const reordered = { ...template, instances: [...template.instances].reverse(), edges: [...template.edges].reverse() };
  assert.equal(projectRunToProtocol({ ...named, graph: reordered }).brief.graphTemplate, "photo_replica");
  const changed = [
    { ...template, edges: template.edges.filter(edge => edge.to !== "plan.macro" || edge.type !== "ROLE_PALETTE") },
    { ...template, instances: template.instances.map(node => node.typeId === "build" ? { ...node, config: { ...node.config, partPrefix: "wing." } } : node) },
    { ...template, instances: [...template.instances, { id: "brief.extra", typeId: "brief" as const, config: {} }] },
  ];
  for (const graph of changed) {
    const { brief } = projectRunToProtocol({ ...named, graph });
    assert.equal(brief.originTemplate, "photo_replica");
    assert.equal(brief.graphTemplate, "custom");
  }
  assert.equal(projectRunToProtocol(run).brief.originTemplate, undefined);
  assert.equal(projectRunToProtocol(run).brief.graphTemplate, "custom");
});
