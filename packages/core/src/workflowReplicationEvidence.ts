import { asHex, canonicalWorkflowEvidence as canonical } from "./workflowEvidenceId.ts";
import { compareWorkflowText, integer, invalid, label, matchingFields, requireEntry, sameWorkflowValue, uniqueBy } from "./workflowGeometry.ts";
import { validateMacroSpatialSpec } from "./workflowPlanning.ts";
import type { MacroSpatialSpec, WorkflowInspectionReport, WorkflowSize } from "./workflow.ts";
import { evaluateInspection } from "./workflowInspection.ts";
import { indexReplicationCandidate, measureReplicationBuild, measureReplicationLayout,
  type ReplicationCandidateGeometry, type ReplicationCandidateSource, type ReplicationMeasurement } from "./workflowReplicationGeometry.ts";
import { checkCameraFacing, effectiveReplicationExpectation, entries, guardReplicationData, optionalEntries, readHashes, readId, readIds, readObserved, record, replicationCheckLimit,
  replicationCoordinateLimit, replicationGeometryGuides, validateReplicationBox, readReplicationBudgets,
  validateReplicationCamera, validateReplicationReceipt, validateReplicationReferencePack, validateReplicationWaiver } from "./workflowReplicationValidation.ts";
import type { ReplicationAcceptance, ReplicationApprovalActor, ReplicationBox, ReplicationBudget, ReplicationCamera, ReplicationChecklistItem, ReplicationCheckResult,
  ReplicationCriticReview, ReplicationEvidenceItem, ReplicationExpected,
  ReplicationHashes, ReplicationLayout, ReplicationLayoutApproval, ReplicationObserved, ReplicationReceipt,
  ReplicationRepairRoute, ReplicationStage, ReplicationVerdict, ReplicationWaiver, StrictReplicationPack } from "./workflowReplicationTypes.ts";

export type { ReplicationCheckResult, ReplicationCriticReview, ReplicationLayoutApproval } from "./workflowReplicationTypes.ts";

const unknown: ReplicationObserved = { kind: "unknown" };
const accurate: ReplicationBudget = { mode: "block-accurate" };
const none: ReplicationRepairRoute = { kind: "none" };
const human: ReplicationRepairRoute = { kind: "Human" };
const encoder = new TextEncoder();
const maxImageBytes = 2 * 1024 * 1024;
const maxImageTotal = 8 * 1024 * 1024;

/** SHA-256 over immutable attachment bytes. Use the storage layer's validated decoded image metadata. */
export async function hashReplicationBytes(bytes: Uint8Array): Promise<string> {
  return asHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))));
}

const digest = (domain: string, value: unknown) => hashReplicationBytes(encoder.encode(canonical([domain, value])));
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);

type ReferenceBytes = { refId: string; bytes: Uint8Array };
function imageBytes(input: unknown, path: string, limit = maxImageBytes): Uint8Array {
  if (!(input instanceof Uint8Array) || input.byteLength < 1 || input.byteLength > limit) invalid(path, "image byte limit exceeded");
  return new Uint8Array(input);
}

async function requireReferenceBytes(bytes: Uint8Array | undefined, reference: { refId: string; sha256: string }, path: string) {
  if (!bytes || await hashReplicationBytes(bytes) !== reference.sha256) invalid(path, `reference bytes do not match ${reference.refId}`);
}

/** Run at G0 using the immutable attachment bytes loaded from storage. */
export async function validateReplicationReferenceAssets(packInput: unknown, assetsInput: readonly ReferenceBytes[]) {
  const pack = validateReplicationReferencePack(packInput);
  let total = 0;
  const assets = entries(assetsInput, "assets", 16, (input, path) => {
    const value = record(input, path, ["refId", "bytes"]);
    const bytes = imageBytes(value.bytes, `${path}.bytes`);
    total += bytes.byteLength;
    if (total > maxImageTotal) invalid("assets", "attachment byte limit exceeded");
    return { refId: readId(value.refId, `${path}.refId`), bytes };
  });
  const byId = uniqueBy(assets, asset => asset.refId, "assets");
  const references = pack.mode === "none" ? [] : pack.references;
  if (assets.length !== references.length) invalid("assets", "asset set does not match the reference pack");
  for (const reference of references) {
    await requireReferenceBytes(byId.get(reference.refId)?.bytes, reference, "assets");
  }
  return pack;
}

type EffectiveCheck = { item: ReplicationChecklistItem; expected: ReplicationExpected; budget: ReplicationBudget };
type PreparedCheck = EffectiveCheck & { layoutMeasurement?: ReplicationMeasurement };
export type PreparedReplicationLayout = {
  stage: "G1";
  scopeId: string;
  pack: StrictReplicationPack;
  layout: ReplicationLayout;
  packHash: string;
  layoutHash: string;
  checks: PreparedCheck[];
};

export function validateReplicationCameras(cameraInput: unknown, additionalInput: unknown, pack: StrictReplicationPack) {
  const references = new Map(pack.references.map(ref => [ref.refId, ref]));
  const calibrations = new Map(pack.calibrations?.map(fit => [fit.camera.refId, fit.camera]));
  function forReference(input: unknown, path: string) {
    const camera = validateReplicationCamera(input);
    const reference = requireEntry(references, camera.refId, `${path}.refId`, "camera must use an approved reference");
    checkCameraFacing(camera, reference, path);
    const locked = calibrations.get(camera.refId);
    if (locked && !sameWorkflowValue(camera, locked)) invalid(path, "camera differs from the calibrated G0 pose");
    return camera;
  }
  const camera = forReference(cameraInput, "camera");
  const additionalCameras = optionalEntries(additionalInput, "additionalCameras", 15, forReference);
  uniqueBy([camera, ...additionalCameras], pose => pose.refId, "cameras");
  additionalCameras.sort((a, b) => compareWorkflowText(a.refId, b.refId));
  return { camera, ...(additionalCameras.length !== 0 && { additionalCameras }) };
}

export function replicationCameraForReference(cameras: { camera?: ReplicationCamera; additionalCameras?: readonly ReplicationCamera[] }, refId: string) {
  return cameras.camera?.refId === refId ? cameras.camera : cameras.additionalCameras?.find(camera => camera.refId === refId);
}

function requireCameraCoverage({ pack, layout }: PreparedReplicationLayout) {
  for (const { refId } of pack.checklist) {
    if (!replicationCameraForReference(layout, refId)) invalid("cameras", `missing frozen camera for reference ${refId}`);
  }
}

function matchesEvidenceBinding(context: PreparedReplicationEvidence, scopeId: unknown, read: () => ReplicationHashes) {
  return scopeId === context.layout.scopeId && equal(read(), context.hashes);
}

function validateLayout(input: unknown, pack: StrictReplicationPack, size?: WorkflowSize): ReplicationLayout {
  const value = record(input, "layout", ["macro", "camera", "additionalCameras", "budgets"]);
  const max = replicationCoordinateLimit;
  guardReplicationData(value.macro, "macro");
  const macro = validateMacroSpatialSpec(value.macro, size
    ? { width: integer(size.width, "size.width", 1, max), height: integer(size.height, "size.height", 1, max),
        length: integer(size.length, "size.length", 1, max) }
    : { width: max, height: max, length: max });
  for (const { guideId } of macro.guides) readId(guideId, "macro.guides.guideId");
  if (macro.front !== pack.datum.front) invalid("macro.front", "front does not match the approved datum");
  const cameras = validateReplicationCameras(value.camera, value.additionalCameras, pack);
  const { budgets: suppliedBudgets = [] } = value;
  const budgets = readReplicationBudgets(suppliedBudgets, pack, "layout.budgets");
  return { macro, ...cameras, budgets };
}

function prepareLayoutChecks(pack: StrictReplicationPack, macro: MacroSpatialSpec,
  entries: ReplicationLayout["budgets"], items: readonly ReplicationChecklistItem[]): PreparedCheck[] {
  const overrides = new Map(pack.overrides.map(override => [override.checkId, override]));
  const budgets = new Map(entries.map(entry => [entry.checkId, entry.budget]));
  return items.map((item): PreparedCheck => {
    const budget = budgets.get(item.checkId) ?? accurate;
    const expected = effectiveReplicationExpectation(item, budget, overrides.get(item.checkId)?.expected);
    return { item, budget, expected,
      ...(item.geometry && { layoutMeasurement: measureReplicationLayout(item.geometry, macro) }) };
  });
}

export async function prepareReplicationLayout(input: {
  scopeId: string; pack: unknown; layout: unknown; size?: WorkflowSize;
}): Promise<PreparedReplicationLayout> {
  const scopeId = readId(input.scopeId, "scopeId");
  const pack = validateReplicationReferencePack(input.pack);
  if (pack.mode !== "strict") invalid("pack.mode", "the replication gates require a strict pack");
  const layout = validateLayout(input.layout, pack, input.size);
  const checks = prepareLayoutChecks(pack, layout.macro, layout.budgets, pack.checklist);
  const [packHash, layoutHash] = await Promise.all([digest("replication-pack-v1", pack), digest("replication-layout-v1", layout)]);
  return { stage: "G1", scopeId, pack, layout, layoutHash, packHash, checks };
}

export function compareReplicationObservation(expected: ReplicationExpected, observed: ReplicationObserved): ReplicationVerdict {
  if (observed.kind !== expected.kind) return "unknown";
  if (expected.kind === "ratio") {
    // Interval subtraction avoids rounding an exact inclusive bound into a failure.
    const value = observed.value as number;
    return value >= expected.value - expected.tolerance && value <= expected.value + expected.tolerance ? "pass" : "fail";
  }
  return observed.value === expected.value ? "pass" : "fail";
}

function routingGuides({ geometry, guideIds }: ReplicationChecklistItem) {
  return geometry ? replicationGeometryGuides(geometry) : guideIds;
}

function layoutRoute(check: PreparedCheck): ReplicationRepairRoute {
  const guideIds = routingGuides(check.item);
  return guideIds.length ? { kind: "Layout", guideIds: [...guideIds] } : human;
}

function checkResult(
  check: PreparedCheck, observed: ReplicationObserved, route: (verdict: ReplicationVerdict) => ReplicationRepairRoute, candBox?: ReplicationBox,
): ReplicationCheckResult {
  const omitted = check.budget.mode === "omitted", verdict = compareReplicationObservation(check.expected, observed);
  return { checkId: check.item.checkId, priority: check.item.priority, budget: check.budget, expected: check.expected, observed, verdict,
    route: omitted || verdict === "pass" ? none : route(verdict), disposition: omitted ? "omitted" : "checked",
    refBox: check.item.refBox, ...(candBox && { candBox }) };
}

export const requiredLayoutItem = (item: ReplicationChecklistItem) => item.layer === "layout" && item.priority === "P0";
function layoutCheckResult(check: PreparedCheck): ReplicationCheckResult {
  const { observed = unknown, measurementBasis } = check.layoutMeasurement ?? {};
  return { ...checkResult(check, observed, () => layoutRoute(check)), ...(measurementBasis && { measurementBasis }) };
}

/** Measure the G1 checklist while the reviewer is still positioning the camera. */
export function previewReplicationLayoutChecks(pack: StrictReplicationPack, macro: MacroSpatialSpec,
  budgets: ReplicationLayout["budgets"]) {
  return prepareLayoutChecks(pack, macro, budgets, pack.checklist.filter(requiredLayoutItem)).map(layoutCheckResult);
}

function approximationIds(context: PreparedReplicationLayout): string[] {
  return context.checks.filter(check => check.budget.mode === "approximated").map(check => check.item.checkId).sort();
}

export async function inspectReplicationLayout(
  context: PreparedReplicationLayout, options: { confirmedApproximationCheckIds?: readonly string[]; waivers?: unknown } = {},
) {
  const required = approximationIds(context);
  const { confirmedApproximationCheckIds = [] } = options;
  const confirmed = new Set(readIds(confirmedApproximationCheckIds, "confirmedApproximationCheckIds", replicationCheckLimit));
  if ([...confirmed].some(id => !required.includes(id))) invalid("confirmedApproximationCheckIds", "unexpected approximation confirmation");
  const unconfirmed = required.filter(id => !confirmed.has(id));
  const results = context.checks.filter(check => requiredLayoutItem(check.item)).map(layoutCheckResult);
  const checked = await applyWaivers(context, results, options.waivers);
  const blockers = p0Blockers(checked);
  return { scopeId: context.scopeId, packHash: context.packHash, layoutHash: context.layoutHash,
    canApprove: blockers.length === 0 && unconfirmed.length === 0, unconfirmedApproximationCheckIds: unconfirmed, blockers, results: checked };
}

export function readReplicationApprovalActor(input: unknown): ReplicationApprovalActor {
  const actor = record(input, "approval.approvedBy", ["kind", "actorId"]);
  const actorId = readId(actor.actorId, "approval.approvedBy.actorId");
  if (actor.kind === "human") return { kind: "human", actorId };
  if (actor.kind === "system" && actorId === "workflow-auto") return { kind: "system", actorId };
  invalid("approval.approvedBy", "expected a human or workflow automation actor");
}

/** Call from the authenticated G1 transaction and store the returned approval verbatim. */
export async function approveReplicationLayout(
  context: PreparedReplicationLayout, decision: ({ actor: ReplicationApprovalActor } | { actorId: string }) &
    { confirmedApproximationCheckIds?: readonly string[] },
  waivers?: unknown,
): Promise<ReplicationLayoutApproval> {
  requireCameraCoverage(context);
  const approvedBy = readReplicationApprovalActor("actor" in decision ? decision.actor : { kind: "human", actorId: decision.actorId });
  const review = await inspectReplicationLayout(context, { ...decision, waivers });
  if (!review.canApprove) invalid("G1", "layout still has P0 blockers or unconfirmed approximations");
  return { scopeId: context.scopeId, packHash: context.packHash, layoutHash: context.layoutHash,
    approvedBy, confirmedApproximationCheckIds: approximationIds(context) };
}

export function requireReplicationLayoutApproval(context: PreparedReplicationLayout, input: unknown): void {
  const binding = ["scopeId", "packHash", "layoutHash"] as const;
  const approval = record(input, "approval", [...binding, "approvedBy", "confirmedApproximationCheckIds"]);
  readReplicationApprovalActor(approval.approvedBy);
  const confirmations = readIds(approval.confirmedApproximationCheckIds, "approval.confirmedApproximationCheckIds", replicationCheckLimit).sort();
  if (!matchingFields(approval, context, binding) || !equal(confirmations, approximationIds(context))) {
    invalid("approval", "stale, unapproved or incomplete G1 approval");
  }
  requireCameraCoverage(context);
}

export type ReplicationCandidateAuthority = {
  candidateId: string;
  baseMarker: string;
  baseGeneration: number;
  source: ReplicationCandidateSource;
};

export type PreparedReplicationEvidence = {
  stage: "Check-2";
  layout: PreparedReplicationLayout;
  hashes: ReplicationHashes;
  candidate: ReplicationCandidateGeometry;
  measured: ReadonlyMap<string, ReplicationMeasurement>;
};

/** Call with a durable G1 approval and a candidate loaded from the current, version-guarded project state. */
export async function prepareReplicationEvidence(
  layout: PreparedReplicationLayout, approval: ReplicationLayoutApproval, input: ReplicationCandidateAuthority,
): Promise<PreparedReplicationEvidence> {
  requireReplicationLayoutApproval(layout, approval);
  const value = record(input, "candidate", ["candidateId", "baseMarker", "baseGeneration", "source"]);
  const candidateId = readId(value.candidateId, "candidate.candidateId");
  const baseMarker = label(value.baseMarker, "candidate.baseMarker", 1024);
  const baseGeneration = integer(value.baseGeneration, "candidate.baseGeneration");
  const candidate = indexReplicationCandidate(value.source as ReplicationCandidateSource);
  const measured = new Map<string, ReplicationMeasurement>();
  for (const { item } of layout.checks) {
    if (item.geometry) measured.set(item.checkId, measureReplicationBuild(item.geometry, layout.layout.macro.front, candidate));
  }
  const [candidateHash, cameraHash, checklistHash] = await Promise.all([
    digest("replication-candidate-v1", { candidateId, baseMarker, baseGeneration, scopeId: layout.scopeId, source: candidate.source, layoutHash: layout.layoutHash }),
    digest("replication-camera-v1", layout.layout.additionalCameras
      ? [layout.layout.camera, ...layout.layout.additionalCameras] : layout.layout.camera),
    digest("replication-checklist-v1", layout.checks.map(({ item, expected, budget }) => ({ item, expected, budget }))),
  ]);
  return { stage: "Check-2", layout, hashes: { candidateHash, packHash: layout.packHash, cameraHash, checklistHash }, candidate, measured };
}

function routeBuild(context: PreparedReplicationEvidence, check: PreparedCheck, measurement?: ReplicationMeasurement): ReplicationRepairRoute {
  const { item, layoutMeasurement } = check;
  if (layoutMeasurement && compareReplicationObservation(check.expected, layoutMeasurement.observed) !== "pass") {
    return layoutRoute(check);
  }
  let ids = routingGuides(item);
  if (measurement && measurement.observed.kind !== "unknown" && layoutMeasurement) {
    const changed = ids.filter((_id, index) => measurement.operands[index] !== layoutMeasurement.operands[index]);
    if (changed.length) ids = changed;
  }
  const parts = [...new Set(ids.flatMap(id => context.candidate.region(id).partIds))].sort();
  return parts.length ? { kind: "Build", partIds: parts } : human;
}

/** Derived geometry for the Check-2 form before an evidence receipt is submitted. */
export function inspectReplicationBuildGeometry(context: PreparedReplicationEvidence): ReplicationCheckResult[] {
  return context.layout.checks.filter(check => check.item.geometry).map(check => {
    const measurement = context.measured.get(check.item.checkId);
    return checkResult(check, measurement?.observed ?? unknown, () => routeBuild(context, check, measurement));
  });
}

function readCritic(context: PreparedReplicationEvidence, input: unknown): Map<string, ReplicationCriticReview["items"][number]> {
  if (input === undefined) return new Map();
  const value = record(input, "critic", ["scopeId", "hashes", "reviewer", "items"]);
  const reviewer = record(value.reviewer, "critic.reviewer", ["kind", "actorId"]);
  readId(reviewer.actorId, "critic.reviewer.actorId");
  if (!["independent-critic", "human"].includes(reviewer.kind as string)) invalid("critic.reviewer", "independent critic or human required");
  if (!matchesEvidenceBinding(context, value.scopeId, () => readHashes(value.hashes, "critic.hashes"))) invalid("critic", "stale critic review");
  const semantic = new Set(context.layout.checks.filter(check => !check.item.geometry).map(check => check.item.checkId));
  return uniqueBy(entries(value.items, "critic.items", replicationCheckLimit, (input, path) => {
    const value = record(input, path, ["checkId", "observed", "candBox"]);
    const checkId = readId(value.checkId, `${path}.checkId`);
    if (!semantic.has(checkId)) invalid(path, "critic can only assess an existing semantic checklist item");
    return { checkId, observed: readObserved(value.observed, `${path}.observed`), candBox: validateReplicationBox(value.candBox, `${path}.candBox`) };
  }), item => item.checkId, "critic.items");
}

type CriticImageInput = { refId: string; reference: Uint8Array; candidate: Uint8Array };

/** Pass images rendered from the frozen comparison and independent reference attachments, both loaded by the service. */
export async function createReplicationCriticPacket(context: PreparedReplicationEvidence, imagesInput: readonly CriticImageInput[]) {
  const checklist = context.layout.checks.filter(check =>
    check.item.priority === "P0" && !check.item.geometry).map(({ item, expected }) => ({
      checkId: item.checkId, label: item.label, refId: item.refId, refBox: item.refBox, expected,
    }));
  const requiredRefs = new Set(checklist.map(item => item.refId));
  let total = 0;
  const images = uniqueBy(entries(imagesInput, "images", 16, (input, path) => {
    const value = record(input, path, ["refId", "reference", "candidate"]);
    const reference = imageBytes(value.reference, `${path}.reference`);
    const candidate = imageBytes(value.candidate, `${path}.candidate`, 4 * 1024 * 1024);
    total += reference.byteLength + candidate.byteLength;
    if (total > maxImageTotal * 2) invalid("images", "critic image byte limit exceeded");
    return { refId: readId(value.refId, `${path}.refId`), reference, candidate };
  }), image => image.refId, "images");
  if (images.size !== requiredRefs.size) invalid("images", "critic image set does not match the semantic P0 checklist");
  const views = [];
  for (const refId of requiredRefs) {
    const image = images.get(refId), reference = context.layout.pack.references.find(ref => ref.refId === refId)!;
    await requireReferenceBytes(image?.reference, reference, "images");
    views.push({ ...image!, ...(reference.crop && { crop: reference.crop }) });
  }
  return { version: 1 as const, scopeId: context.layout.scopeId, hashes: { ...context.hashes }, checklist, images: views };
}

/** Recompute measurements, verdicts and repair destinations and reject empty, stale or incomplete receipts. */
export async function reviewReplicationBuild(
  context: PreparedReplicationEvidence, input: unknown, stored: { critic?: ReplicationCriticReview; waivers?: unknown } = {},
) {
  const receipt = validateReplicationReceipt(input);
  if (!matchesEvidenceBinding(context, receipt.scopeId, () => receipt.hashes)) invalid("receipt", "stale replication receipt");
  const byId = new Map(receipt.items.map(item => [item.checkId, item]));
  const checks = new Map(context.layout.checks.map(check => [check.item.checkId, check]));
  for (const item of receipt.items) {
    const check = requireEntry(checks, item.checkId, "receipt.items", `unknown checklist item ${item.checkId}`);
    if (!equal(item.expected, check.expected) || !equal(item.refBox, check.item.refBox)) {
      invalid("receipt.items", `expectation or reference box does not match ${item.checkId}`);
    }
  }
  for (const { item } of context.layout.checks) {
    if (item.priority === "P0" && !byId.has(item.checkId)) invalid("receipt.items", `missing P0 evidence for ${item.checkId}`);
  }
  const critic = readCritic(context, stored.critic);
  const results = context.layout.checks.filter(check => byId.has(check.item.checkId) || check.budget.mode === "omitted").map(check => {
    const claim = byId.get(check.item.checkId);
    const independent = critic.get(check.item.checkId);
    if (independent && claim && !equal(claim.candBox, independent.candBox)) invalid("receipt.items", `critic crop does not match ${claim.checkId}`);
    const measurement = context.measured.get(check.item.checkId);
    const semanticFallback = check.item.priority === "P0" ? undefined : claim?.observed;
    const observation = check.item.geometry ? measurement?.observed : independent?.observed ?? semanticFallback;
    const observed = observation ?? unknown;
    return { ...checkResult(check, observed, () => routeBuild(context, check, measurement), claim?.candBox),
      ...(!independent && claim?.candBoxSource && { candBoxSource: claim.candBoxSource }) };
  });
  const checked = await applyWaivers(context, results, stored.waivers);
  const blockers = p0Blockers(checked);
  const items: ReplicationEvidenceItem[] = checked.flatMap(result => result.candBox ? [{
    checkId: result.checkId, expected: result.expected, observed: result.observed, refBox: result.refBox, candBox: result.candBox,
    ...(result.candBoxSource && { candBoxSource: result.candBoxSource }),
    verdict: result.verdict, route: result.route,
  }] : []);
  const validatedReceipt: ReplicationReceipt = { version: 1, scopeId: receipt.scopeId, hashes: { ...context.hashes }, items };
  return { canCommit: blockers.length === 0, blockers, results: checked, receipt: validatedReceipt };
}

/** Both the committing and cold readers resolve the same persisted acceptance basis. */
export function replicationAcceptanceBasis(humanApproval: boolean, acceptance: unknown, candidateId: string,
  hashes: ReplicationHashes): ReplicationAcceptance["basis"] | undefined {
  if (acceptance === undefined) return humanApproval ? "checklist" : undefined;
  const value = record(acceptance, "acceptance", ["basis", "actor", "candidateId", "hashes"]);
  const actor = readReplicationApprovalActor(value.actor);
  if (value.candidateId !== candidateId || !equal(readHashes(value.hashes, "acceptance.hashes"), hashes)) return;
  if (value.basis === "checklist" && actor.kind === "human") return "checklist";
  if (value.basis === "structural" && actor.kind === "system" && !humanApproval) return "structural";
}

export function replicationAcceptanceEligible(humanApproval: boolean, acceptance: unknown, candidateId: string,
  checked: Pick<Awaited<ReturnType<typeof reviewReplicationBuild>>, "receipt" | "canCommit">,
  report: WorkflowInspectionReport, runInspectionEligible: boolean) {
  const basis = replicationAcceptanceBasis(humanApproval, acceptance, candidateId, checked.receipt.hashes);
  return candidateId === report.candidateId && runInspectionEligible && evaluateInspection(report, "replicationStructuralGate").eligible &&
    (basis === "structural" || basis === "checklist" && checked.canCommit);
}

function p0Blockers(results: readonly ReplicationCheckResult[]): ReplicationCheckResult[] {
  return results.filter(result => result.priority === "P0" && result.verdict !== "pass" && result.disposition !== "waived");
}

type WaiverContext = PreparedReplicationLayout | PreparedReplicationEvidence;

function layoutContext(context: WaiverContext) { return context.stage === "G1" ? context : context.layout; }

const authorizedWaiver = (priority: ReplicationChecklistItem["priority"], waiver: ReplicationWaiver) =>
  priority === "P2" || waiver.approvedBy.kind === "human";

function referenceWaiverDigest(pack: StrictReplicationPack, { item, expected, budget }: EffectiveCheck) {
  const reference = pack.references.find(ref => ref.refId === item.refId);
  const override = pack.overrides.find(override => override.checkId === item.checkId);
  return digest("replication-waiver-reference-v1", { reference, datum: pack.datum, item, expected, override, budget });
}

export function replicationWaiverReferenceDigest(pack: StrictReplicationPack, budgets: ReplicationLayout["budgets"], checkId: string) {
  const item = pack.checklist.find(item => item.checkId === checkId);
  if (!item) return;
  const budget = budgets.find(entry => entry.checkId === checkId)?.budget ?? accurate;
  const expected = effectiveReplicationExpectation(item, budget, pack.overrides.find(override => override.checkId === checkId)?.expected);
  return referenceWaiverDigest(pack, { item, expected, budget });
}

function relatedLayout(macro: MacroSpatialSpec, item: ReplicationChecklistItem) {
  const ids = [...item.guideIds].sort();
  const relatedGuides = macro.guides.filter(guide => ids.includes(guide.guideId))
    .sort((a, b) => compareWorkflowText(a.guideId, b.guideId));
  return { front: macro.front, ids, relatedGuides };
}

export function replicationWaiverLayoutDigest(macro: MacroSpatialSpec, item: ReplicationChecklistItem) {
  // This is the existing G1 related-parts digest, also usable before any camera or candidate exists.
  return digest("replication-waiver-related-v1", relatedLayout(macro, item));
}

export async function replicationWaiverDigests(context: WaiverContext, checkId: string) {
  const layout = layoutContext(context);
  const check = layout.checks.find(check => check.item.checkId === checkId);
  if (!check) invalid("checkId", "unknown replication check");
  const related = relatedLayout(layout.layout.macro, check.item);
  const layoutDigest = digest("replication-waiver-related-v1", related);
  const currentParts = context.stage === "G1" ? layoutDigest : digest("replication-waiver-related-v1", {
    ...related, parts: related.ids.length ? context.candidate.related(related.ids) : context.hashes.candidateHash,
  });
  const [referenceDigest, relatedPartsDigest, layoutBinding] = await Promise.all([referenceWaiverDigest(layout.pack, check), currentParts, layoutDigest]);
  return { referenceDigest, relatedPartsDigest, layoutDigest: layoutBinding };
}

/** Caller supplies a verified actor from the authenticated approval transaction. */
export async function issueReplicationWaiver(context: WaiverContext, draft: {
  waiverId: string; name: string; reason: string; checkId: string; approvedBy: ReplicationWaiver["approvedBy"];
}): Promise<ReplicationWaiver> {
  const layout = layoutContext(context);
  const waiver = validateReplicationWaiver({ ...draft, scopeId: layout.scopeId, stage: context.stage,
    ...await replicationWaiverDigests(context, draft.checkId) });
  const item = layout.checks.find(check => check.item.checkId === waiver.checkId)!.item;
  if (!authorizedWaiver(item.priority, waiver)) invalid("waiver.approvedBy", "P0 and P1 require human approval");
  return waiver;
}

async function applyWaivers(context: WaiverContext, results: ReplicationCheckResult[], input: unknown) {
  if (input === undefined) return results;
  const waivers = entries(input, "waivers", replicationCheckLimit, validateReplicationWaiver);
  uniqueBy(waivers, waiver => waiver.waiverId, "waivers");
  const scopeId = layoutContext(context).scopeId;
  const byCheck = uniqueBy(waivers.filter(waiver => waiver.scopeId === scopeId && waiver.stage === context.stage),
    waiver => waiver.checkId, "waivers");
  return Promise.all(results.map(async result => {
    const waiver = byCheck.get(result.checkId);
    if (!waiver || result.verdict === "pass" || result.disposition === "omitted" || !authorizedWaiver(result.priority, waiver)) return result;
    const current = await replicationWaiverDigests(context, result.checkId);
    if (!matchingFields(waiver, current, ["referenceDigest", "relatedPartsDigest"])) return result;
    return { ...result, disposition: "waived" as const, route: none, waiverId: waiver.waiverId };
  }));
}
