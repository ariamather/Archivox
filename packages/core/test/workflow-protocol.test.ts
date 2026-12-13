import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createWorkflowPlot, createWorkflowWaiver, inspectionRules, projectRunToProtocol, runInspectionVerdict,
  createTemplateGraph, readWorkflowGraph, workflowEffectiveWaivers, workflowPendingWaivableFindings, workflowWaivableFindings, workflowModuleRegistry,
  type WorkflowAssessment, type WorkflowCandidate, type WorkflowInspectionReport, type WorkflowIssue,
  type WorkflowDelivery, type WorkflowProjectionContext, type WorkflowRun } from "../src/index.ts";
import { workflowEvidenceId } from "../src/workflowEvidenceId.ts";
import { analyzeWorkflowGraphSnapshot } from "../src/workflowGraphAnalysis.ts";
import { workflowPlanningFacets, workflowReviewDelivery } from "../src/workflowRunArtifacts.ts";
import { plannedShellGraph, strictPhotoGraph } from "./fixtures/workflow-graphs.ts";

const recordedAt = "2026-01-02T03:04:05.000Z";
const position = { x: 1, y: 1, z: 2 };
const size = { width: 8, height: 4, length: 8 };
const issue: WorkflowIssue = { rule: "door_clearance", severity: "error", partId: "door",
  bounds: { min: position, max: position }, message: "Exhibit door has only one half", repairNode: "build.shell",
  positions: [position], repairPositions: [position], observed: 1, expected: 2 };

function review(graph = plannedShellGraph()) {
  const nodes = Object.fromEntries(graph.instances.map(({ id: nodeId }) => [nodeId, { nodeId, enabled: true, engine: "scoped_v2",
    status: "ready", attempt: 1, maxRetries: 1, breakpoint: false }])) as WorkflowRun["nodes"];
  nodes["build.shell"].status = "succeeded";
  nodes["review.shell"].status = "awaiting_review";
  const candidate: WorkflowCandidate = { candidateId: "c", nodeId: "build.shell", projectId: "p", baseMarker: "base", baseGeneration: 7,
    engine: "scoped_v2", changes: [], ownership: [], affectedPartIds: ["door"], summary: { added: 1, removed: 0, replaced: 0 }, catalogHash: "catalog" };
  const rules = Object.fromEntries(inspectionRules.map(key => [key, { status: "not_applicable", tested: 0, eligible: 0 }])) as WorkflowAssessment["rules"];
  rules.door_clearance = { status: "checked", tested: 1, eligible: 1 };
  const report: WorkflowInspectionReport = { candidateId: "c", nodeId: "review.shell", issues: [structuredClone(issue)], views: [],
    assessment: { source: "candidate", model: "grounded_static_v1", delivery: "structure", targets: [], rules, total: 0, reached: 0 },
    coverage: { complete: true, visited: 40 }, resourceFingerprint: "resources",
    counts: Object.fromEntries(inspectionRules.map(key => [key, Number(key === "door_clearance")])) as WorkflowInspectionReport["counts"] };
  const run: WorkflowRun = { schemaVersion: 2, graph, runId: "run", runVersion: 10, projectId: "p", baseMarker: "base",
    preset: "standard", originTemplate: "shell_then_interior", nodes, currentInstance: "review.shell",
    artifacts: { "build.shell": { nodeId: "build.shell", candidate }, "review.shell": { nodeId: "review.shell", report } } };
  if (nodes["plan.shell"]) {
    nodes["plan.shell"].status = "succeeded";
    run.artifacts["plan.shell"] = { nodeId: "plan.shell", macro: createWorkflowPlot(size) };
  }
  return { run, candidate, report };
}

function proposal(report: WorkflowInspectionReport, index = 0) {
  return { findingId: workflowWaivableFindings(report)[index].findingId, candidateId: report.candidateId, reason: "Deliberate exhibit." };
}

test("finding digests agree with SHA-256 over UTF-8 across padding boundaries", () => {
  for (const size of [0, 1, 53, 54, 55, 61, 62, 63, 119, 4096]) {
    const value = "屋" + "a".repeat(size);
    assert.equal(workflowEvidenceId(value), createHash("sha256").update(JSON.stringify(value)).digest("hex"));
  }
});

test("receipts bind the entire measured row and its candidate, independent of object property order", () => {
  const { run, report } = review();
  const draft = proposal(report), before = JSON.stringify(run);
  for (const caller of ["agent", "provider", "mcp"]) {
    assert.throws(() => createWorkflowWaiver(run, report, draft, caller, recordedAt));
  }
  for (const input of [{ ...draft, reason: " " }, { ...draft, candidateId: "other" }, { ...draft, findingId: "other" }]) {
    assert.throws(() => createWorkflowWaiver(run, report, input, "user", recordedAt));
  }
  assert.throws(() => createWorkflowWaiver(run, report, draft, "user", "yesterday"));
  const receipt = createWorkflowWaiver(run, structuredClone(report), draft, "user", recordedAt);
  assert.equal(JSON.stringify(run), before);
  run.waivers = [receipt];
  assert.deepEqual(runInspectionVerdict(run, report), { eligible: true, reasons: [], walkStatus: "unassessed" });
  for (const update of [{ observed: 0 }, { expected: 4 }, { positions: [] }, { repairPositions: [] },
    { repairNode: "plan.shell" }, { partId: "other" }, { message: "Different" }, { bounds: { min: position, max: { ...position, x: 2 } } }]) {
    const different = structuredClone(report);
    Object.assign(different.issues[0], update);
    assert.notEqual(proposal(different).findingId, draft.findingId);
    assert.equal(runInspectionVerdict(run, different).eligible, false);
    assert.throws(() => createWorkflowWaiver(run, different, proposal(different), "user", recordedAt));
  }
  report.issues[0] = Object.fromEntries(Object.entries(report.issues[0]).reverse()) as WorkflowIssue;
  assert.equal(proposal(report).findingId, draft.findingId);
  report.issues.push(structuredClone(report.issues[0]));
  assert.notEqual(proposal(report, 1).findingId, draft.findingId);
  run.waivers.push(receipt);
  assert.deepEqual(workflowEffectiveWaivers(run, report), [receipt]);
  assert.equal(runInspectionVerdict(run, report).eligible, false);
  report.issues.reverse();
  report.resourceFingerprint = "other resources";
  assert.deepEqual(workflowEffectiveWaivers(run, report), []);
});

test("each measured issue and blocked destination needs its own decision and the route remains blocked", () => {
  const { run, report } = review();
  const assessment = report.assessment!;
  const feet: [number, number, number] = [2, 1, 0], entry: [number, number, number] = [0, 1, 0];
  const target = { id: "study", name: "Study", feet };
  run.artifacts["plan.shell"] = { nodeId: "plan.shell", macro: { guides: [], front: "+z", storeys: [] },
    delivery: { kind: "walkable", entry, targets: [target] } };
  Object.assign(assessment, { delivery: "walkable", entry, total: 1, targets: [{ ...target, status: "blocked", blockingPartIds: ["door"] }] });
  assessment.rules.circulation_reachability = { status: "checked", eligible: 1, tested: 1 };
  const facts = JSON.stringify(report);
  const rows = workflowWaivableFindings(report);
  assert.deepEqual(rows.map(row => [row.issueIndex, row.targetId]), [[0, undefined], [undefined, "study"]]);
  run.waivers = [createWorkflowWaiver(run, report, proposal(report), "user", recordedAt)];
  assert.deepEqual(runInspectionVerdict(run, report).reasons, ["target_blocked"]);
  run.waivers.push(createWorkflowWaiver(run, report, proposal(report, 1), "user", recordedAt));
  assert.deepEqual(runInspectionVerdict(run, report), { eligible: true, reasons: [], walkStatus: "blocked" });
  assert.equal(JSON.stringify(report), facts);
  assessment.targets[0].blockingPartIds = ["floor"];
  assert.deepEqual(runInspectionVerdict(run, report).reasons, ["target_blocked"]);
});

test("unmeasured, broken, stale and non-human evidence cannot grant a waiver", () => {
  const { run, report, candidate } = review();
  const draft = proposal(report), receipt = createWorkflowWaiver(run, report, draft, "user", recordedAt);
  for (const patch of [{ reason: "" }, { actor: "provider" }, { candidateId: "old" }, { rule: "floating_clusters" }, { recordedAt: "" }]) {
    run.waivers = [Object.assign({}, receipt, patch)];
    assert.equal(runInspectionVerdict(run, report).eligible, false);
  }
  run.waivers = [receipt];
  for (const patch of [{ emptyBuild: true }, { evidenceError: "invalid" }, { coverage: { complete: false, visited: 0 } },
    { assessment: undefined }, { assessment: { ...report.assessment!, source: "scene" as const } }]) {
    const saved = { ...report, ...patch };
    run.artifacts["review.shell"] = { nodeId: "review.shell", report: saved };
    assert.deepEqual(workflowWaivableFindings(saved), []);
    assert.equal(runInspectionVerdict(run, saved).eligible, false);
    assert.throws(() => createWorkflowWaiver(run, saved, draft, "user", recordedAt));
  }
  run.artifacts["review.shell"] = { nodeId: "review.shell", report };
  const original = structuredClone(report);
  delete (report.issues[0] as Partial<WorkflowIssue>).bounds;
  assert.deepEqual(workflowWaivableFindings(report), []);
  assert.equal(runInspectionVerdict(run, report).eligible, false);
  report.issues = structuredClone(original.issues);
  report.assessment!.rules.stair_headroom = { status: "unknown", eligible: 1, tested: 0 };
  assert.ok(runInspectionVerdict(run, report).reasons.includes("required_unknown"));
  assert.deepEqual(workflowEffectiveWaivers(run, report), []);
  Object.assign(report, structuredClone(original));
  report.assessment!.rules.door_clearance = { status: "not_applicable", eligible: 0, tested: 0 };
  assert.deepEqual(workflowWaivableFindings(report), []);
  assert.equal(runInspectionVerdict(run, report).eligible, false);
  Object.assign(report, original);
  candidate.candidateId = "new candidate";
  assert.equal(runInspectionVerdict(run, report).eligible, false);
  candidate.candidateId = receipt.candidateId;
  run.nodes["build.shell"].status = "stale";
  assert.deepEqual(workflowEffectiveWaivers(run, report), []);
  run.nodes["build.shell"].status = "succeeded";
  run.currentInstance = "build.shell";
  assert.equal(runInspectionVerdict(run, report).eligible, false);
  assert.throws(() => createWorkflowWaiver(run, report, draft, "user", recordedAt));
  run.currentInstance = "review.shell";
  const graph = run.graph;
  run.graph = { ...graph, edges: graph.edges.filter(edge => edge.to !== "review.shell") };
  assert.equal(projectRunToProtocol(run).review, null);
  assert.equal(runInspectionVerdict(run, report).eligible, false);
  run.graph = graph;
  run.baseMarker = "new head";
  assert.equal(runInspectionVerdict(run, report).eligible, false);
});

test("protocol joins current scoped artifacts, and only an exact accepted receipt crosses the commit", () => {
  const { run, report, candidate } = review();
  const context: WorkflowProjectionContext = { revision: 7, baseGeneration: 7, catalogHash: "catalog" };
  const changed = projectRunToProtocol(run, { ...context, resourceFingerprint: "other" });
  assert.equal(changed.candidate?.candidateId, candidate.candidateId);
  assert.equal(changed.review, null);
  const pending = projectRunToProtocol(run, context);
  assert.equal(pending.candidate?.candidateId, candidate.candidateId);
  assert.deepEqual(JSON.parse(JSON.stringify(pending)), pending);
  assert.equal(pending.review?.accepted, false);
  assert.deepEqual(pending.review?.assessment, report.assessment);
  assert.equal(pending.brief.graphTemplate, "custom");
  assert.equal(pending.brief.originTemplate, "shell_then_interior");
  assert.deepEqual(pending.brief.delivery, { kind: "structure" });
  const plot = { ...run, graph: createTemplateGraph("whole_build") };
  assert.equal(projectRunToProtocol(plot).brief.graphTemplate, "whole_build");
  run.waivers = [createWorkflowWaiver(run, report, proposal(report), "user", recordedAt)];
  for (const mismatch of [{ baseGeneration: 6 }, { revision: 8 }, { catalogHash: "changed" }, { baseMarker: "elsewhere" }]) {
    const stale = projectRunToProtocol(run, { ...context, ...mismatch });
    assert.equal(stale.candidate, null);
    assert.equal(stale.review, null);
  }
  run.nodes["review.shell"].status = "succeeded";
  for (const id of ["plan.rooms", "build.interior", "review.interior"]) run.nodes[id].enabled = false;
  run.currentInstance = null;
  run.baseMarker = "approved";
  assert.equal(projectRunToProtocol(run).review, null);
  const receipt = { candidateId: "c", marker: "approved", generation: 8, verdict: "pass" as const };
  const committed = { ...context, revision: 8, baseGeneration: 8, accepted: { "review.shell": receipt } };
  const accepted = projectRunToProtocol(run, committed);
  assert.deepEqual(JSON.parse(JSON.stringify(accepted)), accepted);
  assert.equal(accepted.review?.accepted, true);
  const reloaded = { ...committed, resourceFingerprint: "replaced" };
  assert.equal(projectRunToProtocol(run, reloaded).candidate?.candidateId, candidate.candidateId);
  assert.equal(projectRunToProtocol(run, reloaded).review, null);
  assert.deepEqual(workflowEffectiveWaivers(run, report, reloaded), []);
  assert.equal(accepted.review?.verdict.eligible, true);
  for (const mismatch of [{ candidateId: "old" }, { marker: "other" }, { generation: 9 }]) {
    assert.equal(projectRunToProtocol(run, { ...committed, accepted: { "review.shell": { ...receipt, ...mismatch } } }).review, null);
  }
  run.nodes["build.interior"].enabled = run.nodes["review.interior"].enabled = true;
  run.nodes["build.interior"].status = "succeeded";
  run.nodes["review.interior"].status = "awaiting_review";
  run.currentInstance = "review.interior";
  run.artifacts["build.interior"] = { nodeId: "build.interior", candidate: { ...candidate, nodeId: "build.interior", candidateId: "c2", baseMarker: "approved", baseGeneration: 8 } };
  run.artifacts["review.interior"] = { nodeId: "review.interior", report: { ...report, nodeId: "review.interior", candidateId: "c2" } };
  const current = projectRunToProtocol(run, committed);
  assert.equal(current.candidate?.candidateId, "c2");
  assert.equal(current.review?.report.nodeId, "review.interior");
  assert.equal(current.review?.verdict.eligible, false);
  run.artifacts["review.interior"].scopeId = "other";
  const uninspected = projectRunToProtocol(run, committed);
  assert.equal(uninspected.candidate?.candidateId, "c2");
  assert.equal(uninspected.review, null);
  delete run.artifacts["review.interior"];
  assert.deepEqual(projectRunToProtocol(run, committed), uninspected);
});

test("projection summarizes ownership and visible entity digests without raw candidate or issue geometry", () => {
  const { run, candidate, report } = review();
  const raw = new Uint8Array([12, 34, 56]);
  candidate.changes.push({ ...position, state: "example:display", entity: raw });
  const span = { start: position, state: "example:display", length: 1, priority: 4, under: [], entityHash: "a".repeat(64) };
  candidate.ownership.push({ partId: "roof", guideId: "plot", spans: [span, { ...span, start: { ...position, x: 6 },
    entityHash: "b".repeat(64) }], engineVersion: "scoped_v2", seed: 1, inputHash: "input", historyMarker: "base" });
  candidate.baseTemplateEntities = { "1,1,2": { partId: "roof", entityHash: span.entityHash } };
  const output = projectRunToProtocol(run);
  assert.deepEqual(output.candidate?.ownershipSummary, { partCount: 1, spanCount: 2, cellCount: 2, entityCount: 2 });
  assert.match(output.candidate!.entityHash!, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(output.candidate!).sort(), ["candidateId", "nodeId", "projectId", "baseMarker", "baseGeneration",
    "catalogHash", "engine", "affectedPartIds", "summary", "ownershipSummary", "entityHash"].sort());
  assert.deepEqual(Object.keys(output.review!.report).sort(), ["candidateId", "nodeId", "coverage", "counts", "resourceFingerprint"].sort());
  candidate.ownership[0].spans.reverse();
  assert.equal(projectRunToProtocol(run).candidate!.entityHash, output.candidate!.entityHash);
  span.entityHash = "c".repeat(64);
  assert.notEqual(projectRunToProtocol(run).candidate!.entityHash, output.candidate!.entityHash);
  output.candidate!.affectedPartIds.length = 0;
  output.review!.assessment!.rules.door_clearance.status = "unknown";
  assert.deepEqual(candidate.affectedPartIds, ["door"]);
  assert.equal(report.assessment!.rules.door_clearance.status, "checked");
});

test("replication reserves G2 and allows a measured interior waiver with its committed receipt", () => {
  const strict = strictPhotoGraph();
  const strictIds: Record<string, string> = { "review.g2": "review.shell", "plan.macro": "plan.shell" };
  const idFor = (id: string) => strictIds[id] ?? id;
  const continuation = plannedShellGraph();
  const graph = readWorkflowGraph({ instances: [
    ...strict.instances.map(node => ({ ...node, id: idFor(node.id) })),
    ...continuation.instances.filter(node => ["plan.rooms", "build.interior", "review.interior"].includes(node.id)),
  ], edges: [
    ...strict.edges.map(edge => ({ ...edge, from: idFor(edge.from), to: idFor(edge.to) })),
    ...continuation.edges.filter(edge => ["plan.rooms", "build.interior", "review.interior"].includes(edge.to)),
  ] });
  const { run, candidate, report } = review(graph);
  run.preset = "replication";
  run.nodes["palette.roles"].status = "succeeded";
  run.artifacts["palette.roles"] = { nodeId: "palette.roles",
    palette: { catalogHash: "catalog", roles: [{ roleId: "@wall", state: "minecraft:stone", writable: true, forms: {} }] } };
  assert.ok(projectRunToProtocol(run).review);
  assert.deepEqual(workflowPendingWaivableFindings(run, report), []);
  assert.throws(() => createWorkflowWaiver(run, report, proposal(report), "user", recordedAt));
  const disconnected = { ...run, graph: { ...graph, edges: graph.edges.filter(edge => edge.type !== "REFERENCE_PACK") } };
  assert.ok(projectRunToProtocol(disconnected).review);
  assert.deepEqual(workflowPendingWaivableFindings(disconnected, report), []);
  assert.throws(() => createWorkflowWaiver(disconnected, report, proposal(report), "user", recordedAt));
  run.nodes["review.shell"].status = "succeeded";
  run.nodes["build.interior"].status = "succeeded";
  run.nodes["review.interior"].status = "awaiting_review";
  run.currentInstance = "review.interior";
  run.artifacts["build.interior"] = { nodeId: "build.interior", candidate: { ...candidate, nodeId: "build.interior", candidateId: "interior" } };
  const inside: WorkflowInspectionReport = { ...report, nodeId: "review.interior", candidateId: "interior" };
  run.artifacts["review.interior"] = { nodeId: "review.interior", report: inside };
  const fingerprint = inside.resourceFingerprint;
  delete inside.resourceFingerprint;
  assert.deepEqual(workflowPendingWaivableFindings(run, inside), []);
  assert.throws(() => createWorkflowWaiver(run, inside, proposal(inside), "user", recordedAt));
  inside.resourceFingerprint = fingerprint;
  assert.deepEqual(workflowPendingWaivableFindings(run, inside), workflowWaivableFindings(inside));
  assert.deepEqual(workflowPendingWaivableFindings(run, inside, { baseMarker: "elsewhere" }), []);
  assert.deepEqual(workflowPendingWaivableFindings(run, inside, { resourceFingerprint: "changed" }), []);
  const receipt = createWorkflowWaiver(run, inside, proposal(inside), "user", recordedAt);
  run.waivers = [receipt];
  assert.deepEqual(workflowPendingWaivableFindings(run, inside), []);
  assert.throws(() => createWorkflowWaiver(run, inside, proposal(inside), "user", recordedAt));
  assert.equal(runInspectionVerdict(run, inside).eligible, true);
  run.nodes["review.interior"].status = "succeeded";
  run.currentInstance = null;
  run.baseMarker = "interior-commit";
  const context: WorkflowProjectionContext = { revision: 8, baseGeneration: 8, baseMarker: run.baseMarker,
    resourceFingerprint: inside.resourceFingerprint,
    accepted: { "review.interior": { candidateId: "interior", verdict: "pass", generation: 8, marker: run.baseMarker } } };
  assert.deepEqual(workflowPendingWaivableFindings(run, inside, context), []);
  assert.deepEqual(workflowEffectiveWaivers(run, inside, context), [receipt]);
  const projected = projectRunToProtocol(run, context);
  assert.equal(projected.review?.accepted, true);
  assert.equal(projected.review?.waivers[0].reason, receipt.reason);
});

test("projection follows the semantic cursor and excludes unconnected planning artifacts", () => {
  const { run: base, candidate, report } = review();
  const shell = "frame", roof = "cladding", first = "inspect.shell", last = "inspect.roof";
  const nodes = Object.fromEntries([shell, roof, first, last, "plot", "brief", "photo"].map(id => [id,
    { ...base.nodes["build.shell"], nodeId: id, status: id === last ? "awaiting_review" as const : "succeeded" as const }]));
  const artifacts = {
    photo: { nodeId: "photo", scopeId: "root", approved: true, reference: { mode: "style" as const, references: [], checklist: [], overrides: [] } },
    brief: { nodeId: "brief", plan: { brief: "Hall", style: "Romanesque", components: [], roles: [] } },
    plot: { nodeId: "plot", macro: createWorkflowPlot(size) },
    [shell]: { nodeId: shell, candidate: { ...candidate, nodeId: shell, candidateId: "first" } },
    [roof]: { nodeId: roof, candidate: { ...candidate, nodeId: roof, candidateId: "second" } },
    [last]: { nodeId: last, report: { ...report, nodeId: last, candidateId: "second" } },
  };
  const graph = { instances: [
    { id: last, typeId: "review", config: { lock: "none", shellDiff: "off", inspection: {} } },
    { id: roof, typeId: "build", config: { phase: "exterior", materials: "catalog" } },
    { id: first, typeId: "review", config: { lock: "shell", shellDiff: "off", inspection: {} } },
    { id: shell, typeId: "build", config: { phase: "whole", materials: "catalog" } },
    { id: "plot", typeId: "layout", config: { scope: "exterior", guides: "plot" } },
    { id: "brief", typeId: "brief", config: {} },
    { id: "photo", typeId: "reference", config: { mode: "style" } },
  ], edges: [
    { from: "plot", to: shell, type: "MACRO_GUIDES" }, { from: shell, to: first, type: "CANDIDATE_SCENE" },
    { from: first, to: roof, type: "SHELL_LOCK" }, { from: "plot", to: roof, type: "MACRO_GUIDES" },
    { from: roof, to: last, type: "CANDIDATE_SCENE" },
  ] } satisfies import("../src/workflowGraph.ts").WorkflowGraph;
  const run = { ...base, graph, nodes, artifacts, currentInstance: last };
  const projected = projectRunToProtocol(run);
  assert.equal(projected.projectionNodeId, last);
  assert.equal(projected.brief.plan, null);
  assert.equal(projected.brief.reference, undefined);
  assert.equal(projected.candidate?.nodeId, roof);
  assert.equal(projected.review?.report.nodeId, last);
  assert.equal(projectRunToProtocol(run, { baseGeneration: 8 }).candidate, null);
  artifacts[last].report.candidateId = "first";
  assert.equal(projectRunToProtocol(run).review, null);
});

const walkable = { kind: "walkable", entry: [0, 1, 0], targets: [
  { id: "hall", name: "Hall", feet: [2, 1, 0] },
] } satisfies WorkflowDelivery;

function declareDelivery(run: WorkflowRun, delivery: WorkflowDelivery) {
  run.graph = readWorkflowGraph({ ...run.graph, instances: run.graph.instances.map(instance =>
    instance.id === "review.shell" ? { ...instance, config: { ...instance.config, delivery } } : instance) });
}

test("a walkable review without a layout keeps the same delivery in projection and assessment", () => {
  const { run, report } = review(createTemplateGraph("shell_then_interior"));
  assert.deepEqual(workflowReviewDelivery(run, "review.shell", size), { kind: "structure" });
  declareDelivery(run, walkable);
  const analysis = analyzeWorkflowGraphSnapshot(run.graph);
  const context = { size };
  report.issues = [];
  const assessment = report.assessment!;
  assessment.rules.enclosure_seal = { status: "missing_input", eligible: 0, tested: 0 };
  assessment.rules.circulation_reachability = { status: "checked", eligible: 1, tested: 1 };
  Object.assign(assessment, { delivery: "walkable", entry: walkable.entry, total: 1, reached: 1,
    targets: [{ ...walkable.targets[0], status: "reached" }] });
  assert.deepEqual(workflowReviewDelivery(run, "review.shell", size, analysis), walkable);
  const projected = projectRunToProtocol(run, context, {}, analysis);
  assert.equal(projected.brief.macro, undefined);
  assert.deepEqual(projected.brief.delivery, walkable);
  assert.deepEqual(projected.review?.verdict, { eligible: true, reasons: [], walkStatus: "passed" });
  assert.deepEqual(projectRunToProtocol(run, context, { projectionNodeId: "build.shell" }, analysis).brief.delivery, walkable);
  assessment.targets[0].status = "blocked";
  assessment.reached = 0;
  assert.deepEqual(runInspectionVerdict(run, report, context, analysis), { eligible: false, reasons: ["target_blocked"], walkStatus: "blocked" });
  report.coverage.complete = false;
  report.issues = [{ ...issue, rule: "floating_clusters" }];
  assert.deepEqual(runInspectionVerdict(run, report, context, analysis).reasons, ["incomplete", "error_issue", "target_blocked"]);
  const smaller = { ...size, width: 2 };
  assert.throws(() => workflowReviewDelivery(run, "review.shell", smaller, analysis), /delivery\.targets.*feet/);
  assert.deepEqual(runInspectionVerdict(run, report, { size: smaller }, analysis).reasons, ["delivery_mismatch"]);
});

test("approved connected macro delivery takes precedence and conflicting or unavailable input blocks review", () => {
  const { run, report } = review();
  const gate = "review.shell";
  const layout = { nodeId: "plan.shell", macro: createWorkflowPlot(size) };
  declareDelivery(run, walkable);
  assert.deepEqual(workflowReviewDelivery(run, gate, size), walkable);
  run.artifacts[layout.nodeId] = { ...layout, delivery: structuredClone(walkable) };
  assert.deepEqual(workflowReviewDelivery(run, gate, size), walkable);
  const twoTargets = { ...walkable, targets: [...walkable.targets, { id: "alcove", name: "Alcove", feet: [3, 1, 1] }] } satisfies WorkflowDelivery;
  declareDelivery(run, { ...twoTargets, targets: [...twoTargets.targets].reverse() });
  run.artifacts[layout.nodeId] = { ...layout, delivery: twoTargets };
  assert.deepEqual(workflowReviewDelivery(run, gate, size), twoTargets);
  const checkMismatch = (message: RegExp) => {
    assert.throws(() => workflowReviewDelivery(run, gate, size), message);
    assert.deepEqual(runInspectionVerdict(run, report, { size }).reasons, ["delivery_mismatch"]);
    assert.equal(projectRunToProtocol(run, { size }).brief.delivery, undefined);
  };
  run.artifacts[layout.nodeId] = { ...layout, delivery: { kind: "structure" } };
  checkMismatch(/conflicts with the approved macro delivery/);
  run.artifacts[layout.nodeId] = { ...layout, delivery: walkable };
  run.nodes[layout.nodeId].enabled = false;
  checkMismatch(/requires approved macro guides from plan\.shell/);
  run.nodes[layout.nodeId].enabled = true;
  run.nodes[layout.nodeId].status = "stale";
  checkMismatch(/requires approved macro guides/);
  run.nodes[layout.nodeId].status = "succeeded";
  run.artifacts[layout.nodeId].scopeId = "other";
  checkMismatch(/requires approved macro guides/);
  delete run.artifacts[layout.nodeId];
  checkMismatch(/requires approved macro guides/);
  run.graph = createTemplateGraph("shell_then_interior");
  run.artifacts[layout.nodeId] = { ...layout, delivery: walkable };
  assert.deepEqual(workflowReviewDelivery(run, gate, size), { kind: "structure" });
});

test("succeeded style photos follow the candidate into the review and project guidance in both contracts", () => {
  const { run } = review(createTemplateGraph("photo_replica"));
  const reference = { refId: "north", source: "asset:north", facing: "-z" as const, sha256: "a".repeat(64), width: 128, height: 64,
    crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.5 } };
  const referenceNode = "ref.photo";
  const artifact = workflowModuleRegistry.reference.validateArtifact({ nodeId: referenceNode, scopeId: "root", approved: false,
    reference: { mode: "style", references: [reference], checklist: [{ checkId: "texture", label: "Use alternating stone bands",
      priority: "P1", layer: "build", refId: "north", refBox: reference.crop, expected: { kind: "count", value: 2 }, guideIds: [] }] },
  }, { mode: "style" });
  assert.ok(artifact.reference.mode === "style");
  run.nodes[referenceNode].status = "succeeded";
  run.artifacts[referenceNode] = artifact;
  const analysis = analyzeWorkflowGraphSnapshot(run.graph);
  assert.deepEqual(analysis.compiled.downstream[referenceNode], ["build.shell", "review.shell"]);
  assert.equal(analysis.compiled.inputs["review.shell"]?.REFERENCE_PACK, undefined);
  assert.deepEqual(projectRunToProtocol(run).brief.reference, artifact.reference);
  assert.deepEqual(projectRunToProtocol(run, {}, {}, analysis).brief.reference, artifact.reference);
  const expected = { references: [{ refId: "north", facing: "-z", crop: reference.crop }], cues: ["Use alternating stone bands"] };
  for (const instance of analysis.graph.instances) {
    if (instance.typeId !== "build" && instance.typeId !== "review") continue;
    const { reference: pack } = workflowPlanningFacets(run, instance, false, analysis);
    assert.ok(pack?.mode === "style");
    const ctx = { instanceId: instance.id, styleReference: pack };
    const contract = instance.typeId === "build"
      ? workflowModuleRegistry.build.contract({ ...ctx, config: instance.config })
      : workflowModuleRegistry.review.contract({ ...ctx, config: instance.config });
    assert.deepEqual(contract.styleReference, expected);
    assert.notEqual(contract.styleReference!.references[0].crop, reference.crop);
    assert.doesNotMatch(JSON.stringify(contract), /operation=G[012]/);
  }
  run.nodes[referenceNode].status = "stale";
  assert.equal(projectRunToProtocol(run).brief.reference, undefined);
  run.nodes[referenceNode].status = "succeeded";
  run.nodes[referenceNode].enabled = false;
  assert.equal(projectRunToProtocol(run).brief.reference, undefined);
  run.nodes[referenceNode].enabled = true;
  artifact.scopeId = "other";
  assert.equal(projectRunToProtocol(run).brief.reference, undefined);
  artifact.scopeId = "root";
  run.graph = readWorkflowGraph({ ...run.graph, edges: run.graph.edges.filter(edge => edge.type !== "STYLE_REFERENCE") });
  assert.equal(projectRunToProtocol(run).brief.reference, undefined);

  run.graph = strictPhotoGraph();
  run.currentInstance = "review.g2";
  const strictPack = { ...artifact.reference, mode: "strict" as const,
    datum: { front: "-z" as const, origin: { x: 0, y: 0, z: 0 }, blocksPerMeter: 1 },
    checklist: [{ ...artifact.reference.checklist[0], priority: "P0" as const }] };
  const strictArtifact = workflowModuleRegistry.reference.validateArtifact({ ...artifact, reference: strictPack }, { mode: "strict" });
  run.artifacts[referenceNode] = strictArtifact;
  assert.equal(projectRunToProtocol(run).brief.reference, undefined);
  strictArtifact.approved = true;
  assert.deepEqual(projectRunToProtocol(run).brief.reference, strictArtifact.reference);
});
