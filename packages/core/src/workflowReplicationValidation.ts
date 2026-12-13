import { axes, choice, definedFields, finite, frontFrame, fronts, integer, invalid, label, list, mapPosition, optionalFields, ownData, readOptional, readSha256, record,
  recordVariant, requireEntry, samePosition, sameWorkflowValue, uniqueBy, uniqueList } from "./workflowGeometry.ts";
import { measureReplicationCamera, replicationCalibrationCorners } from "./workflowReplicationProjection.ts";
import type { Position } from "./parts.ts";
import type {
  ReplicationBox, ReplicationBudget, ReplicationCamera, ReplicationChecklistItem, ReplicationDatum,
  ReplicationExpected, ReplicationGeometry, ReplicationHashes, ReplicationReceipt,
  ReplicationReference, ReplicationReferencePack, ReplicationWaiver,
} from "./workflowReplicationTypes.ts";

export const replicationCheckLimit = 128;
export const replicationCoordinateLimit = 1_000_000;
const referenceLimit = 16;
const verdicts = ["pass", "fail", "unknown"] as const;
const panelAxes = ["x", "y"] as const;
const panelSpans = { x: "width", y: "height" } as const;
const scalarTypes = new Set(["boolean", "number"]);

export { finite, record };

export function entries<T>(
  input: unknown, path: string, max: number, read: (value: unknown, path: string) => T, min = 0,
): T[] {
  const array = list(input, path, max, min);
  if (Reflect.ownKeys(array).length !== array.length + 1) invalid(path, "expected a dense array");
  return Array.from({ length: array.length }, (_, index) => {
    const at = `${path}[${index}]`;
    return read(ownData(array, index, at, "expected a data entry"), at);
  });
}

export function optionalEntries<T>(input: unknown = [], path: string, max: number, read: (value: unknown, path: string) => T) {
  return entries(input, path, max, read);
}

export function readUniqueEntries<T>(input: unknown, path: string, max: number, read: (value: unknown, path: string) => T,
  key: (value: T) => string, min = 0): T[] {
  return uniqueList(entries(input, path, max, read, min), key, path);
}

/** Protect readers shared with older workflows that accept ordinary JSON-shaped data. */
export function guardReplicationData(input: unknown, path: string): void {
  let count = 0;
  function visit(value: unknown, depth: number): void {
    if (++count > 200_000 || depth > 12) invalid(path, "nested data limit exceeded");
    if (value === null || value === undefined || scalarTypes.has(typeof value)) return;
    if (typeof value === "string" && value.length <= 2048) return;
    if (Array.isArray(value)) {
      entries(value, path, 1024, entry => visit(entry, depth + 1));
      return;
    }
    if (typeof value !== "object" || Object.keys(value).length > 32) invalid(path, "expected bounded plain data");
    for (const entry of Object.values(record(value, path, Object.keys(value)))) visit(entry, depth + 1);
  }
  visit(input, 0);
}

export function readId(input: unknown, path: string): string {
  const value = label(input, path, 128);
  if (/\s|[\u0000-\u001f\u007f]/u.test(value)) invalid(path, "identifier contains whitespace or a control character");
  return value;
}

export function readIds(input: unknown, path: string, max = 64, min = 0): string[] {
  return readUniqueEntries(input, path, max, readId, value => value, min);
}

export function readDigest(input: unknown, path: string): string {
  return readSha256(input, path);
}

function readPoint(input: unknown, path: string) {
  const value = record(input, path, ["x", "y"]);
  return { x: finite(value.x, `${path}.x`, 0, 1), y: finite(value.y, `${path}.y`, 0, 1) };
}

export function validateReplicationBox(input: unknown, path = "box"): ReplicationBox {
  const value = record(input, path, ["x", "y", "width", "height"]);
  const x = finite(value.x, `${path}.x`, 0, 1), y = finite(value.y, `${path}.y`, 0, 1);
  const width = finite(value.width, `${path}.width`, 0.000001, 1), height = finite(value.height, `${path}.height`, 0.000001, 1);
  const bounds = { x, y, width, height };
  if (panelAxes.some(axis => bounds[axis] + bounds[panelSpans[axis]] > 1)) invalid(path, "box extends outside the panel");
  return bounds;
}

function readVector(input: unknown, path: string, read = finite): Position {
  const value = record(input, path, axes);
  return mapPosition(axis => read(value[axis], `${path}.${axis}`, -replicationCoordinateLimit, replicationCoordinateLimit));
}

export function validateReplicationDatum(input: unknown, path = "datum"): ReplicationDatum {
  const value = record(input, path, ["origin", "front", "blocksPerMeter"]);
  return { origin: readVector(value.origin, `${path}.origin`, integer), front: choice(value.front, `${path}.front`, fronts),
    blocksPerMeter: finite(value.blocksPerMeter, `${path}.blocksPerMeter`, 0.001, 1000) };
}

type Fields = Record<string, (value: unknown, path: string) => unknown>;
type Variants = Record<string, Fields>;
type Variant<V extends Variants> = { [K in keyof V]: { kind: K } & {
  [F in keyof V[K]]: ReturnType<V[K][F]>
} }[keyof V];

/** Read exactly the fields of the selected evidence variant, including its discriminator. */
function variantReader<V extends Variants>(variants: V) {
  const fields = Object.entries(variants).map(([kind, readers]) => [kind, Object.keys(readers)] as const);
  const readVariant = recordVariant(Object.fromEntries(fields));
  return (input: unknown, path: string): Variant<V> => {
    const { kind, value } = readVariant(input, path);
    return { kind, ...Object.fromEntries(Object.entries(variants[kind]).map(([key, read]) =>
      [key, read(value[key], path + "." + key)])) } as Variant<V>;
  };
}

const count = (value: unknown, path: string) => integer(value, path, 0, replicationCoordinateLimit);
const ratio = (value: unknown, path: string) => finite(value, path, 0, replicationCoordinateLimit);
const measures = { count: { value: count }, enum: { value: (v: unknown, at: string) => label(v, at, 128) } };
export const readExpected = variantReader({ ...measures, ratio: { value: ratio, tolerance: ratio } });
export const readObserved = variantReader({ ...measures, ratio: { value: ratio }, unknown: {} });

const readBudgetVariant = recordVariant({ "block-accurate": [], approximated: ["reason", "expected"], omitted: ["reason"] }, "mode");

export function validateReplicationBudget(input: unknown, path = "budget"): ReplicationBudget {
  const { kind: mode, value } = readBudgetVariant(input, path);
  if (mode === "block-accurate") return { mode };
  return { mode, reason: label(value.reason, path + ".reason", 1024), ...optionalFields(value, path, { expected: readExpected }) };
}

export const replicationGeometryFields = {
  roofForm: ["roof"], columnCount: ["columns"], stairWidthRatio: ["stairs", "facade"], towerRatio: ["tower"],
  porchProtrusion: ["porch", "facade"],
} as const satisfies { [K in ReplicationGeometry["kind"]]: readonly (keyof Extract<ReplicationGeometry, { kind: K }>)[] };
export const replicationGeometryExpectation: Record<ReplicationGeometry["kind"], {
  kind: ReplicationExpected["kind"]; choices?: readonly string[];
}> = {
  roofForm: { kind: "enum", choices: ["flat", "gable", "hip", "shed"] },
  columnCount: { kind: "count" }, stairWidthRatio: { kind: "ratio" }, towerRatio: { kind: "ratio" },
  porchProtrusion: { kind: "enum", choices: ["protruding", "flush", "recessed"] },
};
const readGeometryVariant = recordVariant(replicationGeometryFields);

function readGeometry(input: unknown, path: string): ReplicationGeometry {
  const { kind, value } = readGeometryVariant(input, path);
  const fields: readonly string[] = replicationGeometryFields[kind];
  const names = fields.map(field => readId(value[field], `${path}.${field}`));
  if (new Set(names).size !== names.length) invalid(path, "measurement requires distinct operands");
  return { kind, ...Object.fromEntries(fields.map((field, index) => [field, names[index]])) } as ReplicationGeometry;
}

/** Operand order is significant for ratios and directional measurements. */
export function replicationGeometryGuides(geometry: ReplicationGeometry): string[] {
  const operands: Record<string, string> = geometry;
  return replicationGeometryFields[geometry.kind].map(field => operands[field]);
}

export function effectiveReplicationExpectation(item: Pick<ReplicationChecklistItem, "expected">, budget?: ReplicationBudget, override?: ReplicationExpected) {
  const expected = budget?.mode === "approximated" ? budget.expected : undefined;
  return expected ?? override ?? item.expected;
}

export function readReplicationBudgets(input: unknown, pack: ReplicationReferencePack, path: string) {
  const strict = pack.mode === "strict" ? pack : undefined;
  const byCheck = new Map(strict?.checklist.map(item => [item.checkId, item]));
  const byOverride = new Map(strict?.overrides.map(override => [override.checkId, override.expected]));
  return readUniqueEntries(input, path, replicationCheckLimit, (input, path) => {
    const value = record(input, path, ["checkId", "budget"]);
    const checkId = readId(value.checkId, `${path}.checkId`);
    const item = requireEntry(byCheck, checkId, path, `unknown checklist item ${checkId}`);
    const budget = validateReplicationBudget(value.budget, `${path}.budget`);
    if (budget.mode === "omitted" && item.priority === "P0") invalid(path, "P0 cannot be omitted");
    if (budget.mode === "approximated" && budget.expected) {
      checkExpectation(item, budget.expected, `${path}.budget.expected`);
      const referenceExpectation = byOverride.get(checkId) ?? item.expected;
      if (budget.expected.kind !== "ratio" && budget.expected.value !== referenceExpectation.value) {
        invalid(path, "changing a feature or count requires an approved named override");
      }
    }
    return { checkId, budget };
  }, budget => budget.checkId);
}

export function checkExpectation(item: ReplicationChecklistItem, expected: ReplicationExpected, path: string): void {
  if (expected.kind !== item.expected.kind) invalid(path, "expected kind does not match the checklist item");
  if (!item.geometry) return;
  const { kind, choices } = replicationGeometryExpectation[item.geometry.kind];
  choice(expected.kind, path, [kind]);
  if (choices) choice(expected.value, path, choices);
}

function readChecklistItem(input: unknown, path: string): ReplicationChecklistItem {
  const value = record(input, path, ["checkId", "label", "priority", "layer", "expected", "refId", "refBox", "guideIds", "geometry"]);
  const layer = choice(value.layer, `${path}.layer`, ["layout", "build", "palette"]);
  const geometry = readOptional(value.geometry, `${path}.geometry`, readGeometry);
  const { guideIds: supplied = [] } = value;
  const guideIds = readIds(supplied, `${path}.guideIds`, 64, Number(layer === "layout"));
  if (geometry && replicationGeometryGuides(geometry).some(id => !guideIds.includes(id))) invalid(path, "guideIds must include each measurement operand");
  const item: ReplicationChecklistItem = {
    checkId: readId(value.checkId, `${path}.checkId`), label: label(value.label, `${path}.label`),
    priority: choice(value.priority, `${path}.priority`, ["P0", "P1", "P2"]), layer,
    expected: readExpected(value.expected, `${path}.expected`), refId: readId(value.refId, `${path}.refId`),
    refBox: validateReplicationBox(value.refBox, `${path}.refBox`), guideIds, ...(geometry && { geometry }),
  };
  checkExpectation(item, item.expected, `${path}.expected`);
  return item;
}

export function validateReplicationReference(input: unknown, path = "reference"): ReplicationReference {
  const value = record(input, path, ["refId", "source", "sha256", "width", "height", "facing", "crop"]);
  const width = integer(value.width, `${path}.width`, 1, 16384), height = integer(value.height, `${path}.height`, 1, 16384);
  if (width * height > 32_000_000) invalid(path, "reference pixel limit exceeded");
  const source = label(value.source, `${path}.source`, 2048);
  if (/[\u0000-\u001f\u007f]/u.test(source)) invalid(`${path}.source`, "source contains a control character");
  return { refId: readId(value.refId, `${path}.refId`), source, sha256: readDigest(value.sha256, `${path}.sha256`), width, height,
    facing: choice(value.facing, `${path}.facing`, fronts),
    ...optionalFields(value, path, { crop: validateReplicationBox }) };
}

export function checkCameraFacing(camera: ReplicationCamera, reference: ReplicationReference, path: string) {
  const { normal, sign } = frontFrame(reference.facing);
  if ((camera.eye[normal] - camera.target[normal]) * sign <= 0) {
    invalid(path + ".eye", "camera must face the reference side");
  }
}

function readCalibrations(input: unknown, path: string, byRef: Map<string, ReplicationReference>, datum: ReplicationDatum) {
  return readUniqueEntries(input, path, referenceLimit, (input, path) => {
    const value = record(input, path, ["camera", "modelMeters", "error"]);
    const camera = validateReplicationCamera(value.camera);
    const reference = requireEntry(byRef, camera.refId, path, "calibration requires an included reference");
    const modelMeters = readVector(value.modelMeters, path + ".modelMeters");
    for (const axis of axes) finite(modelMeters[axis] * datum.blocksPerMeter, path + ".extent", 0.001, replicationCoordinateLimit);
    const corners = replicationCalibrationCorners(datum, modelMeters);
    if (!camera.anchors.every(a => corners.some(c => axes.every(axis => Math.abs(c[axis] - a.world[axis]) < 1e-7)))) {
      invalid(path, "anchor is not a corner of the declared calibration model");
    }
    checkCameraFacing(camera, reference, path);
    // Only the measured residual reaches G0, including for externally supplied drafts.
    const error = measureReplicationCamera(camera, reference);
    readOptional(value.error, path + ".error", (raw, path) => {
      const reported = record(raw, path, ["points", "meanPixels", "maxPixels"]);
      const points = entries(reported.points, path + ".points", 8, (entry, key) => record(entry, key, ["anchorId", "pixels"]), 3);
      if (!sameWorkflowValue({ ...reported, points }, error)) invalid(path, "reprojection evidence differs from measured pixels");
    });
    return { camera, modelMeters, error };
  }, fit => fit.camera.refId, 1);
}

export function validateReplicationReferencePack(input: unknown): ReplicationReferencePack {
  const path = "pack";
  const head = record(input, path, ["mode", "references", "datum", "checklist", "overrides", "calibrations"]);
  const mode = choice(head.mode, "pack.mode", ["none", "style", "strict"]);
  if (mode === "none") {
    record(input, path, ["mode"]);
    return { mode };
  }
  const references = entries(head.references, "pack.references", referenceLimit, validateReplicationReference, 1);
  const byRef = uniqueBy(references, ref => ref.refId, "pack.references");
  const checklist = optionalEntries(head.checklist, "pack.checklist", replicationCheckLimit, readChecklistItem);
  const byCheck = uniqueBy(checklist, item => item.checkId, "pack.checklist");
  for (const item of checklist) {
    const { crop } = requireEntry(byRef, item.refId, "pack.checklist", `unknown reference ${item.refId}`);
    const box = item.refBox;
    if (crop && !panelAxes.every(axis => Math.max(box[axis], crop[axis]) <
        Math.min(box[axis] + box[panelSpans[axis]], crop[axis] + crop[panelSpans[axis]]))) {
      invalid("pack.checklist", `evidence for ${item.checkId} does not intersect the reference crop`);
    }
  }
  const overrides = optionalEntries(head.overrides, "pack.overrides", replicationCheckLimit, (input, path) => {
    const value = record(input, path, ["overrideId", "name", "reason", "checkId", "expected"]);
    const checkId = readId(value.checkId, `${path}.checkId`);
    const item = requireEntry(byCheck, checkId, path, `unknown checklist item ${checkId}`);
    const expected = readExpected(value.expected, `${path}.expected`);
    checkExpectation(item, expected, `${path}.expected`);
    return { overrideId: readId(value.overrideId, `${path}.overrideId`), name: label(value.name, `${path}.name`),
      reason: label(value.reason, `${path}.reason`, 1024), checkId, expected };
  });
  uniqueBy(overrides, override => override.overrideId, "pack.overrides");
  uniqueBy(overrides, override => override.checkId, "pack.overrides");
  if (mode === "strict") {
    if (!checklist.some(item => item.priority === "P0")) invalid("pack.checklist", "strict replication requires a P0 item");
    const datum = validateReplicationDatum(head.datum);
    const calibrations = readOptional(head.calibrations, "pack.calibrations", (raw, at) => readCalibrations(raw, at, byRef, datum));
    return { mode, references, datum, checklist, overrides, ...definedFields({ calibrations }) };
  }
  if (head.calibrations !== undefined) invalid("pack.calibrations", "calibration requires strict replication");
  return { mode, references, checklist, overrides, ...optionalFields(head, path, { datum: validateReplicationDatum }) };
}

export function validateReplicationCamera(input: unknown): ReplicationCamera {
  const value = record(input, "camera", ["refId", "eye", "target", "fov", "anchors", "referenceBaseline"]);
  const eye = readVector(value.eye, "camera.eye"), target = readVector(value.target, "camera.target");
  if (samePosition(eye, target)) invalid("camera", "eye and target coincide");
  const anchors = optionalEntries(value.anchors, "camera.anchors", 32, (input, path) => {
    const value = record(input, path, ["anchorId", "reference", "world"]);
    return { anchorId: readId(value.anchorId, `${path}.anchorId`),
      reference: readPoint(value.reference, `${path}.reference`), world: readVector(value.world, `${path}.world`) };
  });
  uniqueBy(anchors, anchor => anchor.anchorId, "camera.anchors");
  return { refId: readId(value.refId, "camera.refId"), eye, target, fov: finite(value.fov, "camera.fov", 1, 179),
    anchors, referenceBaseline: finite(value.referenceBaseline, "camera.referenceBaseline", 0, 1) };
}

export const readRoute = variantReader({
  none: {}, Human: {},
  Layout: { guideIds: (value: unknown, path: string) => readIds(value, path, 64, 1) },
  Build: { partIds: (value: unknown, path: string) => readIds(value, path, 1024, 1) },
});

export function readHashes(input: unknown, path: string): ReplicationHashes {
  const value = record(input, path, ["candidateHash", "packHash", "cameraHash", "checklistHash"]);
  return {
    candidateHash: readDigest(value.candidateHash, `${path}.candidateHash`), packHash: readDigest(value.packHash, `${path}.packHash`),
    cameraHash: readDigest(value.cameraHash, `${path}.cameraHash`), checklistHash: readDigest(value.checklistHash, `${path}.checklistHash`),
  };
}

export function validateReplicationReceipt(input: unknown): ReplicationReceipt {
  const path = "receipt";
  const value = record(input, path, ["version", "scopeId", "hashes", "items"]);
  integer(value.version, "receipt.version", 1, 1);
  const items = readUniqueEntries(value.items, "receipt.items", replicationCheckLimit, (input, path) => {
    const value = record(input, path, ["checkId", "expected", "observed", "refBox", "candBox", "candBoxSource", "verdict", "route"]);
    const candBox = validateReplicationBox(value.candBox, `${path}.candBox`);
    const provenance = optionalFields(value, path, {
      candBoxSource: (source, at) => choice(source, at, ["full-panel"] as const),
    });
    if (provenance.candBoxSource && (candBox.x !== 0 || candBox.y !== 0 || candBox.width !== 1 || candBox.height !== 1)) {
      invalid(`${path}.candBox`, "a full-panel fallback must cover the whole panel");
    }
    return { checkId: readId(value.checkId, `${path}.checkId`), expected: readExpected(value.expected, `${path}.expected`),
      observed: readObserved(value.observed, `${path}.observed`), refBox: validateReplicationBox(value.refBox, `${path}.refBox`),
      candBox, ...provenance,
      verdict: choice(value.verdict, `${path}.verdict`, verdicts), route: readRoute(value.route, `${path}.route`) };
  }, item => item.checkId, 1);
  return { version: 1, scopeId: readId(value.scopeId, "receipt.scopeId"), hashes: readHashes(value.hashes, "receipt.hashes"), items };
}

export function validateReplicationWaiver(input: unknown, path = "waiver"): ReplicationWaiver {
  const value = record(input, path, ["waiverId", "name", "reason", "checkId", "scopeId", "stage", "referenceDigest", "relatedPartsDigest",
    "layoutDigest", "approvedBy"]);
  const who = record(value.approvedBy, `${path}.approvedBy`, ["kind", "actorId"]);
  return {
    waiverId: readId(value.waiverId, `${path}.waiverId`), name: label(value.name, `${path}.name`),
    reason: label(value.reason, `${path}.reason`, 1024), checkId: readId(value.checkId, `${path}.checkId`),
    scopeId: readId(value.scopeId, `${path}.scopeId`), stage: choice(value.stage, `${path}.stage`, ["G1", "Check-2"]),
    referenceDigest: readDigest(value.referenceDigest, `${path}.referenceDigest`),
    relatedPartsDigest: readDigest(value.relatedPartsDigest, `${path}.relatedPartsDigest`),
    ...optionalFields(value, path, { layoutDigest: readDigest }),
    approvedBy: { kind: choice(who.kind, `${path}.approvedBy.kind`, ["human", "agent"]), actorId: readId(who.actorId, `${path}.approvedBy.actorId`) },
  };
}
