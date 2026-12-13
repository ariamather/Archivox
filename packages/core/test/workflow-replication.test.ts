import assert from "node:assert/strict";
import { test } from "node:test";
import {
  advanceReplicationRetryLedger, approveReplicationLayout, createReplicationCriticPacket, indexReplicationCandidate,
  inspectReplicationBuildGeometry, inspectReplicationLayout, issueReplicationWaiver, measureReplicationBuild,
  measureReplicationLayout, prepareReplicationEvidence, prepareReplicationLayout, reopenReplicationRetryIssue,
  replicationAcceptanceEligible, reviewReplicationBuild, validateReplicationBox, validateReplicationBudget, validateReplicationCamera, validateReplicationReferenceAssets,
  validateReplicationReferencePack, validateReplicationRetryLedger,
  type PreparedReplicationEvidence, type PreparedReplicationLayout, type ReplicationCandidateSource,
  type ReplicationChecklistItem, type ReplicationCriticReview, type ReplicationLayoutApproval, type ReplicationReceipt, type ReplicationRetryLedger,
} from "../src/workflowReplication.ts";
import type { WorkflowInspectionReport } from "../src/workflow.ts";
import {
  box, candidateBox, correctedHall, guide, hallLayout, hallPack, hallProgram, ownershipFromCells, pavilionLayout, pavilionPack,
  pavilionProgram, point, partRecord, referenceBytes, size,
} from "./fixtures/workflow-replication/replay.ts";

const hallCells = hallProgram(), pavilionCells = pavilionProgram();
const hallSource = { kind: "ownership", size, ownership: ownershipFromCells(hallCells) } as const;
const pavilionSource = { kind: "ownership", size, ownership: ownershipFromCells(pavilionCells) } as const;
const identity = { candidateId: "preview-replay", baseMarker: "replay-base", baseGeneration: 3 };
const person = { actorId: "test-reviewer" };
const layoutContext = (bad = false, pack = hallPack, scopeId = "root") => prepareReplicationLayout({ scopeId, pack, layout: hallLayout(bad), size });
const candidate = (layout: PreparedReplicationLayout, approval: ReplicationLayoutApproval, source: ReplicationCandidateSource = hallSource) =>
  prepareReplicationEvidence(layout, approval, { ...identity, source });

function allPassingClaims(context: PreparedReplicationEvidence): ReplicationReceipt {
  return {
    version: 1, scopeId: context.layout.scopeId, hashes: { ...context.hashes },
    items: context.layout.checks.map(({ item, expected }) => ({
      checkId: item.checkId, expected, observed: expected.kind === "ratio" ? { kind: "ratio", value: expected.value } : expected,
      refBox: item.refBox, candBox: candidateBox, verdict: "pass", route: { kind: "none" },
    })),
  };
}

test("signed structural acceptance preserves unknown checklist evidence and rechecks policy and all four hashes", async () => {
  const item: ReplicationChecklistItem = { checkId: "photo-match", label: "Reproduce the photograph, pending review", priority: "P0", layer: "build",
    refId: hallPack.references[0].refId, refBox: candidateBox, expected: { kind: "enum", value: "matches-reference" }, guideIds: [] };
  const pack = { ...hallPack, checklist: [item] };
  const layout = await layoutContext(false, pack);
  const actor = { kind: "system", actorId: "workflow-auto" } as const;
  const approval = await approveReplicationLayout(layout, { actor });
  assert.deepEqual(approval.approvedBy, actor);
  const context = await candidate(layout, approval);
  const claim = allPassingClaims(context);
  claim.items[0].candBox = { x: 0, y: 0, width: 1, height: 1 };
  claim.items[0].candBoxSource = "full-panel";
  const checked = await reviewReplicationBuild(context, claim);
  assert.deepEqual(checked.receipt.items[0].observed, { kind: "unknown" });
  assert.equal(checked.receipt.items[0].candBoxSource, "full-panel");
  assert.equal(checked.canCommit, false);
  const report: WorkflowInspectionReport = { nodeId: "review.g2", candidateId: identity.candidateId,
    coverage: { visited: 1, complete: true }, issues: [], views: [], counts: { floating_clusters: 0, door_clearance: 0,
      stair_headroom: 0, enclosure_seal: 0, facade_symmetry: 0, circulation_reachability: 0 } };
  const signed = { basis: "structural", actor, candidateId: identity.candidateId, hashes: checked.receipt.hashes };
  const eligible = (human: boolean, acceptance: unknown, current = report, runEligible = true) =>
    replicationAcceptanceEligible(human, acceptance, identity.candidateId, checked, current, runEligible);
  assert.equal(eligible(false, signed), true);
  assert.equal(eligible(true, signed), false);
  assert.equal(eligible(false, undefined), false);
  assert.equal(eligible(true, undefined), false);
  assert.equal(eligible(false, { ...signed, basis: "checklist", actor: { kind: "human", actorId: "user" } }), false);
  assert.equal(eligible(false, signed, { ...report, coverage: { ...report.coverage, complete: false } }), false);
  assert.equal(eligible(false, signed, report, false), false);
  assert.throws(() => eligible(false, { ...signed, actor: { ...actor, actorId: "caller-supplied" } }), /automation actor/);
  assert.equal(eligible(false, { ...signed, candidateId: "different" }), false);
  for (const key of Object.keys(signed.hashes)) {
    assert.equal(eligible(false, { ...signed, hashes: { ...signed.hashes, [key]: "0".repeat(64) } }), false);
  }
  const critic: ReplicationCriticReview = { scopeId: "root", hashes: context.hashes,
    reviewer: { kind: "independent-critic", actorId: "separate-reviewer" },
    items: [{ checkId: item.checkId, observed: { kind: "enum", value: "different" }, candBox: claim.items[0].candBox }] };
  const failed = await reviewReplicationBuild(context, claim, { critic });
  assert.equal(failed.receipt.items[0].verdict, "fail");
  assert.equal(failed.receipt.items[0].candBoxSource, undefined);
  assert.equal(replicationAcceptanceEligible(false, signed, identity.candidateId, failed, report, true), true);
});

const outcomes = (results: Awaited<ReturnType<typeof inspectReplicationLayout>>["results"]) =>
  Object.fromEntries(results.map(result => [result.checkId, { observed: result.observed, verdict: result.verdict, route: result.route }]));

const hallFailures = [
  ["pitched-portico", { kind: "enum", value: "flat" }, ["hall-arcade-roof"]],
  ["independent-posts", { kind: "count", value: 4 }, ["hall-posts"]],
  ["narrow-stair", { kind: "ratio", value: 29 / 57 }, ["hall-stairs", "hall-facade"]],
] as const;

test("Swasey Hall reference drawing and G1 replay catch flat portico, four posts and wide stairs", async () => {
  assert.equal(hallCells.length, 26_535);
  const bytes = referenceBytes("ref-front.png");
  assert.deepEqual(await validateReplicationReferenceAssets(hallPack, [{ refId: "front", bytes }]), hallPack);
  await assert.rejects(validateReplicationReferenceAssets(hallPack, [{ refId: "front", bytes: bytes.subarray(1) }]), /reference bytes/);
  const context = await layoutContext(true);
  const report = await inspectReplicationLayout(context);
  assert.equal(report.canApprove, false);
  assert.equal(report.blockers.length, 3);
  for (const [id, observed, guideIds] of hallFailures) {
    assert.deepEqual(outcomes(report.results)[id], { observed, verdict: "fail", route: { kind: "Layout", guideIds } });
  }
  await assert.rejects(approveReplicationLayout(context, person), /P0 blockers/);
  assert.equal((await inspectReplicationLayout(await layoutContext())).canApprove, true);
});

test("Check-2 replays actual hall.js voxels, overrides claimed passes and targets Build or Layout", async () => {
  const layout = await layoutContext();
  const check = await candidate(layout, await approveReplicationLayout(layout, person));
  const measurements = outcomes(inspectReplicationBuildGeometry(check));
  const report = await reviewReplicationBuild(check, allPassingClaims(check));
  assert.deepEqual(outcomes(report.results), measurements);
  assert.equal(report.canCommit, false);
  assert.equal(report.blockers.length, 3);
  for (const [id, observed, [changedGuide]] of hallFailures) {
    assert.deepEqual(measurements[id], { observed, verdict: "fail", route: { kind: "Build", partIds: [`part-${changedGuide}`] } });
    assert.equal(report.receipt.items.find(item => item.checkId === id)?.verdict, "fail");
  }
  assert.deepEqual(measurements["tower-proportion"].observed, { kind: "ratio", value: 24 / 13 });
  assert.deepEqual(measurements["porch-projection"].observed, { kind: "enum", value: "protruding" });

  // A persisted approval can predate G1 enforcement. It still binds this exact plan.
  const old = await layoutContext(true);
  const oldApproval: ReplicationLayoutApproval = {
    scopeId: old.scopeId, packHash: old.packHash, layoutHash: old.layoutHash, approvedBy: { kind: "human", ...person },
    confirmedApproximationCheckIds: [],
  };
  const historical = await candidate(old, oldApproval);
  const historicReport = outcomes((await reviewReplicationBuild(historical, allPassingClaims(historical))).results);
  for (const [id, observed, guideIds] of hallFailures) {
    assert.deepEqual(historicReport[id], { observed, verdict: "fail", route: { kind: "Layout", guideIds } });
  }
});

test("a repair on the original hall replay passes all five Check-2 measurements", async () => {
  const layout = await layoutContext();
  const approval = await approveReplicationLayout(layout, person);
  const old = await candidate(layout, approval);
  const patched = await candidate(layout, approval, { kind: "ownership", size, ownership: ownershipFromCells(correctedHall(hallCells)) });
  await assert.rejects(reviewReplicationBuild(patched, allPassingClaims(old)), /stale/);
  const report = await reviewReplicationBuild(patched, allPassingClaims(patched));
  assert.equal(report.canCommit, true, JSON.stringify(report.blockers));
  assert.deepEqual(report.results.slice(0, 3).map(result => result.observed),
    [{ kind: "enum", value: "gable" }, { kind: "count", value: 2 }, { kind: "ratio", value: 15 / 57 }]);
});

test("Xingting pavilion passes distinct hip, eight-column and scale checks with a named double-eave adaptation", async () => {
  assert.deepEqual(await validateReplicationReferenceAssets(pavilionPack, [{ refId: "front", bytes: referenceBytes("ref-114.png") }]), pavilionPack);
  const layout = await prepareReplicationLayout({ scopeId: "root", pack: pavilionPack, layout: pavilionLayout(), size });
  const approval = await approveReplicationLayout(layout, person);
  const check = await candidate(layout, approval, pavilionSource);
  const report = await reviewReplicationBuild(check, allPassingClaims(check));
  assert.equal(report.canCommit, true, JSON.stringify(report.blockers));
  assert.deepEqual(report.results.map(({ checkId, observed }) => [checkId, observed]), [
    ["hip-roof", { kind: "enum", value: "hip" }], ["octagonal-posts", { kind: "count", value: 8 }],
    ["narrow-platform-entry", { kind: "ratio", value: 5 / 23 }], ["eave-count", { kind: "count", value: 2 }],
  ]);

  const ownership = structuredClone(pavilionSource.ownership);
  const roof = ownership.find(part => part.guideId === "pavilion-roof")!;
  const cover = partRecord("occlusion", roof.spans.splice(0).map(span => ({
    ...span, state: "minecraft:stone", priority: 1, under: [{ partId: roof.partId, state: span.state, priority: 0 }],
  })));
  ownership.push(cover);
  const hidden = await candidate(layout, approval, { kind: "ownership", size, ownership });
  assert.notEqual(hidden.hashes.candidateHash, check.hashes.candidateHash);
  assert.deepEqual(outcomes(inspectReplicationBuildGeometry(hidden)), outcomes(inspectReplicationBuildGeometry(check)));
  assert.equal((await reviewReplicationBuild(hidden, allPassingClaims(hidden))).canCommit, true);
});

test("rotated small watchtower uses scene cells, detects a recessed porch and cannot count sparse geometry as evidence", () => {
  const macro = { front: "+x" as const, storeys: [], guides: [
    guide("tower", "mass", [box(4, 0, 1, 8, 11, 4)]),
    guide("porch", "shell", [box(8, 0, 1, 9, 2, 4)]),
    guide("facade", "shell", [box(8, 0, 1, 8, 3, 4)]),
  ] };
  const [tower, porch, facade] = macro.guides;
  const parts = [
    { partId: "built-tower", guideId: "tower", boxes: tower.boxes },
    { partId: "built-porch", guideId: "porch", boxes: [box(7, 0, 1, 7, 2, 4)] },
    { partId: "built-facade", guideId: "facade", boxes: facade.boxes },
  ];
  const blocks = [];
  for (let z = 1; z <= 4; z++) for (let y = 0; y < 11; y++) blocks.push({ ...point(8, y, z), state: "minecraft:stone" });
  for (let z = 1; z <= 4; z++) blocks.push({ ...point(7, 1, z), state: "minecraft:sandstone" });
  const actual = indexReplicationCandidate({ kind: "scene", blocks, parts });
  const protrusion = { kind: "porchProtrusion", porch: "porch", facade: "facade" } as const;
  assert.deepEqual(measureReplicationLayout(protrusion, { ...macro }).observed, { kind: "enum", value: "protruding" });
  assert.deepEqual(measureReplicationBuild(protrusion, "+x", actual).observed, { kind: "enum", value: "recessed" });
  assert.deepEqual(measureReplicationBuild({ kind: "towerRatio", tower: "tower" }, "+x", actual).observed, { kind: "ratio", value: 11 / 4 });
  const absent = indexReplicationCandidate({ kind: "scene", blocks: [], parts });
  assert.deepEqual(measureReplicationBuild(protrusion, "+x", absent).observed, { kind: "unknown" });
  const ghostTower = indexReplicationCandidate({ kind: "scene", blocks: [
    { ...point(8, 0, 1), state: "minecraft:stone" }, { ...point(8, 11, 4), state: "minecraft:stone" },
  ], parts });
  assert.deepEqual(measureReplicationBuild({ kind: "towerRatio", tower: "tower" }, "+x", ghostTower).observed, { kind: "unknown" });
  const wall = guide("wall", "shell", [box(8, 0, 1, 8, 8, 7)]);
  assert.deepEqual(measureReplicationLayout({ kind: "columnCount", columns: wall.guideId }, { ...macro, guides: [wall] }).observed,
    { kind: "count", value: 0 });
});

test("G1 confirms approximations individually and invalidates approval when the frozen camera changes", async () => {
  const layout = hallLayout();
  layout.budgets = [{ checkId: "narrow-stair", budget: { mode: "approximated", reason: "Discrete tread width",
    expected: { kind: "ratio", value: 15 / 57, tolerance: 0 } } }];
  let context = await prepareReplicationLayout({ scopeId: "root", pack: hallPack, layout, size });
  assert.deepEqual((await inspectReplicationLayout(context)).unconfirmedApproximationCheckIds, ["narrow-stair"]);
  await assert.rejects(approveReplicationLayout(context, person), /unconfirmed approximations/);
  const approval = await approveReplicationLayout(context, { ...person, confirmedApproximationCheckIds: ["narrow-stair"] });
  assert.equal(approval.approvedBy.kind, "human");
  layout.camera.fov += 1;
  context = await prepareReplicationLayout({ scopeId: "root", pack: hallPack, layout, size });
  await assert.rejects(candidate(context, approval), /stale.*G1/);
  layout.budgets = [{ checkId: "narrow-stair", budget: { mode: "omitted", reason: "Faster" } }];
  await assert.rejects(prepareReplicationLayout({ scopeId: "root", pack: hallPack, layout }), /P0 cannot be omitted/);
  layout.budgets = [{ checkId: "pitched-portico", budget: { mode: "approximated", reason: "Faster",
    expected: { kind: "enum", value: "flat" } } }];
  await assert.rejects(prepareReplicationLayout({ scopeId: "root", pack: hallPack, layout }), /requires an approved named override/);
});

test("Check-2 requires all P0 rows, nonempty evidence boxes and all four fresh bindings", async () => {
  const layout = await layoutContext();
  const approval = await approveReplicationLayout(layout, person);
  const check = await candidate(layout, approval);
  const receipt = allPassingClaims(check);
  await assert.rejects(reviewReplicationBuild(check, { ...receipt, items: [] }), /1–128 entries/);
  await assert.rejects(reviewReplicationBuild(check, { ...receipt, items: receipt.items.slice(1) }), /missing P0/);
  await assert.rejects(reviewReplicationBuild(check, { ...receipt, items: [{ ...receipt.items[0], candBox: { ...candidateBox, width: 0 } }, ...receipt.items.slice(1)] }),
    /candBox.width/);
  await assert.rejects(reviewReplicationBuild(check, { ...receipt, scopeId: "another-scope" }), /stale/);
  for (const hash of Object.keys(receipt.hashes)) {
    await assert.rejects(reviewReplicationBuild(check, { ...receipt, hashes: { ...receipt.hashes, [hash]: "0".repeat(64) } }), /stale/);
  }
  const unrelated = structuredClone(hallSource);
  unrelated.ownership.push(partRecord("unrelated", [{ start: point(0, 1, 0), length: 1, state: "minecraft:stone", priority: 0, under: [] }]));
  const changed = await candidate(layout, approval, unrelated);
  assert.notEqual(changed.hashes.candidateHash, receipt.hashes.candidateHash);
  for (const key of ["packHash", "checklistHash", "cameraHash"] as const) assert.equal(changed.hashes[key], receipt.hashes[key]);
  await assert.rejects(reviewReplicationBuild(changed, receipt), /stale/);

  const changedPack = structuredClone(hallPack), changedLayout = hallLayout();
  changedPack.checklist[0].label = "Compare the north portico";
  changedLayout.camera.referenceBaseline = 0.9;
  const newLayout = await prepareReplicationLayout({ scopeId: "root", layout: changedLayout, pack: changedPack });
  const newCheck = await candidate(newLayout, await approveReplicationLayout(newLayout, person));
  for (const key of ["packHash", "checklistHash", "cameraHash"] as const) assert.notEqual(newCheck.hashes[key], receipt.hashes[key]);

  const absent = await candidate(layout, approval, { kind: "ownership", ownership: [] });
  const noGeometry = await reviewReplicationBuild(absent, allPassingClaims(absent));
  assert.equal(noGeometry.canCommit, false);
  assert(noGeometry.blockers.every(result => result.verdict === "unknown" && result.route.kind === "Human"));
});

test("independent critic receives only images and semantic P0 checklist and has to bind the same evidence crop", async () => {
  const pack = structuredClone(pavilionPack), plan = pavilionLayout();
  pack.checklist.at(-1)!.priority = "P0";
  plan.macro.guides[0].zoneIntent = "Private construction narrative. It must never go to the critic.";
  const layout = await prepareReplicationLayout({ scopeId: "root", pack, layout: plan, size });
  const check = await candidate(layout, await approveReplicationLayout(layout, person), pavilionSource);
  const receipt = allPassingClaims(check);
  const bytes = referenceBytes("ref-114.png");
  const rendered = new Uint8Array([1, 2, 3]); // Opaque test bytes standing in for renderer output.
  const packet = await createReplicationCriticPacket(check, [{ refId: "front", reference: bytes, candidate: rendered }]);
  assert.deepEqual(Object.keys(packet).sort(), ["checklist", "hashes", "images", "scopeId", "version"]);
  assert.deepEqual(packet.checklist.map(item => item.checkId), ["eave-count"]);
  assert(!JSON.stringify(packet.checklist).includes("Private construction narrative"));
  assert.deepEqual(packet.images[0].candidate, rendered);
  await assert.rejects(createReplicationCriticPacket(check, [{ refId: "front", reference: rendered, candidate: rendered }]), /reference bytes/);
  const unreviewed = await reviewReplicationBuild(check, receipt);
  assert.equal(unreviewed.canCommit, false);
  assert.deepEqual(unreviewed.blockers.map(result => [result.checkId, result.verdict]), [["eave-count", "unknown"]]);
  const critic: ReplicationCriticReview = { scopeId: "root", hashes: packet.hashes, reviewer: { kind: "independent-critic", actorId: "critic" },
    items: [{ checkId: "eave-count", observed: { kind: "count", value: 2 }, candBox: candidateBox }] };
  assert.equal((await reviewReplicationBuild(check, receipt, { critic })).canCommit, true);
  critic.items[0].candBox = { ...candidateBox, x: 0.4 };
  await assert.rejects(reviewReplicationBuild(check, receipt, { critic }), /critic crop/);
});

test("named waivers require a human for P0, survive unrelated edits, and expire with reference or related ownership edits", async () => {
  const layout = await layoutContext();
  const approval = await approveReplicationLayout(layout, person);
  const check = await candidate(layout, approval);
  const draft = { waiverId: "portico-signed", checkId: "pitched-portico", name: "Keep the original deck",
    reason: "The owner accepted the deck in this candidate." };
  await assert.rejects(issueReplicationWaiver(check, { ...draft, approvedBy: { kind: "agent", actorId: "builder" } }), /require human/);
  const waiver = await issueReplicationWaiver(check, { ...draft, approvedBy: { kind: "human", ...person } });
  const reviewed = await reviewReplicationBuild(check, allPassingClaims(check), { waivers: [waiver] });
  assert.deepEqual(reviewed.results.find(row => row.checkId === draft.checkId)?.disposition, "waived");
  assert.deepEqual(reviewed.blockers.map(row => row.checkId), ["independent-posts", "narrow-stair"]);

  const edit = structuredClone(hallSource);
  edit.ownership.find(part => part.guideId === "hall-tower")!.spans[0].state = "minecraft:gold_block";
  let changed = await candidate(layout, approval, edit);
  assert.equal((await reviewReplicationBuild(changed, allPassingClaims(changed), { waivers: [waiver] })).blockers.length, 2);
  edit.ownership.find(part => part.guideId === "hall-arcade-roof")!.spans[0].state = "minecraft:gold_block";
  changed = await candidate(layout, approval, edit);
  assert.equal((await reviewReplicationBuild(changed, allPassingClaims(changed), { waivers: [waiver] })).blockers.length, 3);

  const updatedPack = structuredClone(hallPack);
  updatedPack.references[0].sha256 = "a".repeat(64);
  const amended = await layoutContext(false, updatedPack);
  changed = await candidate(amended, await approveReplicationLayout(amended, person));
  assert.equal((await reviewReplicationBuild(changed, allPassingClaims(changed), { waivers: [waiver] })).blockers.length, 3);
});

test("retry ledger scopes observations and routes, stops an unchanged issue and issues at most two retries", async () => {
  const report = await inspectReplicationLayout(await layoutContext(true));
  const first = report.blockers[0];
  const fresh: ReplicationRetryLedger = { version: 1, scopes: [] };
  let result = advanceReplicationRetryLedger(fresh, "root", 1, [first]);
  assert.deepEqual(result.decisions.map(action => action.kind), ["retry"]);
  assert.deepEqual(advanceReplicationRetryLedger(result.ledger, "root", 1, [first]).decisions, []);
  result = advanceReplicationRetryLedger(result.ledger, "root", 2, [first]);
  assert.deepEqual(result.decisions, [{ kind: "escalate", checkId: first.checkId, route: first.route, reason: "unchanged_issue" }]);
  result = advanceReplicationRetryLedger(result.ledger, "another", 1, [first]);
  assert.equal(result.decisions[0].kind, "retry");
  const changed = { ...first, observed: { kind: "enum", value: "hip" } } as const;
  result = advanceReplicationRetryLedger(result.ledger, "another", 2, [changed]);
  assert.equal(result.decisions[0].kind, "retry");
  const again = { ...first, observed: { kind: "enum", value: "shed" } } as const;
  result = advanceReplicationRetryLedger(result.ledger, "another", 3, [again]);
  assert.deepEqual(result.decisions, [{ kind: "escalate", checkId: first.checkId, route: first.route, reason: "retry_limit" }]);
  const buildResult = { ...first, route: { kind: "Build" as const, partIds: ["the-roof"] } };
  result = advanceReplicationRetryLedger(result.ledger, "another", 4, [buildResult]);
  assert.deepEqual(result.decisions, [{ kind: "retry", checkId: first.checkId, route: buildResult.route, automaticRound: 1 }]);
  const reopened = reopenReplicationRetryIssue(result.ledger, "root", "Layout", first.checkId);
  assert.equal(advanceReplicationRetryLedger(reopened, "root", 3, [first]).decisions[0].kind, "retry");
  assert.throws(() => advanceReplicationRetryLedger(result.ledger, "another", 3, [first]), /stale/);
  assert.throws(() => validateReplicationRetryLedger({ version: 1, scopes: [{ scopeId: "root", sequence: 1,
    issues: [{ checkId: first.checkId, route: "Build", automaticRounds: 3 }] }] }), /outside its range/);
});

test("strict validators reject malformed discriminants, bounds, duplicate IDs and hostile data", async () => {
  assert.deepEqual(validateReplicationReferencePack({ mode: "none" }), { mode: "none" });
  assert.equal(validateReplicationReferencePack({ mode: "style", references: hallPack.references }).mode, "style");
  assert.throws(() => validateReplicationReferencePack({ mode: "none", references: [] }), /unknown field/);
  assert.throws(() => validateReplicationReferencePack({ ...hallPack, checklist: [] }), /requires a P0/);
  assert.throws(() => validateReplicationReferencePack({ ...hallPack, overrides: null }), /expected/);
  assert.throws(() => validateReplicationReferencePack({ ...hallPack, checklist: [hallPack.checklist[0], hallPack.checklist[0]] }), /duplicate/);
  assert.throws(() => validateReplicationReferencePack({ ...hallPack, checklist: new Array(1) }), /dense array/);
  assert.throws(() => validateReplicationReferencePack({ ...hallPack, references: [{ ...hallPack.references[0], width: 16384, height: 16384 }] }),
    /pixel limit/);
  assert.throws(() => validateReplicationReferencePack({ ...hallPack, get datum() { throw Error("getter called"); } }), /enumerable data field/);
  assert.throws(() => validateReplicationBox({ ...candidateBox, y: 0.9 }), /outside the panel/);
  assert.throws(() => validateReplicationBox({ ...candidateBox, width: Infinity }), /outside its range/);
  assert.deepEqual(validateReplicationBudget({ mode: "approximated", reason: "Reduce the rise" }),
    { mode: "approximated", reason: "Reduce the rise" });
  assert.throws(() => validateReplicationBudget({ mode: "omitted", reason: "No room", expected: undefined }),
    { name: "TypeError", message: "budget: unknown field" });
  assert.throws(() => validateReplicationBudget({ mode: "block-accurate", get reason() { throw new Error("read variant accessor"); } }),
    { name: "TypeError", message: "budget: expected an enumerable data field" });
  assert.throws(() => validateReplicationCamera({ ...hallLayout().camera, fov: 180 }), /outside its range/);
  assert.throws(() => validateReplicationCamera({ ...hallLayout().camera, eye: hallLayout().camera.target }), /coincide/);
  assert.throws(() => indexReplicationCandidate({ kind: "scene", parts: [], blocks: [0, 1].map(() =>
    ({ x: 0, y: 0, z: 0, state: "minecraft:stone" })) }), /duplicate voxel/);
  const bad = hallLayout();
  bad.macro.guides[1].boxes = [];
  await assert.rejects(prepareReplicationLayout({ scopeId: "root", pack: hallPack, layout: bad, size }), /expected 1–64 entries/);
});
