import { strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { readWorkflowStage } from "../../apps/cli/workflow-stages.mjs";
import { inspectBuild } from "../../apps/cli/pipeline.mjs";
import { inspectWorkflowCandidate } from "../../packages/workflow-kernel/src/workflowInspection.ts";
import { authoredShellGraph, createTemplateGraph } from "./workflow-semantic-fixtures.mjs";
import { workflowModuleRegistry } from "../../packages/core/src/workflowModules/registry.ts";
import { newWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { evaluateInspection, inspectionRules, resolveInspectionSettings, runInspectionVerdict, shellLockPartIds,
  validateWorkflowAssessment, validateWorkflowDelivery } from "../../packages/core/src/index.ts";

const size = { width: 4, height: 4, length: 4 };
const block = { x: 0, y: 0, z: 0, state: "minecraft:stone" };
const macro = { guides: [{ guideId: "front", kind: "shell", name: "Front", symmetryIntent: true,
  boxes: [{ min: { x: 0, y: 0, z: 2 }, max: { x: 2, y: 2, z: 2 } }] }], front: "+z", storeys: [] };
function approveMacro(run, nodeId = "plan.shell", declaration) {
  run.nodes[nodeId].status = "succeeded";
  run.artifacts[nodeId] = { nodeId, macro, ...(declaration && { delivery: declaration }) };
}

const routing = { nodeId: "review.shell", phase: "exterior", repair: { build: "build.shell" } };
const candidate = { nodeId: "build.shell", candidateId: "candidate", ownership: [] };
for (const [name, blocks, rules, reasons] of [
  ["all air", [{ ...block, state: "minecraft:cave_air" }], {}, ["empty_build"]],
  ["hard floating finding", [{ ...block, y: 2 }], { floating_clusters: "error" }, ["error_issue"]],
  ["required unknown", [block], { facade_symmetry: "error" }, ["required_unknown"]],
  ["advisory unknown", [block], { facade_symmetry: "warning" }, []],
]) test("CLI and Studio verdicts agree on " + name, () => {
  const inspection = { rules };
  const cli = inspectBuild({ size, template: "shell_then_interior" }, blocks, { macro }, candidate, { inspection, stage: readWorkflowStage(candidate.nodeId, "shell_then_interior") });
  const report = inspectWorkflowCandidate({ ...routing, size, blocks, candidate, macro, inspection });
  const graph = structuredClone(authoredShellGraph());
  graph.instances.find(({ id }) => id === "review.shell").config.inspection = inspection;
  const run = newWorkflowRun("house", "base", "standard", 1, { graph }).run;
  approveMacro(run);
  assert.equal(report.coverage.complete, true);
  if (rules.facade_symmetry) assert.ok(report.issues.some(issue => issue.severity === "unknown"));
  assert.deepEqual(cli.verdict, { eligible: reasons.length === 0, reasons, walkStatus: "unassessed" });
  assert.deepEqual(runInspectionVerdict(run, report), cli.verdict);
});

test("incomplete evidence and inspection exceptions block both hosts", () => {
  const run = newWorkflowRun("house", "base", "standard", 1, { graph: authoredShellGraph() }).run;
  const cli = inspectBuild({ size, template: "shell_then_interior" }, [block], {}, candidate, { previews: {}, stage: readWorkflowStage(candidate.nodeId, "shell_then_interior") });
  approveMacro(run);
  assert.deepEqual(cli.verdict.reasons, ["incomplete", "evidence_error"]);
  assert.deepEqual(runInspectionVerdict(run, cli), cli.verdict);
  const truncated = inspectWorkflowCandidate({ ...routing, size, blocks: [block], candidate, maxVisits: 0 });
  assert.equal(truncated.coverage.complete, false);
  assert.deepEqual(evaluateInspection(truncated, run.nodes["review.shell"].inspection), runInspectionVerdict(run, truncated));
  assert.ok(runInspectionVerdict(run, truncated).reasons.includes("incomplete"));
});

test("new ordinary runs snapshot policy while the replication structural gate stays stable", () => {
  const rules = (template, id) => newWorkflowRun("house", "base", "standard", 1,
    { graph: template === "photo_replica" ? strictPhotoGraph() : createTemplateGraph(template) }).run.nodes[id].inspection.rules;
  assert.equal(rules("shell_then_interior", "review.interior").circulation_reachability, "warning");
  assert.equal(rules("whole_build", "review.finish").circulation_reachability, "warning");
  assert.equal(rules("shell_then_interior", "review.interior").floating_clusters, "error");
  assert.deepEqual(rules("photo_replica", "review.g2"), resolveInspectionSettings().rules);
  assert.equal(resolveInspectionSettings().rules.floating_clusters, "error");
  const facts = { coverage: { complete: true }, issues: [{ rule: "door_clearance", severity: "unknown" }] };
  assert.equal(evaluateInspection(facts, "replicationStructuralGate").eligible, true);
  assert.equal(evaluateInspection(facts).eligible, false);
  assert.equal(evaluateInspection({ ...facts, coverage: { complete: false } }, "replicationStructuralGate").eligible, false);
});

test("shell locks intersect prior/affected owners and exterior guides including buried geometry", () => {
  const part = (partId, guideId, spans) => ({ partId, guideId, spans });
  const span = (state, under = []) => ({ state, under });
  const owners = [part("upper", "roof", [span("minecraft:bricks", [{ partId: "lower", state: "minecraft:stone" }])]),
    part("lower", "roof", []), part("air", "roof", [span("minecraft:air")]), part("old", "roof", [span("minecraft:stone")]),
    part("room", "interior", [span("minecraft:stone")])];
  assert.deepEqual(shellLockPartIds(owners, ["roof"], ["upper", "lower", "room", "air"]), ["lower", "upper"]);
  assert.deepEqual(shellLockPartIds(owners, ["roof"]), ["lower", "old", "upper"]);
});

const delivery = { kind: "walkable", entry: [0, 1, 0], targets: [
  { id: "study", name: "Study", feet: [2, 1, 0] }, { id: "attic", name: "Attic", feet: [2, 3, 0] },
] };
function measuredReport() {
  const rules = Object.fromEntries(inspectionRules.map(rule => [rule, { status: "not_applicable", tested: 0, eligible: 0 }]));
  rules.circulation_reachability = { status: "checked", tested: 2, eligible: 2 };
  return { counts: {}, views: [], candidateId: "house-1", nodeId: "review.shell", issues: [], coverage: { visited: 15, complete: true },
    assessment: { model: "grounded_static_v1", source: "candidate", delivery: "walkable", entry: [...delivery.entry], rules, total: 2, reached: 2,
      targets: delivery.targets.map(target => ({ ...structuredClone(target), status: "reached" })) } };
}

test("plan.shell accepts an independent, bounded declaration and rejects ambiguous or misplaced destinations", () => {
  const clean = validateWorkflowDelivery(delivery, size);
  assert.deepEqual(clean, delivery);
  assert.notEqual(clean.targets[0].feet, delivery.targets[0].feet);
  const n3 = { nodeId: "plan.shell", macro };
  workflowModuleRegistry.layout.validateArtifact({ ...n3, delivery }, { scope: "exterior", guides: "authored" }, { size });
  workflowModuleRegistry.layout.validateArtifact(n3, { scope: "exterior", guides: "authored" }, { size });
  const [target] = delivery.targets;
  for (const bad of [
    null, {}, { kind: "structure", targets: [] }, { kind: "walkable" },
    { ...delivery, entry: [-1, 1, 0] }, { ...delivery, entry: target.feet }, { ...delivery, targets: [] },
    { ...delivery, targets: new Array(33).fill(target) }, { ...delivery, targets: new Array(1) },
    { ...delivery, targets: [{ ...target, feet: [4, 0, 0] }] }, { ...delivery, targets: [{ ...target, feet: [0, 0.5, 0] }] },
    { ...delivery, targets: [target, { ...target, id: "other" }] }, { ...delivery, targets: [target, { ...target, feet: [3, 1, 0] }] },
    { ...delivery, targets: [{ ...target, id: "" }] }, { ...delivery, targets: [{ ...target, name: "a".repeat(65) }] },
    { ...delivery, targets: [{ ...target, name: " " }] }, { ...delivery, targets: [{ ...target, status: "reached" }] },
  ]) assert.throws(() => workflowModuleRegistry.layout.validateArtifact({ ...n3, delivery: bad }, { scope: "exterior", guides: "authored" }, { size }), /delivery/);
});

test("review.shell and review.interior artifact validation checks every assessment row and its counts", () => {
  for (const nodeId of ["review.shell", "review.interior"]) {
    const report = { ...measuredReport(), nodeId };
    const validate = assessment => workflowModuleRegistry.review.validateArtifact({ nodeId, report: { ...report, assessment } }, {}, { size });
    validate(undefined);
    validate(report.assessment);
    for (const mutate of [
      a => delete a.rules.door_clearance, a => a.rules.extra = {}, a => a.model = "other", a => a.source = "remote",
      a => a.delivery = "structure", a => a.reached = 3, a => a.total = 0, a => delete a.entry,
      a => a.entry = a.targets[0].feet, a => a.entry = [4, 1, 0],
      a => a.targets[0].feet = [0, 4, 0], a => a.targets[1].id = a.targets[0].id, a => a.targets[0].status = "checked",
      a => a.targets[0].blockingPartIds = new Array(33).fill("wall"), a => a.targets[0].blockingPartIds = ["wall", "wall"],
      a => a.targets[0].reason = "x".repeat(513), a => a.rules.door_clearance.tested = NaN,
      a => a.rules.circulation_reachability.eligible = 3, a => a.rules.circulation_reachability.status = "off",
      a => { a.targets[0].status = "unknown"; a.reached--; },
    ]) {
      const invalid = structuredClone(report.assessment);
      mutate(invalid);
      assert.throws(() => validate(invalid), /assessment/);
      assert.equal(evaluateInspection({ ...report, assessment: invalid, delivery }).eligible, false);
    }
  }
});

test("only measured declared destinations satisfy a walkable delivery", () => {
  const report = measuredReport();
  const run = newWorkflowRun("house", "base", "standard", 1, { graph: authoredShellGraph({ interior: false }) }).run;
  run.nodes["plan.shell"].status = "succeeded";
  run.artifacts["plan.shell"] = { nodeId: "plan.shell", macro, delivery };
  const verdict = (evidence = report) => runInspectionVerdict(run, evidence);
  run.graph = structuredClone(run.graph);
  const review = run.graph.instances.find(({ id }) => id === "review.shell");
  assert.deepEqual(verdict(), { eligible: true, reasons: [], walkStatus: "passed" });
  assert.deepEqual(evaluateInspection({ ...report, delivery }), verdict());
  for (const [facts, reason] of [[{ coverage: { visited: 200, complete: false } }, "incomplete"],
    [{ evidenceError: "worker timed out" }, "evidence_error"], [{ emptyBuild: true }, "empty_build"]]) {
    assert.deepEqual(verdict({ ...report, ...facts }), { eligible: false, reasons: [reason], walkStatus: "unknown" });
  }
  const mixed = structuredClone(report);
  // plan.rooms adds an automatic portal goal to the same search.
  Object.assign(mixed.assessment.rules.circulation_reachability, { eligible: 3, tested: 3 });
  assert.deepEqual(verdict(mixed), verdict());
  mixed.assessment.entry = [1, 1, 1];
  assert.deepEqual(verdict(mixed).reasons, ["delivery_mismatch"]);
  assert.deepEqual(evaluateInspection({ ...mixed, delivery }), verdict(mixed));
  for (const update of [{ id: "other" }, { name: "Bathroom" }, { feet: [1, 2, 1] }]) {
    const altered = structuredClone(report);
    Object.assign(altered.assessment.targets[0], update);
    assert.deepEqual(verdict(altered).reasons, ["delivery_mismatch"]);
    assert.deepEqual(evaluateInspection({ ...altered, delivery }), verdict(altered));
  }
  const blocked = structuredClone(report);
  Object.assign(blocked.assessment.targets[1], { status: "blocked", reason: "no_path", blockingPartIds: ["door"] });
  blocked.assessment.reached--;
  assert.deepEqual(verdict(blocked), { eligible: false, reasons: ["target_blocked"], walkStatus: "blocked" });
  delete run.nodes["review.shell"].inspection;
  review.config.inspection = { rules: { circulation_reachability: "off" } };
  assert.deepEqual(verdict().reasons, ["required_rule_off"]);
  run.nodes["review.shell"].inspection = {};
  assert.deepEqual(verdict().reasons, []);
  const untested = structuredClone(report);
  untested.assessment.targets.forEach(t => t.status = "unknown");
  untested.assessment.reached = 0;
  Object.assign(untested.assessment.rules.circulation_reachability, { status: "off", tested: 0 });
  assert.deepEqual(verdict(untested).reasons, ["required_rule_off"]);
  untested.assessment.rules.circulation_reachability.status = "unknown";
  assert.deepEqual(verdict(untested).reasons, ["required_unknown"]);
  report.assessment.rules.door_clearance.status = "off";
  assert.deepEqual(verdict().reasons, ["required_rule_off"]);
});

test("historical compatibility, malformed declarations and scene-only evidence at the candidate boundary", () => {
  const report = measuredReport(), historical = { ...report };
  delete historical.assessment;
  const scene = { ...report, assessment: { ...report.assessment, source: "scene" } };
  assert.ok(evaluateInspection({ ...scene, delivery }, undefined, "scene").eligible);
  assert.deepEqual(evaluateInspection(scene, "replicationStructuralGate").reasons, ["scene_report"]);
  assert.ok(evaluateInspection({ ...report, delivery: { ...delivery, targets: [] } }).reasons.includes("evidence_error"));
  for (const preset of ["standard", "replication"]) {
    const strict = preset === "replication";
    const run = newWorkflowRun("house", "base", preset, 1,
      { graph: strict ? strictPhotoGraph() : authoredShellGraph() }).run;
    const layout = strict ? "plan.macro" : "plan.shell";
    const review = strict ? "review.g2" : "review.shell";
    historical.nodeId = report.nodeId = scene.nodeId = review;
    approveMacro(run, layout);
    assert.ok(runInspectionVerdict(run, historical).eligible);
    assert.deepEqual(runInspectionVerdict(run, report).reasons, ["delivery_mismatch"]);
    approveMacro(run, layout, delivery);
    assert.deepEqual(runInspectionVerdict(run, historical).reasons, ["delivery_mismatch"]);
    assert.deepEqual(runInspectionVerdict(run, scene).reasons, ["scene_report"]);
    run.nodes[layout].status = "awaiting_review";
    assert.deepEqual(runInspectionVerdict(run, report).reasons, ["delivery_mismatch"]);
  }
  assert.deepEqual(validateWorkflowAssessment(report.assessment), report.assessment);
});
