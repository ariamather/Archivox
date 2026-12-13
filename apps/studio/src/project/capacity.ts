import { addRecipeBudget, projectedRecipeSizes } from "./recipeCapacity.ts";
import type { ProjectBase, ProjectHead } from "../projectPersistenceProtocol.ts";
import type { SceneHistory, SceneOverlay, ScenePatch, ScenePart, WorkflowCandidate } from "../../../../packages/core/src/index.ts";
import { AIR, sceneHistoryAccess, type HistoryEdit } from "../../../../packages/core/src/sceneOverlay.ts";
import { capacityLimits } from "@voxel/workflow-kernel/programCapabilities";
import {
  archiveEntryBound, entryLimits, maxArchiveBytes, maxArchiveEntries, maxContainers, maxEntityBytes,
  maxHistoryBlockRows, maxHistoryBytes, maxHistorySteps, maxInflatedBytes, maxJsonDepth, maxParts, maxStateLength,
  measureProjectedManifest, normalizedRowBytes, preflightProjectedProject, zipEndBytes,
  ProjectArchiveBudgetError, ProjectHistoryBudgetError, type EntryName, type PortableRecipe, type PortableProject,
} from "../../../../packages/project-file/src/index.ts";

type Mode = "full" | "current";
type Size = PortableProject["size"];
type Status = "ok" | "warn" | "exceeded" | "unknown";
type Confidence = "exact" | "bound" | "unknown";
export interface CapacityMetric {
  metric: string;
  projected: number | null;
  limit: number;
  status: Status;
  confidence: Confidence;
  range?: { lower: number; upper?: number };
  reason: string;
}
const format = new Intl.NumberFormat("en-US");
function metric(name: string, value: number | undefined, limit: number, confidence: Confidence = "exact"): CapacityMetric {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    return { metric: name, projected: null, limit, status: "unknown", confidence: "unknown", reason: `Measure projected ${name}.` };
  }
  const excess = value - limit;
  const over = excess > 0;
  const status = over && confidence === "bound" ? "unknown" : over ? "exceeded" : "ok";
  const prefix = confidence === "bound" ? "At most " : "";
  const reason = prefix + format.format(value) + " " + name + (status === "exceeded"
    ? `, ${format.format(excess)} over the ${format.format(limit)} limit. Reduce ${name}.`
    : status === "unknown" ? ". Verify the projected archive with the v5 codec." : ` (limit ${format.format(limit)}).`);
  return { metric: name, projected: value, limit, status, confidence, reason,
    ...(confidence === "bound" && { range: { lower: 0, upper: value } }) };
}
function boundedMetric(name: string, lower: number | undefined, upper: number | undefined, limit: number) {
  if (!Number.isFinite(upper)) upper = undefined;
  if (lower === upper) return metric(name, upper, limit);
  if (lower !== undefined && lower > limit) return { ...metric(name, lower, limit), confidence: "bound" as const, range: { lower, upper },
    reason: `At least ${format.format(lower)} ${name}, ${format.format(lower - limit)} over the ${format.format(limit)} limit. Reduce ${name}.` };
  return { ...metric(name, upper, limit, "bound"), range: { lower: lower ?? 0, upper } };
}
function group(checks: CapacityMetric[]) {
  const decisive = checks.find(c => c.status === "exceeded") ?? checks.find(c => c.status === "unknown") ?? checks[0];
  const confidence = decisive.status === "ok" && checks.some(c => c.confidence === "bound") ? "bound" : decisive.confidence;
  return { ...decisive, confidence, checks };
}

type EntrySizes = Partial<Record<EntryName, number>>;
type ExactMeasurement = ReturnType<typeof preflightProjectedProject>;
export type Verification = { fits: true; measurement: ExactMeasurement } | { fits: false; reason: string; exceeded?: CapacityMetric[] };
export function measureProjectedPortability(project: PortableProject, mode: Mode): Verification {
  try {
    return { fits: true, measurement: preflightProjectedProject(project, mode) };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error instanceof ProjectArchiveBudgetError) {
      return { fits: false, reason: error.message, exceeded: [metric(error.metric, error.value, error.limit)] };
    }
    if (error instanceof ProjectHistoryBudgetError) {
      const names = { steps: "retained steps", blockRows: mode === "full" ? "retained v5 rows" : "live rows", historyBytes: "history.json bytes" };
      return { fits: false, reason: error.message, exceeded: error.exceeded.map(e => metric(names[e.kind], e.value, e.limit)) };
    }
    return { fits: false, reason: error.message };
  }
}
type VerificationRunner = (project: PortableProject, mode: Mode) => Verification | Promise<Verification>;
type AttachmentName = Exclude<EntryName, "history.json">;
/** Omitted optional entries are absent. IDs must change when the corresponding normalized
 * wire entry or its validation context changes (including manifest bounds, retained
 * recipe markers and full vs flattened workflow state).
 * head identifies the immutable base including its retained redo tip. History identifies
 * the normalized history entry, including any flattened recipe checkpoint.
 */
export interface ProjectionIdentity {
  head: string;
  history: string;
  entries: Partial<Record<AttachmentName, string>> & Record<"manifest.json" | "assets.json", string>;
}
export interface PortabilityCertificate {
  identity: ProjectionIdentity;
  mode: Mode;
  verification: Verification;
}
export async function verifyProjectedPortability(project: PortableProject, mode: Mode, identity: ProjectionIdentity,
  run: VerificationRunner = measureProjectedPortability): Promise<PortabilityCertificate> {
  const binding = structuredClone(identity);
  const verification = await run(project, mode);
  if (verification.fits) {
    const names = Object.keys(verification.measurement.entryBytes).filter(name => name !== "history.json");
    if (names.length !== Object.keys(binding.entries).length || names.some(name => !Object.hasOwn(binding.entries, name))) {
      throw new Error("Projected attachment identities differ from the verified v5 entries.");
    }
  }
  return { mode, identity: binding, verification };
}

export interface PayloadBudget {
  identity: ProjectionIdentity;
  /** Exact normalized byte counts, for entries already validated against their JSON structure limits. */
  entryBytes?: EntrySizes;
  unverifiedEntries?: AttachmentName[];
  structure?: Partial<Record<AttachmentName, { containers: number; depth: number }>>;
  certificate?: PortabilityCertificate;
}
export interface HistoryUsage {
  rows?: number;
  minimumRows?: number;
  steps?: number;
  bytes?: number;
  /** Optional conservative range when a projected history has not yet been normalized. */
  byteRange?: { lower: number; upper: number };
  needsValidation?: boolean;
  containersUpper?: number;
  payload?: PayloadBudget;
}
function sameProjection(identity: ProjectionIdentity, previous: ProjectionIdentity) {
  const names = Object.keys(identity.entries) as AttachmentName[];
  return previous.history === identity.history && names.length === Object.keys(previous.entries).length &&
    names.every(name => previous.entries[name] === identity.entries[name]);
}
function payloadChecks(usage: HistoryUsage, prior?: PortabilityCertificate) {
  const payload = usage.payload;
  const ids = payload?.identity.entries;
  const names = Object.keys(ids ?? {}) as AttachmentName[];
  const old = prior?.verification.fits ? prior.verification.measurement : undefined;
  const sameHistory = old && prior!.identity.history === payload!.identity.history;
  const measured = sameHistory ? old.entryBytes["history.json"] : usage.bytes;
  const lower = measured ?? usage.byteRange?.lower;
  const upper = measured ?? usage.byteRange?.upper;
  const historyCheck = boundedMetric("history.json bytes", lower, upper, maxHistoryBytes);
  const checks = [historyCheck];
  if (!sameHistory) checks.push(metric("history.json containers", usage.containersUpper, maxContainers, "bound"));
  const validated = sameHistory && prior!.identity.entries["manifest.json"] === ids!["manifest.json"];
  if (!validated && usage.needsValidation) checks.push(metric("projected v5 structure", undefined, 0));
  let inflated = upper ?? NaN;
  let minimumInflated = lower ?? 0;
  let packed = zipEndBytes + archiveEntryBound("history.json", inflated, sameHistory ? old.packedBytes["history.json"] : undefined);
  if (payload) checks.push(metric("ZIP entries", names.length + 1, maxArchiveEntries));
  for (const name of names) {
    const reuse = old && prior!.identity.entries[name] === ids![name];
    const bytes = reuse ? old.entryBytes[name] : payload?.entryBytes?.[name];
    checks.push(metric(name + " bytes", bytes, entryLimits[name]));
    if (!reuse && payload?.unverifiedEntries?.includes(name)) checks.push(metric(name + " structure", undefined, maxContainers));
    const structure = payload?.structure?.[name];
    if (structure) checks.push(metric(name + " containers", structure.containers, maxContainers), metric(name + " depth", structure.depth, maxJsonDepth));
    inflated += bytes ?? NaN;
    minimumInflated += bytes ?? 0;
    packed += archiveEntryBound(name, bytes ?? NaN, reuse ? old.packedBytes[name] : undefined);
  }
  checks.push(boundedMetric("inflated ZIP bytes", minimumInflated, payload ? inflated : undefined, maxInflatedBytes),
    metric("compressed ZIP bytes", payload ? packed : undefined, maxArchiveBytes, "bound"));
  return checks;
}
function portability(mode: Mode, history: HistoryUsage, live: number) {
  const full = mode === "full";
  const checks = [metric(full ? "retained v5 rows" : "live rows", full ? history.rows : live, maxHistoryBlockRows)];
  if (full) {
    checks.push(metric("retained steps", history.steps, maxHistorySteps));
    const minimum = Math.max(live, history.minimumRows ?? 0);
    if ((history.rows ?? 0) < minimum && minimum > maxHistoryBlockRows) {
      checks.push(boundedMetric("retained v5 rows", minimum, undefined, maxHistoryBlockRows));
    }
  }
  const payload = history.payload;
  const cert = payload?.certificate;
  const prior = cert && cert.mode === mode && cert.identity.head === payload!.identity.head ? cert : undefined;
  if (prior && sameProjection(payload!.identity, prior.identity)) {
    const proof = prior.verification;
    if (proof.fits) return group([...checks.filter(c => c.status !== "unknown"), metric("certified ZIP bytes", proof.measurement.archiveBytes, maxArchiveBytes)]);
    return group([...checks, ...(proof.exceeded ?? [{ ...metric("v5 codec rejection", 1, 0), reason: proof.reason }])]);
  }
  return group([...checks, ...payloadChecks(history, prior)]);
}
export interface CapacityInput {
  size: Size;
  expandable?: boolean;
  live: number;
  baseRows: number;
  changes: number;
  spans?: number;
  occupiedVolume?: number;
  entities?: number;
  full: HistoryUsage;
  current: HistoryUsage;
}
export function projectCapacity(input: CapacityInput) {
  const { live, size, baseRows, changes, spans, occupiedVolume, entities } = input;
  const { construction, inspection, stamp } = capacityLimits;
  const expansion = input.expandable ? [
    metric("longest plot axis", Math.max(size.width, size.height, size.length), construction.maxPlotAxis),
    metric("plot cells", size.width * size.height * size.length, construction.maxPlotCells),
  ] : [];
  const stampRows = metric("stamp live rows", live, stamp.maxLiveBlocks);
  if (live === 0) Object.assign(stampRows, { status: "exceeded", reason: "Place at least one block to freeze a stamp." });
  return {
    construction: group([metric("live blocks", live, construction.maxLiveBlocks), ...expansion]),
    inspection: group([metric("inspection snapshot rows", baseRows + changes, inspection.maxSnapshotRows),
      metric("inspection ownership spans", spans, inspection.maxOwnershipSpans)]),
    portableFull: portability("full", input.full, live),
    portableCurrent: portability("current", input.current, live),
    stamp: group([stampRows, metric("occupied bounding-box cells", occupiedVolume, stamp.maxOccupiedVolume),
      metric("stamp block entities", entities, stamp.maxBlockEntities)]),
  };
}
export type ProjectCapacity = ReturnType<typeof projectCapacity>;
type AdmissionKind = "allow" | "warn_current_only" | "block_unportable" | "allow_recovery" | "verify_required";
export interface PortabilityAdmission { decision: AdmissionKind; reason: string }
function interval(check: CapacityMetric) {
  return check.range ?? { lower: check.projected ?? 0, upper: check.projected };
}
function recovery(next: ProjectCapacity, previous: ProjectCapacity): PortabilityAdmission | undefined {
  if (previous.portableFull.status !== "exceeded" || previous.portableCurrent.status !== "exceeded") return;
  // Deletion appends an air row to full history. Compare overages of the current export.
  const old = new Map(previous.portableCurrent.checks.map(check => [check.metric, check]));
  let improved = false, couldImprove = false, couldWorsen = false;
  for (const check of next.portableCurrent.checks) {
    const before = old.get(check.metric);
    if (check.status !== "exceeded" && before?.status !== "exceeded") {
      if (check.status === "unknown") {
        couldWorsen = true;
        if (before?.status === "unknown") couldImprove ||= interval(check).lower < (interval(before).upper ?? Infinity);
      }
      continue;
    }
    if (!before) return;
    const prior = interval(before), after = interval(check);
    const afterUpper = after.upper ?? Infinity, priorUpper = prior.upper ?? Infinity;
    if (after.lower > priorUpper) return;
    couldWorsen ||= afterUpper > prior.lower;
    improved ||= afterUpper < prior.lower;
    couldImprove ||= after.lower < priorUpper;
  }
  if (improved && !couldWorsen) return { decision: "allow_recovery", reason: "This edit reduces an existing current-export overage." };
  if (couldImprove) return { decision: "verify_required", reason: "Verify whether this edit reduces the existing current-export overage." };
}
export function evaluatePortabilityAdmission(next: ProjectCapacity, previous?: ProjectCapacity): PortabilityAdmission {
  const { portableFull: full, portableCurrent: current } = next;
  if (full.status === "ok") return { decision: "allow", reason: full.reason };
  if (full.status === "exceeded" && current.status === "ok") return { decision: "warn_current_only",
    reason: `${full.reason} Choose current-only export explicitly to keep the current building without its history.` };
  const progress = previous && recovery(next, previous);
  if (progress) return progress;
  if (full.status === "exceeded" && current.status === "exceeded") return { decision: "block_unportable",
    reason: `Full export: ${full.reason} Current-only export: ${current.reason}` };
  return { decision: "verify_required", reason: "Verify the projected v5 payload before committing." };
}

type Row = Parameters<typeof normalizedRowBytes>[0];
type Cell = { before?: Row; after?: Row };
type Part = Readonly<Pick<ScenePart, "id" | "min" | "max" | "name">>;
type PartDelta = { id: string; before?: Part; after?: Part };
type Edit = { cells: Iterable<Cell>; parts: Iterable<PartDelta>; meta?: { marker?: string }; workflow?: unknown };

const utf8 = new TextEncoder();
const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;
// Each sum includes one trailing comma per item. The enclosing array supplies the
// brackets, and removes the final comma only for nonempty lists.
const contents = (sum: number) => Math.max(0, sum - 1);
const field = (key: string, sum: number) => sum ? key.length + 6 + contents(sum) : 0;
const item = (value: unknown) => value === undefined ? 0 : jsonBytes(value) + 1;
const rowItem = (row?: Row) => row === undefined ? 0 : normalizedRowBytes(row) + 1;
const entityCount = (row?: Row) => Number(row?.entity !== undefined);
const spanCount = (ownership: readonly { spans: readonly unknown[] }[]) => ownership.reduce((sum, p) => sum + p.spans.length, 0);

interface Prefix {
  version: number;
  live: number;
  liveBytes: number;
  entities: number;
  liveParts: number;
  rows: number;
  editBytes: number;
  rowContainers: number;
  partEdits: number;
  metadata: number;
  workflowEdits: number;
  partChanges: number;
  partCount: number;
  invalidRows: number;
  invalidLive: number;
  minCoordinate: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  currentWorkflow: number;
  spans: number;
  marker?: string;
}
type Extent = Pick<Prefix, "minCoordinate" | "maxX" | "maxY" | "maxZ">;
function includePoint(extent: Extent, { x, y, z }: Pick<Row, "x" | "y" | "z">) {
  extent.minCoordinate = Math.min(extent.minCoordinate, x, y, z);
  extent.maxX = Math.max(extent.maxX, x);
  extent.maxY = Math.max(extent.maxY, y);
  extent.maxZ = Math.max(extent.maxZ, z);
}
function invalidRow(row?: Row) {
  return Number(!!row && (row.state.length > maxStateLength || (row.entity?.length ?? 0) > maxEntityBytes));
}
function invalidPart(part?: Part) {
  return Number(!!part && (part.id.includes("\0") || part.name.includes("\0")));
}
function includePart(prefix: Prefix, part: Part) {
  includePoint(prefix, part.min);
  includePoint(prefix, part.max);
}
function extend(parent: Prefix, edit: Edit): Prefix {
  const next = { ...parent, version: parent.version + 1 };
  let rows = 0;
  for (const { before, after } of edit.cells) {
    const written = after ?? { ...before!, state: AIR, entity: undefined };
    const encoded = rowItem(written);
    rows += encoded;
    includePoint(next, written);
    next.invalidLive += invalidRow(after) - invalidRow(before);
    next.invalidRows += invalidRow(after);
    next.rows++;
    next.rowContainers += 1 + entityCount(after);
    next.live += Number(!!after) - Number(!!before);
    next.liveBytes += (after ? encoded : 0) - rowItem(before);
    next.entities += entityCount(after) - entityCount(before);
  }
  next.editBytes += 3 + contents(rows);
  let parts = 0;
  for (const { id, before, after } of edit.parts) {
    next.partChanges++;
    next.partCount += Number(!!after) - Number(!!before);
    next.invalidLive += invalidPart(after) - invalidPart(before);
    next.invalidRows += invalidPart(after);
    if (after) includePart(next, after);
    next.liveParts += item(after) - item(before);
    parts += item(after ?? { id, removed: true });
  }
  const at = parent.version;
  if (parts) next.partEdits += item({ at, changes: [] }) + contents(parts);
  if (edit.meta) next.metadata += item({ at, meta: edit.meta });
  if (edit.meta?.marker?.startsWith("program-")) next.marker = edit.meta.marker;
  if (edit.workflow) {
    const state = edit.workflow as { ownership: { spans: unknown[] }[] };
    next.spans = spanCount(state.ownership);
    next.currentWorkflow = jsonBytes(state);
    next.workflowEdits += item({ at, state: null }) - 4 + next.currentWorkflow;
  }
  return next;
}
function retainedEdit(edit: HistoryEdit): Edit {
  return { cells: edit.blocks.values(), parts: (function* () {
    for (const [id, delta] of edit.parts) yield { id, ...delta };
  })(), meta: edit.meta, workflow: edit.workflow?.after };
}

const axes = ["x", "y", "z"] as const;
class OccupiedBounds {
  range = { x: { low: Infinity, high: -Infinity }, y: { low: Infinity, high: -Infinity }, z: { low: Infinity, high: -Infinity } };
  counts = { x: new Map<number, number>(), y: new Map<number, number>(), z: new Map<number, number>() };
  add(row: Row, delta: number) {
    for (const axis of axes) {
      const counts = this.counts[axis], coordinate = row[axis];
      const n = (counts.get(coordinate) ?? 0) + delta;
      if (n) counts.set(coordinate, n);
      else counts.delete(coordinate);
      const range = this.range[axis];
      if (n && (range.low !== Infinity || counts.size === 1)) {
        range.low = Math.min(range.low, coordinate);
        range.high = Math.max(range.high, coordinate);
      } else if (!n && (coordinate === range.low || coordinate === range.high)) {
        range.low = Infinity;
        range.high = -Infinity;
      }
    }
  }
  update(cells: Iterable<Cell>, direction: number) {
    for (const { before, after } of cells) {
      const net = Number(!!after) - Number(!!before);
      if (net) this.add((after ?? before)!, net * direction);
    }
  }
  volume() {
    let volume = 1;
    for (const axis of axes) {
      const range = this.range[axis];
      if (range.low === Infinity) {
        for (const n of this.counts[axis].keys()) {
          range.low = Math.min(range.low, n);
          range.high = Math.max(range.high, n);
        }
      }
      volume *= Math.max(0, range.high - range.low + 1);
    }
    return volume;
  }
}
interface Frame { prefix: Prefix; parent?: Frame; cells?: () => Iterable<Cell>; marker?: string }
const draftHeads = new WeakMap<ScenePatch["to"], { history: SceneHistory; confirmedRevision: number; cursor: Frame; tip: Frame }>();
function atVersion(frame: Frame, version: number) {
  while (frame.prefix.version > version) frame = frame.parent!;
  return frame;
}
function optionalStateBytes(base: number, edits: number) {
  if (!base && !edits) return 0;
  return 2 + (base ? '"baseWorkflow":'.length + base : 0) + Number(!!base && !!edits) +
    (edits ? '"workflowEdits":[]'.length + contents(edits) : 0);
}
function historyEnvelope(cursor: number, revision: number) {
  return jsonBytes({ formatVersion: 1, cursor, revision, base: [], edits: [] });
}
function visitPath(from: Frame, to: Frame, visit: (frame: Frame, direction: number) => void) {
  const forward: Frame[] = [];
  while (from !== to) {
    if (from.prefix.version >= to.prefix.version) {
      visit(from, -1);
      from = from.parent!;
    } else {
      forward.push(to);
      to = to.parent!;
    }
  }
  for (const frame of forward.reverse()) visit(frame, 1);
}
function capacityBase(history: SceneHistory, base: ProjectBase | undefined, addRow: (row: Row | undefined, direction: number) => void,
  addPart: (part: Part | undefined, direction: number) => void) {
  if (base) {
    for (const row of base.blocks) addRow(row, 1);
    for (const part of base.parts) addPart(part, 1);
    return base.workflow;
  }
  const access = history[sceneHistoryAccess]();
  for (const [, row] of access.blocks()) addRow(row, 1);
  for (const [, part] of access.parts()) addPart(part, 1);
  let workflow = access.workflow();
  for (let version = history.version; version > 0; version--) {
    const edit = access.editAt(version);
    for (const { before, after } of edit.blocks.values()) { addRow(after, -1); addRow(before, 1); }
    for (const { before, after } of edit.parts.values()) { addPart(after, -1); addPart(before, 1); }
    if (edit.workflow) workflow = edit.workflow.before;
  }
  return workflow;
}

/** One base scan per opened history. Frames follow immutable edit identity, so moving the
 * cursor preserves redo and a new child of an older frame cannot inherit its discarded suffix.
 */
class OpenLineage {
  readonly root: Frame;
  readonly frames = new WeakMap<HistoryEdit, Frame>();
  readonly bounds = new OccupiedBounds();
  cursor: Frame;
  tip: Frame;
  readonly markers = new Map<string, number>();
  markerSetVersion = {};
  constructor(history: SceneHistory, base?: ProjectBase) {
    const prefix: Prefix = { version: 0, live: 0, rows: 0, liveBytes: 0, entities: 0, liveParts: 0,
      rowContainers: 0, editBytes: 0, metadata: 0, partEdits: 0, workflowEdits: 0, currentWorkflow: 0, spans: 0,
      partChanges: 0, partCount: 0, minCoordinate: 0, maxX: 0, maxY: 0, maxZ: 0, invalidRows: 0, invalidLive: 0 };
    const addRow = (row: Row | undefined, direction: number) => {
      if (!row) return;
      prefix.live += direction;
      prefix.liveBytes += direction * rowItem(row);
      prefix.entities += direction * entityCount(row);
      prefix.invalidLive += direction * invalidRow(row);
      includePoint(prefix, row);
      this.bounds.add(row, direction);
    };
    const addPart = (part: Part | undefined, direction: number) => {
      if (!part) return;
      prefix.partCount += direction;
      prefix.liveParts += direction * item(part);
      prefix.invalidLive += direction * invalidPart(part);
      includePart(prefix, part);
    };
    const workflow = capacityBase(history, base, addRow, addPart);
    prefix.rows = prefix.live;
    prefix.rowContainers = prefix.live + prefix.entities;
    prefix.invalidRows += prefix.invalidLive;
    prefix.spans = spanCount(workflow.ownership);
    if (workflow.guides.length || workflow.ownership.length || workflow.macro || workflow.interior || workflow.shellLock || workflow.scopeLock) {
      prefix.currentWorkflow = jsonBytes(workflow);
    }
    this.root = this.cursor = this.tip = { prefix };
  }
  frame(history: SceneHistory, version: number) {
    const { editAt } = history[sceneHistoryAccess]();
    let frame = this.root;
    const missing = [];
    while (version) {
      const edit = editAt(version--);
      const known = this.frames.get(edit);
      if (known) { frame = known; break; }
      missing.push(edit);
    }
    for (const edit of missing.reverse()) {
      frame = { prefix: extend(frame.prefix, retainedEdit(edit)), parent: frame,
        cells: () => edit.blocks.values(), marker: edit.meta?.marker };
      this.frames.set(edit, frame);
    }
    return frame;
  }
  moveBounds(target: Frame) {
    visitPath(this.cursor, target, (frame, direction) => this.bounds.update(frame.cells!(), direction));
    this.cursor = target;
  }
  selectTip(tip: Frame) {
    visitPath(this.tip, tip, (frame, direction) => {
      const marker = frame.marker;
      if (!marker?.startsWith("program-")) return;
      const count = (this.markers.get(marker) ?? 0) + direction;
      this.markerSetVersion = {};
      if (count) this.markers.set(marker, count);
      else this.markers.delete(marker);
    });
    this.tip = tip;
  }
  project(history: SceneHistory, patch?: ScenePatch, overlay?: SceneOverlay) {
    // Successive patches from a single overlay share the same immutable head object.
    const draft = patch && draftHeads.get(patch.from);
    // After a FIFO receipt the overlay itself can attest that its pending tail is still attached.
    const attached = draft ? draft.history === history && (draft.confirmedRevision === history.revision ||
      overlay && (overlay.head === patch!.to || overlay.nextPending === patch))
      : !patch || (patch.from.revision === history.revision && patch.from.cursor === history.version &&
        patch.from.latestVersion === history.latestVersion && patch.from.blockRevision === history.blockRevision);
    if (!attached) {
      throw new Error("Rebase the capacity projection onto its confirmed head.");
    }
    const parent = draft?.cursor ?? this.frame(history, history.version);
    let cursor = parent, tip;
    if (patch?.kind === "append") {
      const { cells, parts, edit } = patch;
      cursor = tip = { prefix: extend(parent.prefix, { cells, parts, meta: edit.meta, workflow: edit.workflow }),
        parent, cells: () => cells, marker: edit.meta?.marker };
    } else {
      tip = draft?.tip ?? this.frame(history, history.latestVersion);
      if (patch) cursor = draft ? atVersion(patch.to.cursor <= parent.prefix.version ? parent : tip, patch.to.cursor)
        : this.frame(history, patch.to.cursor);
    }
    if (patch) draftHeads.set(patch.to, { history, cursor, tip, confirmedRevision: history.revision });
    this.moveBounds(cursor);
    this.selectTip(tip);
    return { current: cursor.prefix, full: tip.prefix, baseRows: parent.prefix.live };
  }
}
const lineages = new WeakMap<SceneHistory, OpenLineage>();
export function initializeOpenedCapacity(history: SceneHistory, base: ProjectBase) {
  const lineage = new OpenLineage(history, base);
  lineage.project(history);
  lineages.set(history, lineage);
}
function openedLineage(history: SceneHistory) {
  let lineage = lineages.get(history);
  if (!lineage) {
    lineage = new OpenLineage(history);
    lineages.set(history, lineage);
  }
  return lineage;
}
export interface SceneCapacityOptions {
  /** Supply the staging overlay to continue a queued prefix across its own FIFO confirmations. */
  overlay?: SceneOverlay;
  size: Size;
  expandable?: boolean;
  /** Recipe markers that survive in the portable payload of this projection. */
  recipes?: Pick<ReadonlySet<string>, "has">;
  payload?: Partial<Record<Mode, PayloadBudget>>;
}
export function sceneProjection(history: SceneHistory, patch: ScenePatch | undefined, options: SceneCapacityOptions) {
  const lineage = openedLineage(history);
  const { full, current, baseRows } = lineage.project(history, patch, options.overlay);
  const base = lineage.root.prefix;
  const head = patch?.to ?? history.head;
  const occupiedVolume = lineage.bounds.volume();
  const recipe = current.marker && options.recipes?.has(current.marker);
  const marker = recipe ? item({ at: 0, meta: { marker: current.marker } }) : 0;
  const checkpoint = Number(!!recipe);
  const fullSide = field("baseParts", base.liveParts) + field("partEdits", full.partEdits) + field("entryMeta", full.metadata);
  const currentSide = field("baseParts", current.liveParts) + field("entryMeta", marker);
  const fullBytes = historyEnvelope(head.cursor, head.revision) + contents(base.liveBytes) + contents(full.editBytes) + fullSide;
  const currentBytes = historyEnvelope(checkpoint, checkpoint) + contents(current.liveBytes) + 2 * checkpoint + currentSide;
  const { size } = options;
  const outside = (p: Prefix) => p.minCoordinate < 0 || p.maxX >= size.width || p.maxY >= size.height || p.maxZ >= size.length;
  const input = { size, expandable: options.expandable, live: current.live, baseRows, changes: patch?.cells.length ?? 0,
    occupiedVolume, entities: current.entities, spans: current.spans,
    full: { rows: full.rows, steps: full.version, bytes: fullBytes,
      needsValidation: outside(full) || full.invalidRows > 0 || base.partCount > maxParts || full.partChanges > maxParts,
      containersUpper: 3 + full.version + full.rowContainers + Math.floor(fullSide / 2), payload: options.payload?.full },
    current: { rows: current.live, steps: checkpoint, bytes: current.marker && !options.recipes ? undefined : currentBytes,
      needsValidation: outside(current) || current.invalidLive > 0 || current.partCount > maxParts,
      containersUpper: 3 + checkpoint + current.live + current.entities + Math.floor(currentSide / 2), payload: options.payload?.current } };
  const retainsRecipe = (marker: string) => lineage.markers.has(marker);
  return { input, retainsRecipe, markerSetVersion: lineage.markerSetVersion, currentMarker: current.marker, workflowBytes: {
    full: optionalStateBytes(base.currentWorkflow, full.workflowEdits), current: optionalStateBytes(current.currentWorkflow, 0) } };
}

export function projectSceneCapacity(history: SceneHistory, patch: ScenePatch | undefined, options: SceneCapacityOptions) {
  const projected = sceneProjection(history, patch, options);
  return { ...projected, report: projectCapacity(projected.input) };
}

export function selectedLineageUsage(history: SceneHistory) {
  const { rows, version: steps } = openedLineage(history).frame(history, history.version).prefix;
  return { rows, steps };
}

export function candidateCapacity(baseRows: number, size: Size, candidate: WorkflowCandidate,
  selected: Pick<HistoryUsage, "rows" | "steps"> = {}) {
  const live = baseRows + candidate.summary.added - candidate.summary.removed;
  const changes = candidate.changes.length;
  const report = projectCapacity({ size, live, baseRows, changes, spans: spanCount(candidate.ownership),
    full: { minimumRows: baseRows + changes, rows: selected.rows === undefined ? undefined : selected.rows + changes,
      steps: selected.steps === undefined ? undefined : selected.steps + 1 }, current: {} });
  return { live, inspection: report.inspection.reason, portableFull: report.portableFull.reason, portableCurrent: report.portableCurrent.reason };
}

export function previewMeasurement<T>(measure: () => T): T | undefined {
  try { return measure(); }
  catch (error) {
    // A legacy payload may fail a v5 normalizer. Keep preview/recovery available;
    // admission needs an exact result for the proposed export in this case.
    if (!(error instanceof Error)) throw error;
    return undefined;
  }
}

export function programPreviewCapacity(head: ProjectHead, history: SceneHistory, patch: ScenePatch | undefined, size: Size,
  previewId: string, saved: ReadonlyMap<string, PortableRecipe>, staged?: readonly PortableRecipe[],
  certificates?: Partial<Record<Mode, PortabilityCertificate>>) {
  const records = staged ?? [...saved.values()];
  const markers = new Set(records.map(record => record.marker));
  const { input, currentMarker, workflowBytes, retainsRecipe } = sceneProjection(history, patch, { size, expandable: head.summary.expandable, recipes: markers });
  const base = JSON.stringify([head.id, head.baseId, head.generation, head.headEditId, head.latestEditId]);
  const recipeTotals = projectedRecipeSizes(history, head, size, saved, records, retainsRecipe, currentMarker);
  const sourceRevision = head.generation + Number(!!patch);
  const manifest = { ...head.summary, size, sourceProjectId: head.id, sourceRevision };
  const manifestBytes = previewMeasurement(() => measureProjectedManifest(manifest, !!head.sourceId));
  for (const mode of ["full", "current"] as const) {
    const recipes = recipeTotals[mode];
    const entries: ProjectionIdentity["entries"] = { "manifest.json": previewId, "assets.json": head.assetsId ?? "[]" };
    const entryBytes: EntrySizes = { "manifest.json": manifestBytes };
    if (!head.assetsId) entryBytes["assets.json"] = 2;
    if (head.sourceId) entries[`source.${head.summary.sourceFormat ?? "schem"}`] = head.sourceId;
    if (head.inspectionId) entries["inspection.json"] = head.inspectionId;
    if (head.referenceAssetsId) entries["references.json"] = head.referenceAssetsId;
    if (workflowBytes[mode]) {
      // A program edit preserves the cursor's workflow state. Branching only changes
      // which workflow edits are retained by full history.
      const tip = mode === "full" && !patch ? head.latestEditId : head.headEditId;
      entries["workflow.json"] = JSON.stringify([head.baseId, tip, mode]);
      entryBytes["workflow.json"] = workflowBytes[mode];
    }
    const usage: HistoryUsage = input[mode];
    usage.payload = { identity: { head: base, history: previewId, entries }, entryBytes,
      certificate: certificates?.[mode], unverifiedEntries: ["workflow.json"] };
    addRecipeBudget(usage.payload, recipes, previewId);
  }
  return projectCapacity(input);
}
