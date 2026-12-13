import { strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { workflowCurrentInstance } from "../../packages/core/src/workflowRunProjection.ts";
import { dispatchWorkflowCommand } from "../../apps/studio/src/workflowCommandDispatcher.ts";
import { prepareWorkflowDomainCommand, invalidateReplicationState, replicationReviewPage,
  resolveReplicationCriticView } from "../../apps/studio/src/workflowReplicationPolicy.ts";
import { replicationCameraForReference } from "../../apps/studio/src/workflowReplicationPolicyAuthority.ts";
import { newWorkflowRun, planReplicationLayout, reduceWorkflowRun } from "../../apps/studio/src/workflowRunState.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { normalizedReferencePng, referenceSha256 } from "../../packages/project-file/src/referenceAssets.ts";
import { box, candidateBox, correctedHall, guide, hallLayout, hallPack, hallProgram, ownershipFromCells, pavilionLayout, pavilionPack,
  pavilionProgram, point, referenceBytes, size } from "../../packages/core/test/fixtures/workflow-replication/replay.ts";
import { createTestSsr } from "../support/test-host.mjs";

function attachment(pack, filename, preset = "replication", projectSize = size) {
  const png = normalizedReferencePng(referenceBytes(filename));
  const { refId, width, height } = pack.references[0];
  const asset = { nodeId: "reference", refId, width, height, mimeType: "image/png", facing: "front", sha256: referenceSha256(png),
    byteLength: png.byteLength, base64: Buffer.from(png).toString("base64") };
  return { pack: { ...structuredClone(pack), references: [{ ...pack.references[0], sha256: asset.sha256 }] },
    authority: { run: newWorkflowRun("policy-project", "base-1", preset, 7,
      { humanApproval: true, graph: preset === "replication" ? strictPhotoGraph() : authoredShellGraph({ style: true, interior: false }) }).run, size: projectSize,
      mode: preset === "replication" ? "strict_replication" : "free", assets: [asset] } };
}

const hall = (projectSize = size) => attachment(hallPack, "ref-front.png", "replication", projectSize);
const domain = ({ replication, checkReceipts, artifacts }, referenceId) =>
  ({ replication, checkReceipts, reference: artifacts[referenceId] });
const project = run => ({ ...run, currentInstance: workflowCurrentInstance(run) });
const repairAuthority = run => ({ scene: { guides: [], ownership: [], macro: run.artifacts["plan.macro"]?.macro },
  marker: run.baseMarker, cursor: 0, generation: 9 });

async function command(authority, nodeId, action, input, caller = "mcp") {
  const { run } = authority;
  const step = { nodeId, action, input, caller, runId: run.runId,
    opId: "policy-command", version: run.runVersion };
  const route = dispatchWorkflowCommand(step, run);
  assert.equal(route.kind, "domain");
  const decision = await prepareWorkflowDomainCommand(authority, step, route.name);
  if (!["ref.style", "ref.photo"].includes(step.nodeId)) return decision;
  return reduceWorkflowRun({ id: run.projectId, initialBaseMarker: run.baseMarker, run },
    { nodeId: step.nodeId, action, operation: route.name, opId: step.opId, expectedRunVersion: run.runVersion },
    { projectGeneration: 9, projectMode: authority.mode, caller,
      domain: { ...domain(decision.run, nodeId), approvalActor: decision.approvalActor },
      repairAuthority: repairAuthority(run) });
}
const changeRun = (authority, { run }) => ({ ...authority, run });
const configureReference = (authority, pack, budgets = [], caller = "mcp") => command(authority, authority.mode === "free" ? "ref.style" : "ref.photo", "configure", { operation: "reference", pack, budgets }, caller);
const lock = (authority, caller = "user") => command(authority, authority.mode === "free" ? "ref.style" : "ref.photo", "approve", { operation: "G0" }, caller);
const review = (authority, query = {}) => replicationReviewPage(authority, { scopeId: "root", ...query });

async function layoutDraft({ authority, pack }, macro, budgets = []) {
  authority = changeRun(authority, await configureReference(authority, pack, budgets));
  authority = changeRun(authority, await lock(authority));
  const draft = { nodeId: "plan.macro", scopeId: "root", ...planReplicationLayout(macro, authority.size) };
  const run = structuredClone(authority.run);
  run.currentInstance = "plan.macro";
  Object.assign(run.artifacts, {
    "plan.brief": { nodeId: "plan.brief", plan: {} }, "palette.roles": { nodeId: "palette.roles", palette: {} }, "plan.macro": draft,
  });
  for (const node of ["plan.brief", "palette.roles", "plan.macro"]) Object.assign(run.nodes[node], { status: node === "plan.macro" ? "awaiting_review" : "succeeded", attempt: 1 });
  return { ...authority, run: project(run) };
}

const saveCamera = (authority, camera) => command(authority, "plan.macro", "configure", { operation: "camera", camera });
const approveLayout = (authority, camera, budgets = [], confirmExpansion = false, caller = "user") =>
  command(authority, "plan.macro", "approve", { operation: "G1", camera, budgets, confirmExpansion }, caller);

test("automatic G1 targets only a real blocking check and refuses to reissue an unchanged repair", async () => {
  const source = hall();
  const { run } = source.authority;
  source.authority.run = newWorkflowRun(run.projectId, run.baseMarker, "replication", run.runVersion,
    { graph: run.graph }).run;
  const draft = await layoutDraft(source, hallLayout(true).macro);
  const step = { nodeId: "plan.macro", action: "approve", input: { operation: "G1" },
    runId: draft.run.runId, opId: "manual-actor-injection", version: draft.run.runVersion };
  await assert.rejects(async () => prepareWorkflowDomainCommand(draft, step, "G1"), /authenticated workflow caller/);
  const repair = { operation: "repair", checkId: "pitched-portico" };
  await assert.rejects(command(draft, "plan.macro", "rerun", { ...repair, guideIds: ["other"] }), /unknown field/);
  const first = await command(draft, "plan.macro", "rerun", repair, "provider");
  assert.deepEqual(first.transition, { repair: { guideIds: ["hall-arcade-roof"] } });
  assert.equal(first.run.replication.retryLedger.scopes[0].issues[0].automaticRounds, 1);
  for (const caller of ["user", "provider", "mcp"]) {
    await assert.rejects(command(changeRun(draft, first), "plan.macro", "rerun", repair, caller), /unchanged_issue/);
  }
});

function putCandidate(authority, ownership, candidateId = "candidate-1") {
  const { run } = authority;
  const candidate = { nodeId: "build.shell", projectId: run.projectId, candidateId, baseMarker: run.baseMarker, baseGeneration: 9,
    ownership, affectedPartIds: ownership.map(part => part.partId), engine: "scoped_v2", changes: [], summary: { added: 0, removed: 0, replaced: 0 } };
  const artifacts = { ...run.artifacts, "build.shell": { nodeId: "build.shell", candidate },
    "review.g2": { nodeId: "review.g2", report: { nodeId: "review.g2", candidateId, coverage: { complete: true, visited: 1 }, issues: [], counts: {}, views: [] } } };
  const nodes = { ...run.nodes, "plan.macro": { ...run.nodes["plan.macro"], status: "succeeded" },
    "build.shell": { ...run.nodes["build.shell"], status: "succeeded", attempt: 1 }, "review.g2": { ...run.nodes["review.g2"], status: "awaiting_review", attempt: 1 } };
  return { ...authority, run: project({ ...run, artifacts, nodes }) };
}

function receipt({ hashes, items }) {
  return { version: 1, scopeId: "root", hashes, items: items.map(({ item, evidence, critic }) => {
    const expected = evidence?.expected ?? item.expected;
    const observed = expected.kind === "ratio" ? { kind: "ratio", value: expected.value } : expected;
    return { checkId: item.checkId, expected, observed, refBox: item.refBox, candBox: critic?.candBox ?? candidateBox,
      verdict: "pass", route: { kind: "none" } };
  }) };
}

test("G0 checks normalized asset bytes, relative facing and metadata, then supports a human revision and re-lock", async () => {
  const { pack, authority } = hall();
  const baseline = structuredClone(authority.run);
  const draft = changeRun(authority, await configureReference(authority, pack));
  assert.deepEqual(authority.run, baseline);
  assert.equal(draft.run.runVersion, baseline.runVersion + 1);
  assert.equal((await review(draft)).gate, "G0");
  await assert.rejects(lock(draft, "mcp"), /human decision/);
  await assert.rejects(command(draft, "ref.photo", "approve", { operation: "G0", actorId: "someone" }, "user"), /unknown field/);
  await assert.rejects(configureReference(authority, { ...pack, references: [{ ...pack.references[0], width: 699 }] }), /metadata does not match/);
  await assert.rejects(configureReference(authority, { ...pack, references: [{ ...pack.references[0], facing: "+z" }] }), /metadata does not match/);
  await assert.rejects(configureReference(authority, { ...pack, references: [{ ...pack.references[0], source: "https://wrong.example/photo" }] }), /metadata does not match/);
  const linked = { ...authority, assets: [{ ...authority.assets[0], sourceUrl: "https://archive.example/photo" }] };
  await assert.rejects(configureReference(linked, pack), /metadata does not match/);
  await configureReference(linked, { ...pack, references: [{ ...pack.references[0], source: linked.assets[0].sourceUrl }] });
  const wrongBytes = { ...authority, assets: [{ ...authority.assets[0], base64: "AAAA" }] };
  await assert.rejects(configureReference(wrongBytes, pack), /reference image/);
  const locked = changeRun(draft, await lock(draft));
  const firstDigest = locked.run.replication.referenceApproval.digest;
  assert.equal(locked.run.artifacts["ref.photo"].approved, true);
  assert.equal((await review(locked)).gate, null);
  await assert.rejects(lock(locked), /unapproved reference draft/);
  await assert.rejects(configureReference(locked, pack), /human decision/);
  const revised = structuredClone(pack);
  revised.checklist[0].label = "Portico roof viewed from the north";
  const reopened = changeRun(locked, await configureReference(locked, revised, [], "user"));
  assert.equal(reopened.run.artifacts["ref.photo"].approved, false);
  assert.equal(reopened.run.replication.referenceApproval, undefined);
  assert.notEqual((await lock(reopened)).run.replication.referenceApproval.digest, firstDigest);
  const projected = await review(reopened, { offset: 1, limit: 1 });
  assert.equal(projected.total, pack.checklist.length);
  assert.equal(projected.items[0].item.checkId, pack.checklist[1].checkId);
  assert.equal(projected.assets[0].base64, undefined);
  await assert.rejects(review(reopened, { scopeId: "wing" }), /root scope/);
  await assert.rejects(review(reopened, { offset: 99 }), /beyond the checklist/);
  await assert.rejects(review(reopened, { limit: 0 }), /outside its range/);
  await assert.rejects(review(reopened, { sponsor: "unknown" }), /unknown field/);
});

test("style attachments are usable in other presets without G0, camera, budgets or required checks", async () => {
  const { pack, authority } = attachment(pavilionPack, "ref-114.png", "exterior");
  const style = { mode: "style", references: pack.references };
  const result = await configureReference(authority, style);
  const view = await review(changeRun(authority, result));
  assert.equal(view.gate, null);
  assert.equal(view.mode, "free");
  assert.equal(view.pack.mode, "style");
  assert.equal(view.camera, undefined);
  assert.deepEqual(view.items, []);
  await assert.rejects(lock(changeRun(authority, result)), /Unknown workflow operation/);
  await assert.rejects(configureReference(authority, pack), /style reference pack/);
});

test("G1 projects real layout discrepancies, rejects mismatches and protects the locked budget and bounds", async () => {
  const { camera, macro: wrong } = hallLayout(true);
  const draft = await layoutDraft(hall(), wrong);
  const unposed = await review(draft);
  assert.equal(unposed.items[0].evidence.verdict, "fail");
  assert.equal(unposed.camera, undefined);
  const staged = changeRun(draft, await saveCamera(draft, camera));
  const page = await review(staged);
  assert.equal(page.gate, "G1");
  assert.deepEqual(page.items.slice(0, 3).map(({ evidence }) => [evidence.verdict, evidence.observed, evidence.route]), [
    ["fail", { kind: "enum", value: "flat" }, { kind: "Layout", guideIds: ["hall-arcade-roof"] }],
    ["fail", { kind: "count", value: 4 }, { kind: "Layout", guideIds: ["hall-posts"] }],
    ["fail", { kind: "ratio", value: 29 / 57 }, { kind: "Layout", guideIds: ["hall-stairs", "hall-facade"] }],
  ]);
  await assert.rejects(approveLayout(staged, camera), /P0 blockers/);
  const waive = { operation: "waive", checkId: "pitched-portico", name: "Curator", reason: "Unclear roof edge" };
  await assert.rejects(command(staged, "plan.macro", "configure", waive, "mcp"), /human decision/);
  const waived = changeRun(staged, await command(staged, "plan.macro", "configure", waive, "user"));
  assert.equal((await review(waived)).items[0].evidence.disposition, "waived");
  await assert.rejects(approveLayout(waived, camera), /P0 blockers/);
  await assert.rejects(configureReference(staged, page.pack), /human decision/);
  const revised = changeRun(staged, await configureReference(staged, page.pack, [], "user"));
  assert.equal(revised.run.currentInstance, "ref.photo");
  assert.equal(revised.run.artifacts["plan.macro"], undefined);
  assert.equal(revised.run.nodes["plan.macro"].attempt, 0);
  assert.equal(revised.run.replication.camera, undefined);
  assert.equal((await review(revised)).gate, "G0");
  await lock(revised);

  const budgets = [{ checkId: "narrow-stair", budget: { mode: "approximated", reason: "Tread width is discrete",
    expected: { kind: "ratio", value: 15 / 57, tolerance: 0 } } }];
  const expanding = await layoutDraft(hall({ width: 5, height: 5, length: 5 }), hallLayout().macro, budgets);
  assert.deepEqual((await review(expanding)).requiredBounds, expanding.run.artifacts["plan.macro"].requiredBounds);
  await assert.rejects(approveLayout(expanding, camera, []), /budgets differ from G0/);
  await assert.rejects(approveLayout(expanding, camera, budgets), /explicit expansion approval/);
  await assert.rejects(approveLayout(expanding, camera, budgets, true, "provider"), /human decision/);
  const decision = await approveLayout(expanding, camera, budgets, true);
  assert.deepEqual(decision.transition, { gate: "G1", confirmExpansion: true });
  assert.equal(decision.run.runVersion, expanding.run.runVersion);
  assert.deepEqual(decision.run.replication.layoutApproval.confirmedApproximationCheckIds, ["narrow-stair"]);
  assert.equal(decision.run.checkReceipts[0].nodeId, "plan.macro");
});

test("G2 recomputes photo-based geometry, stores normalized failures and routes selected repairs through the kernel", async () => {
  const { camera, macro } = hallLayout();
  const draft = await layoutDraft(hall(), macro);
  const g1 = changeRun(draft, await approveLayout(draft, camera));
  const original = hallProgram();
  const pending = putCandidate(g1, ownershipFromCells(original));
  const pass = receipt(await review(pending));
  const forged = { operation: "G2", receipt: pass };
  await assert.rejects(command(pending, "review.g2", "approve", { operation: "G2", verdict: "pass" }, "user"), /unknown field/);
  await assert.rejects(command(pending, "review.g2", "approve", forged, "user"), /blocking checks/);
  await assert.rejects(command(pending, "review.g2", "approve", forged), /human decision/);
  await assert.rejects(command(pending, "review.g2", "configure", { operation: "evidence", receipt: { ...pass, scopeId: "wing" } }), /stale/);
  await assert.rejects(command(pending, "review.g2", "configure", { operation: "evidence", receipt: { ...pass, items: pass.items.slice(1) } }), /missing P0/);
  for (const key of Object.keys(pass.hashes)) {
    const bad = { ...pass, hashes: { ...pass.hashes, [key]: "0".repeat(64) } };
    await assert.rejects(command(pending, "review.g2", "configure", { operation: "evidence", receipt: bad }), /stale/);
  }
  const recorded = changeRun(pending, await command(pending, "review.g2", "configure", { operation: "evidence", receipt: pass }));
  const buildReceipt = recorded.run.checkReceipts.find(entry => entry.nodeId === "build.shell");
  assert.equal(buildReceipt.receipt.items[0].verdict, "fail");
  assert.deepEqual(buildReceipt.receipt.items[0].observed, { kind: "enum", value: "flat" });
  const repair = { operation: "repair", checkId: "pitched-portico" };
  const first = await command(recorded, "review.g2", "rerun", repair);
  assert.deepEqual(first.transition, { repair: { partIds: ["part-hall-arcade-roof"] } });
  assert.equal(first.run.replication.evidence, undefined);
  const kernel = await reduceWorkflowRun({ id: recorded.run.projectId, initialBaseMarker: recorded.run.baseMarker, run: recorded.run },
    { action: "rerun", operation: "repair", opId: "scoped-repair", nodeId: "review.g2", expectedRunVersion: first.run.runVersion, ...first.transition.repair },
    { projectGeneration: 9, repairAuthority: repairAuthority(recorded.run), caller: "mcp", domain: domain(first.run) });
  assert.deepEqual(kernel.run.nodes["build.shell"].stalePartIds, ["part-hall-arcade-roof"]);

  const repeated = putCandidate(changeRun(recorded, first), ownershipFromCells(original), "candidate-2");
  const second = await command(repeated, "review.g2", "rerun", repair);
  assert.equal(second.transition, undefined);
  const paused = changeRun(repeated, second);
  assert.deepEqual((await review(paused)).escalation, [{ checkId: "pitched-portico",
    route: { kind: "Build", partIds: ["part-hall-arcade-roof"] }, reason: "unchanged_issue" }]);
  await assert.rejects(command(paused, "review.g2", "rerun", repair, "provider"), /human decision/);
  assert.deepEqual((await command(paused, "review.g2", "rerun", repair, "user")).transition, first.transition);

  const fixed = putCandidate(recorded, ownershipFromCells(correctedHall(original)), "candidate-3");
  await assert.rejects(command(fixed, "review.g2", "approve", forged, "user"), /stale/);
  const stale = { ...fixed, run: { ...fixed.run, baseMarker: "moved" } };
  await assert.rejects(command(stale, "review.g2", "configure", { operation: "evidence", receipt: pass }), /stale/);
  const pruned = await invalidateReplicationState(recorded.run, fixed.run);
  assert.equal(pruned.replication.evidence, undefined);
  assert.equal(pruned.checkReceipts.some(entry => entry.nodeId === "build.shell"), false);
  const clean = { ...fixed, run: pruned };
  const approved = await command(clean, "review.g2", "approve", { operation: "G2", receipt: receipt(await review(clean)) }, "user");
  assert.deepEqual(approved.transition, { gate: "G2" });
  assert.equal(approved.run.runVersion, clean.run.runVersion);
  assert(approved.run.replication.evidence.results.every(result => result.verdict === "pass"));
  const completed = await reduceWorkflowRun({ id: clean.run.projectId, initialBaseMarker: clean.run.baseMarker, run: clean.run },
    { action: "approve", operation: "G2", opId: "G2", nodeId: "review.g2", expectedRunVersion: approved.run.runVersion },
    { projectGeneration: 9, repairAuthority: repairAuthority(clean.run), caller: "user", domain: domain(approved.run), sceneMarker: "committed-shell", replicationApproval: {
      gate: "G2", candidateId: approved.run.artifacts["build.shell"].candidate.candidateId, hashes: approved.run.replication.evidence.receipt.hashes,
    } });
  assert.equal((await review(changeRun(clean, completed))).gate, null);
  await assert.rejects(configureReference(changeRun(clean, completed), clean.run.artifacts["ref.photo"].reference, [], "user"), /roll back the committed shell/);
});

test("a failed build check with a mismatching guide routes to Layout and invalidates G1 and Check-2 results", async () => {
  const source = hall();
  source.pack.checklist[0].layer = "build";
  const { camera, macro } = hallLayout();
  macro.guides[1] = hallLayout(true).macro.guides[1];
  const draft = await layoutDraft(source, macro);
  const g1 = changeRun(draft, await approveLayout(draft, camera));
  const pending = putCandidate(g1, ownershipFromCells(hallProgram()));
  const result = await command(pending, "review.g2", "rerun", { operation: "repair", checkId: "pitched-portico" });
  assert.deepEqual(result.transition, { repair: { guideIds: ["hall-arcade-roof"] } });
  assert.equal(result.run.replication.layoutApproval, undefined);
  assert.deepEqual(result.run.checkReceipts, []);
  const kernel = await reduceWorkflowRun({ id: pending.run.projectId, initialBaseMarker: pending.run.baseMarker, run: pending.run },
    { action: "rerun", operation: "repair", opId: "guide-repair", nodeId: "review.g2", expectedRunVersion: result.run.runVersion, ...result.transition.repair },
    { projectGeneration: 9, repairAuthority: repairAuthority(pending.run), caller: "mcp", domain: domain(result.run) });
  assert.equal(kernel.run.currentInstance, "plan.macro");
  assert.deepEqual(kernel.run.nodes["plan.macro"].staleGuideIds, ["hall-arcade-roof"]);
});

test("hard stair findings route exact candidate parts independently of passing photo checks", async () => {
  const { camera, macro } = hallLayout();
  const draft = await layoutDraft(hall(), macro);
  const g1 = changeRun(draft, await approveLayout(draft, camera));
  const ownership = ownershipFromCells(correctedHall(hallProgram()));
  const [facade, stairs, tower] = ["hall-facade", "hall-stairs", "hall-tower"].map(id => ownership.find(part => part.guideId === id));
  const issue = ({ partId, spans: [{ start }] }, severity = "error", observed = 1) => ({
    rule: "stair_headroom", partId, severity, repairNode: "build.shell", bounds: { min: start, max: start },
    positions: [start], observed, expected: 2, message: "Traffic stair tread or landing requires 2.0 blocks of headroom.",
  });
  const hard = [issue(facade), issue(stairs)];
  const warning = issue(tower, "warning");
  const withFindings = (base, issues = hard, candidateId = "candidate-1") => {
    const pending = putCandidate(base, ownership, candidateId);
    pending.run.artifacts["review.g2"].report.issues = issues;
    return pending;
  };
  const repair = { operation: "repair", rule: "stair_headroom" };
  const pending = withFindings(g1, [...hard, warning]);
  const page = await review(pending);
  assert.ok(page.items.every(row => row.evidence.verdict === "pass"));
  assert.deepEqual(page.inspectionRepairs, [{ rule: repair.rule, issueCount: 2,
    route: { kind: "Build", partIds: [facade.partId, stairs.partId] }, reason: undefined }]);
  const facadeCells = facade.spans.flatMap(({ start, length }) =>
    Array.from({ length }, (_, offset) => ({ start: { ...start, x: start.x + offset } })));
  const fullFindings = withFindings(g1, [...facadeCells.slice(0, 24).map(cell => issue({ ...facade, spans: [cell] })), issue(stairs)]);
  assert.deepEqual((await review(fullFindings, { offset: 1, limit: 1 })).inspectionRepairs[0], {
    ...page.inspectionRepairs[0], issueCount: 25,
  });
  const proof = receipt(page);
  await assert.rejects(command(pending, "review.g2", "approve", { operation: "G2", receipt: proof }, "user"), /hard inspection findings/);
  for (const input of [{ ...repair, checkId: "narrow-stair" }, { ...repair, partIds: [tower.partId] }, { operation: "repair" }]) {
    await assert.rejects(command(pending, "review.g2", "rerun", input), /exactly one|unknown field/);
  }
  await assert.rejects(command(pending, "review.g2", "rerun", { ...repair, rule: "custom_rule" }), /repair.rule/);
  await assert.rejects(command(pending, "review.g2", "rerun", repair, "unknown-caller"), /unknown workflow caller/i);
  for (const severity of ["warning", "unknown"]) {
    const noHard = withFindings(g1, [issue(facade, severity)]);
    assert.deepEqual((await review(noHard)).inspectionRepairs, []);
    await assert.rejects(command(noHard, "review.g2", "rerun", repair), /current hard inspection finding/);
  }
  for (const findings of [[...hard, { ...issue(tower), partId: undefined }],
    [{ ...issue(facade), positions: [...issue(facade).positions, ...issue(tower).positions] }],
    [{ ...issue(facade), partId: tower.partId }]]) {
    const ambiguous = withFindings(g1, findings);
    assert.equal((await review(ambiguous)).inspectionRepairs[0].reason, "unresolved_route");
    await assert.rejects(command(ambiguous, "review.g2", "rerun", repair, "user"), /exact editable construction parts/);
  }
  const outOfDate = withFindings(g1);
  outOfDate.run.artifacts["review.g2"].report.candidateId = "different";
  await assert.rejects(command(outOfDate, "review.g2", "rerun", repair), /stale/);

  const first = await command(pending, "review.g2", "rerun", repair, "provider");
  assert.deepEqual(first.transition, { repair: { rule: repair.rule } });
  assert.equal(first.run.replication.inspectionRetries[repair.rule].automaticRounds, 1);
  const repeat = withFindings(changeRun(pending, first), [warning, ...hard.toReversed()], "candidate-2");
  const stopped = await command(repeat, "review.g2", "rerun", repair);
  assert.equal(stopped.transition, undefined);
  const paused = changeRun(repeat, stopped);
  assert.equal((await review(paused)).inspectionRepairs[0].reason, "unchanged_issue");
  await assert.rejects(command(paused, "review.g2", "rerun", repair), /human decision/);
  assert.deepEqual((await command(paused, "review.g2", "rerun", repair, "user")).transition, first.transition);
  const floating = { ...issue(tower), rule: "floating_clusters", expected: 0, message: "Detached component." };
  const independent = await command(withFindings(paused, [...hard, floating]), "review.g2", "rerun", { ...repair, rule: floating.rule });
  assert.deepEqual(independent.transition, { repair: { rule: floating.rule } });
  assert.equal(independent.run.replication.inspectionRetries[floating.rule].automaticRounds, 1);
  assert.equal(independent.run.replication.inspectionRetries[repair.rule].escalated, "unchanged_issue");

  const moved = withFindings(changeRun(pending, first), [issue(facade, "error", 0.75)], "candidate-3");
  const second = await command(moved, "review.g2", "rerun", repair);
  assert.deepEqual(second.transition, first.transition);
  assert.equal(second.run.replication.inspectionRetries[repair.rule].automaticRounds, 2);
  const changedAgain = withFindings(changeRun(moved, second), [issue(facade, "error", 0.5)], "candidate-4");
  const exhausted = await command(changedAgain, "review.g2", "rerun", repair);
  assert.equal(exhausted.transition, undefined);
  assert.equal((await review(changeRun(changedAgain, exhausted))).inspectionRepairs[0].reason, "retry_limit");
});

test("a clean critic packet binds pair retrieval and human semantic evidence to the frozen candidate", async () => {
  const source = attachment(pavilionPack, "ref-114.png");
  source.pack.checklist.at(-1).priority = "P0";
  const { camera, macro } = pavilionLayout();
  const draft = await layoutDraft(source, macro);
  const g1 = changeRun(draft, await approveLayout(draft, camera));
  const ownership = ownershipFromCells(pavilionProgram());
  const pending = putCandidate(g1, ownership);
  const claims = receipt(await review(pending));
  const evidence = changeRun(pending, await command(pending, "review.g2", "configure", { operation: "evidence", receipt: claims }));
  const packet = await review(evidence, { critic: true, limit: 1 });
  assert.deepEqual(Object.keys(packet).sort(), ["hashes", "items", "packetId", "scopeId", "total", "version", "views"]);
  assert.equal(packet.total, 1);
  assert.deepEqual(Object.keys(packet.items[0]).sort(), ["item"]);
  assert.deepEqual(Object.keys(packet.items[0].item).sort(), ["checkId", "expected", "label", "layer", "priority", "refBox", "refId"]);
  assert.deepEqual(packet.items[0].item.expected, { kind: "count", value: 2 });
  assert.equal(packet.views[0].request.packetId, packet.packetId);
  assert.equal((await resolveReplicationCriticView(evidence, packet.packetId, "front")).candidate.candidateId, "candidate-1");
  await assert.rejects(resolveReplicationCriticView(evidence, packet.packetId, "other"), /unknown reference/);
  await assert.rejects(command(evidence, "review.g2", "approve", { operation: "G2", receipt: claims }, "user"), /blocking checks/);
  const flow = { operation: "critic", receipt: { packetId: packet.packetId, scopeId: packet.scopeId, hashes: packet.hashes,
    items: [{ checkId: "eave-count", observed: { kind: "count", value: 2 }, candBox: candidateBox }] } };
  await assert.rejects(command(evidence, "review.g2", "configure", flow), /human decision/);
  await assert.rejects(command(evidence, "review.g2", "configure", { ...flow, receipt: { ...flow.receipt,
    reviewer: { kind: "independent-critic", actorId: "builder" } } }, "user"), /unknown field/);
  const judged = changeRun(evidence, await command(evidence, "review.g2", "configure", flow, "user"));
  assert.deepEqual(await review(judged, { critic: true, limit: 1 }), packet);
  assert.equal(judged.run.replication.critic.reviewer.kind, "human");
  const accepted = await command(judged, "review.g2", "approve", { operation: "G2", receipt: claims }, "user");
  assert.deepEqual(accepted.transition, { gate: "G2" });
  const changed = putCandidate(judged, ownership, "candidate-2");
  await assert.rejects(resolveReplicationCriticView(changed, packet.packetId, "front"), /stale packet/);
  await assert.rejects(command(changed, "review.g2", "configure", flow, "user"), /stale scope, packet or hashes/);
  assert.equal((await review(changed)).items.at(-1).critic, undefined);
  assert.equal((await review(changed)).items.at(-1).evidence.verdict, "unknown");
});

async function reducePolicy(authority, nodeId, action, fields = {}, decision, context = {}) {
  const { run } = authority;
  const next = await reduceWorkflowRun({ id: run.projectId, initialBaseMarker: run.baseMarker, run },
    { nodeId, action, ...(decision?.transition && { operation: decision.transition.gate ?? "repair" }), opId: `${nodeId}-${action}-${run.runVersion}`, expectedRunVersion: run.runVersion, ...fields },
    { projectGeneration: 9, projectSize: authority.size, repairAuthority: repairAuthority(run), caller: ["approve", "configure", "rollback"].includes(action) ? "user" : "mcp",
      ...(decision && { domain: domain(decision.run) }), ...context });
  return changeRun(authority, { run: await invalidateReplicationState(run, next.run) });
}

async function submitPolicy(authority, artifact) {
  return reducePolicy(await reducePolicy(authority, artifact.nodeId, "start"), artifact.nodeId, "submit", { artifact });
}

async function saveLayoutThroughKernel(authority, camera) {
  const decision = await approveLayout(authority, camera);
  return reducePolicy(authority, "plan.macro", "approve", {}, decision, { sceneMarker: `layout-${authority.run.runVersion}`,
    replicationApproval: { gate: "G1", size: authority.size } });
}

function waiverScene(secondGuideCount) {
  const source = hall({ width: 20, height: 10, length: 20 });
  const columns = (a, b) => [[3, 5].slice(0, a), [11, 13].slice(0, b)];
  const checkIds = ["entry", "wing"];
  const { refBox } = source.pack.checklist[0];
  source.pack.checklist = checkIds.map((checkId, index) => ({ checkId, label: checkId, priority: "P0",
    layer: index ? "build" : "layout", refId: "front", refBox, expected: { kind: "count", value: 2 },
    guideIds: [checkId], geometry: { kind: "columnCount", columns: checkId } }));
  const macro = (a, b) => ({ front: "-z", storeys: [], guides: columns(a, b).map((positions, index) =>
    guide(checkIds[index], "shell", positions.map(x => box(x, 1, 6, x, 5, 6)))) });
  const candidate = (a, b) => ownershipFromCells(columns(a, b).flatMap((positions, index) => positions.flatMap(x =>
    Array.from({ length: 5 }, (_unused, y) => ({ x, y: y + 1, z: 6, state: "minecraft:stone", group: checkIds[index] })))));
  const layout = macro(1, secondGuideCount);
  const camera = { refId: "front", eye: point(8, 4, -16), target: point(8, 3, 6), fov: 40, anchors: [], referenceBaseline: 0.75 };
  return { source, candidate, layout, macro, camera };
}

function issueNamedWaiver(authority, nodeId) {
  return command(authority, nodeId, "configure", { operation: "waive", checkId: "entry", name: "Curator",
    reason: "The photograph hides one entry shaft" }, "user").then(decision => changeRun(authority, decision));
}

function submitBuild(authority, ownership, candidateId) {
  return submitPolicy(authority, putCandidate(authority, ownership, candidateId).run.artifacts["build.shell"]);
}

function inspectCandidate(authority) {
  const { candidateId } = authority.run.artifacts["build.shell"].candidate;
  return submitPolicy(authority, { nodeId: "review.g2", report: { nodeId: "review.g2", candidateId, coverage: { complete: true, visited: 1 }, issues: [], counts: {}, views: [] } });
}

function resubmitLayout(authority, macro) {
  return submitPolicy(authority, { nodeId: "plan.macro", ...planReplicationLayout(macro, authority.size) });
}

test("targeted Layout repair preserves unrelated G1 and G2 waivers, and a related draft permanently retires both", async () => {
  const { source, candidate, layout, macro, camera } = waiverScene(1);
  const draft = await layoutDraft(source, layout);
  const g1 = await issueNamedWaiver(changeRun(draft, await saveCamera(draft, camera)), "plan.macro");
  const approved = await saveLayoutThroughKernel(g1, camera);
  const pending = await issueNamedWaiver(await inspectCandidate(await submitBuild(approved, candidate(1, 1), "first")), "review.g2");
  const originalWaivers = pending.run.replication.waivers;
  const decision = await command(pending, "review.g2", "rerun", { operation: "repair", checkId: "wing" });
  assert.deepEqual(decision.transition, { repair: { guideIds: ["wing"] } });
  const reopened = await reducePolicy(pending, "review.g2", "rerun", decision.transition.repair, decision);
  const fixedDraft = await resubmitLayout(reopened, macro(1, 2));
  assert.deepEqual(fixedDraft.run.replication.waivers, originalWaivers);
  assert.equal((await review(fixedDraft)).items[0].evidence.disposition, "waived");

  const fixedLayout = await saveLayoutThroughKernel(fixedDraft, camera);
  const fixed = await inspectCandidate(await submitBuild(fixedLayout, candidate(1, 2), "repaired-layout"));
  assert.equal((await review(fixed)).items[0].waiver.waiverId, originalWaivers[1].waiverId);
  const rollback = await reducePolicy(fixed, "plan.macro", "rollback", {}, undefined, { sceneMarker: "layout-rollback" });
  const changed = await resubmitLayout(rollback, macro(2, 2));
  assert.deepEqual(changed.run.replication.waivers, []);
  assert.deepEqual(changed.run.replication.waiverAudit.map(({ waiver, reason, runVersion }) =>
    [waiver.waiverId, reason, runVersion]), originalWaivers.map(({ waiverId }) => [waiverId, "layout_changed", changed.run.runVersion]));
  const rewind = await reducePolicy(changed, "plan.macro", "rollback");
  const reverted = await resubmitLayout(rewind, macro(1, 2));
  const row = (await review(reverted)).items[0];
  assert.equal(row.evidence.disposition, "checked");
  assert.equal(row.waiver, undefined);
  assert.deepEqual(row.waiverAudit, changed.run.replication.waiverAudit);
  await assert.rejects(approveLayout(reverted, camera), /P0 blockers/);
});

test("targeted Build repair preserves an unrelated waiver and retires a related change before review.g2 can inspect it", async () => {
  const { source, candidate, layout, camera } = waiverScene(2);
  const draft = await layoutDraft(source, layout);
  const g1 = await issueNamedWaiver(changeRun(draft, await saveCamera(draft, camera)), "plan.macro");
  const approved = await saveLayoutThroughKernel(g1, camera);
  const pending = await issueNamedWaiver(await inspectCandidate(await submitBuild(approved, candidate(1, 1), "original")), "review.g2");
  const originalWaiver = pending.run.replication.waivers.find(({ stage }) => stage === "Check-2");
  const decision = await command(pending, "review.g2", "rerun", { operation: "repair", checkId: "wing" });
  assert.deepEqual(decision.transition, { repair: { partIds: ["part-wing"] } });
  const rerun = await reducePolicy(pending, "review.g2", "rerun", decision.transition.repair, decision);
  const repaired = await inspectCandidate(await submitBuild(rerun, candidate(1, 2), "repaired-build"));
  assert.deepEqual((await review(repaired)).items[0].waiver, originalWaiver);
  const rollback = await reducePolicy(repaired, "build.shell", "rollback");
  const changed = await submitBuild(rollback, candidate(2, 2), "changed-entry");
  assert.equal(changed.run.currentInstance, "review.g2");
  assert.equal(changed.run.nodes["review.g2"].status, "stale");
  assert.deepEqual(changed.run.replication.waiverAudit, [{ waiver: originalWaiver, reason: "candidate_changed", runVersion: changed.run.runVersion }]);
  assert.deepEqual(changed.run.replication.waivers.map(({ stage }) => stage), ["G1"]);
  const rewind = await reducePolicy(changed, "build.shell", "rollback");
  const reverted = await inspectCandidate(await submitBuild(rewind, candidate(1, 2), "reverted-entry"));
  const page = await review(reverted);
  assert.equal(page.items[0].waiver, undefined);
  assert.equal(page.items[0].evidence.verdict, "fail");
  await assert.rejects(command(reverted, "review.g2", "approve", { operation: "G2", receipt: receipt(page) }, "user"), /blocking checks/);
  const revisedPack = structuredClone(source.pack);
  revisedPack.checklist[0].label = "Revised photo annotation";
  const revised = changeRun(repaired, await configureReference(repaired, revisedPack, [], "user"));
  assert.deepEqual(revised.run.replication.waiverAudit.map(entry => entry.reason), ["reference_changed", "reference_changed"]);
  const restoredDraft = changeRun(revised, await configureReference(revised, source.pack));
  const relocked = changeRun(restoredDraft, await lock(restoredDraft));
  assert.deepEqual(relocked.run.replication.waivers, []);
  assert.deepEqual(relocked.run.replication.waiverAudit, revised.run.replication.waiverAudit);
});

test("two real photos freeze distinct facings and reject mismatched Check-2 poses, checks and packets", async t => {
  const source = hall();
  const second = attachment(pavilionPack, "ref-114.png");
  const side = { ...second.authority.assets[0], refId: "side", facing: "right" };
  source.authority.assets.push(side);
  source.pack.references.push({ ...second.pack.references[0], refId: "side", facing: "+x" });
  const semantic = (checkId, refId, refBox) => ({ checkId, refId, refBox, priority: "P0", layer: "build", label: checkId,
    expected: { kind: "count", value: 1 }, guideIds: [] });
  source.pack.checklist.push(semantic("front-detail", "front", { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }),
    semantic("side-detail", "side", { x: 0.5, y: 0.5, width: 0.25, height: 0.25 }));
  const cropped = structuredClone(source.pack);
  cropped.references[1].crop = { x: 0, y: 0, width: 0.25, height: 0.25 };
  await assert.rejects(configureReference(source.authority, cropped), /side-detail does not intersect the reference crop/);
  const { macro, camera: frontCamera } = hallLayout();
  const camera = { ...frontCamera, refId: "side", eye: point(145, 18, 145), target: point(47, 18, 145), anchors: [] };
  const draft = await layoutDraft(source, macro);
  const approve = additionalCameras => command(draft, "plan.macro", "approve",
    { operation: "G1", camera, ...(additionalCameras && { additionalCameras }), budgets: [], confirmExpansion: false }, "user");
  await assert.rejects(approve(), /missing frozen camera for reference front/);
  await assert.rejects(approve([camera]), /duplicate/i);
  await assert.rejects(approve([{ ...camera, refId: "front" }]), /face the reference side/);
  await assert.rejects(approve([{ ...frontCamera, fov: 1 }]), /front cannot render the frozen comparison/);
  const staged = changeRun(draft, await command(draft, "plan.macro", "configure", { operation: "camera", camera }));
  assert.deepEqual((await review(staged)).camera, camera);
  const ownership = ownershipFromCells(correctedHall(hallProgram()));
  const pending = putCandidate(changeRun(draft, await approve([frontCamera])), ownership);
  const page = await review(pending);
  assert.deepEqual(page.additionalCameras, [frontCamera]);
  assert.deepEqual(replicationCameraForReference(page, "side"), camera);
  assert.deepEqual(replicationCameraForReference(page, "front"), frontCamera);
  const packet = await review(pending, { critic: true });
  assert.deepEqual(packet.views.map(view => view.refId), ["front", "side"]);
  for (const { refId, request } of packet.views) {
    const comparison = await resolveReplicationCriticView(pending, request.packetId, refId);
    assert.deepEqual(comparison.camera, replicationCameraForReference(page, refId));
  }
  const { packetId, scopeId, hashes } = packet;
  const claims = receipt(page);
  const frontRow = claims.items.find(item => item.checkId === "front-detail");
  const swapped = { ...claims, items: claims.items.map(item => item.checkId === "side-detail" ? { ...item, refBox: frontRow.refBox } : item) };
  await assert.rejects(command(pending, "review.g2", "configure", { operation: "evidence", receipt: swapped }), /reference box does not match side-detail/);
  const amended = putCandidate(changeRun(draft, await approve([{ ...frontCamera, fov: frontCamera.fov + 2 }])), ownership);
  assert.notEqual((await review(amended)).hashes.cameraHash, hashes.cameraHash);
  await assert.rejects(command(amended, "review.g2", "configure", { operation: "evidence", receipt: claims }), /stale replication receipt/);
  await assert.rejects(resolveReplicationCriticView(amended, packetId, "side"), /stale packet/);
  const tampered = structuredClone(pending);
  tampered.run.replication.additionalCameras[0].fov += 2;
  await assert.rejects(review(tampered), /stale.*G1/);

  const request = { runId: pending.run.runId, stage: "Check-2", kind: "crop", refId: "side", checkId: "side-detail" };
  const viewContext = { runId: request.runId, asset: side, lockedReference: source.pack.references[1], lockedCamera: camera,
    macro, resources: { size, previews: new Map() }, evidence: { checkId: "front-detail", refId: "front", refBox: frontRow.refBox, candBox: candidateBox } };
  const vite = await createTestSsr({ root: fileURLToPath(new URL("../../apps/studio/", import.meta.url)), configFile: false });
  t.after(() => vite.close());
  const { renderReplicationToolView } = await vite.ssrLoadModule("/src/workflowReplicationView.ts");
  await assert.rejects(renderReplicationToolView({ ...request, camera: frontCamera }, viewContext), /requires the locked camera/);
  await assert.rejects(renderReplicationToolView(request, { ...viewContext, lockedCamera: frontCamera }), /different reference/);
  await assert.rejects(renderReplicationToolView(request, viewContext), /paired evidence for this check and reference/);

  const judged = changeRun(pending, await command(pending, "review.g2", "configure", { operation: "critic", receipt: {
    packetId, scopeId, hashes, items: ["front-detail", "side-detail"].map(checkId => ({ checkId,
      observed: { kind: "count", value: 1 }, candBox: candidateBox })),
  } }, "user"));
  assert.deepEqual((await command(judged, "review.g2", "approve", { operation: "G2", receipt: claims }, "user")).transition, { gate: "G2" });
});
