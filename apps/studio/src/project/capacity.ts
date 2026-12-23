import type { ProjectHead, ProjectBase, ActiveWorkflowState } from "../projectPersistenceProtocol.ts";
import type {
  SceneHistory, SceneOverlay, ScenePageRoot, ScenePatch, WorkflowCandidate,
} from "../../../../packages/core/src/index.ts";
import type { HistoryStep } from "../../../../packages/core/src/historySteps.ts";
import { sceneHistoryAccess } from "../../../../packages/core/src/sceneOverlay.ts";
import { capacityLimits } from "@voxel/workflow-kernel/programCapabilities";
import type { PortableProject, PortableRecipe } from "../../../../packages/project-file/src/index.ts";
import type { FileReceipt, ProjectWriteMode } from "../../../../packages/project-file/src/v6Project.ts";
import type { Hash } from "../../../../packages/project-file/src/v6Records.ts";
import type { FileLimits } from "../../../../packages/project-file/src/v6Container.ts";
import type { ProjectHead as ProjectRecordHead, StagedStats, LocalDecision, MutationRef } from "../projectStore/records.ts";
import { checkLocal } from "../projectStore/commit.ts";


type Size = PortableProject["size"];

export interface CapacityMetric {
  metric: string;
  projected: number | null;
  limit: number;
  status: "ok" | "exceeded" | "unknown";
  confidence: "exact" | "unknown";
  reason: string;
}

const format = new Intl.NumberFormat("en-US");
function metric(name: string, value: number | undefined, limit: number): CapacityMetric {
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    return { metric: name, projected: null, limit, status: "unknown", confidence: "unknown", reason: `Measure projected ${name}.` };
  }
  const over = value > limit;
  const reason = format.format(value) + " " + name + (over
    ? `, ${format.format(value - limit)} over the ${format.format(limit)} limit. Reduce ${name}.`
    : ` (limit ${format.format(limit)}).`);
  return { metric: name, projected: value, limit, status: over ? "exceeded" : "ok", confidence: "exact", reason };
}

function group(checks: CapacityMetric[]) {
  const decisive = checks.find(check => check.status === "exceeded") ?? checks.find(check => check.status === "unknown") ?? checks[0];
  return { ...decisive, checks };
}

export interface HistoryUsage {
  rows?: number;
  steps?: number;
}

interface ToolCapacityInput {
  size: Size;
  expandable?: boolean;
  live: number;
  baseRows: number;
  changes: number;
  /** Verified geometry count for an inspection that uses an overlay page root. */
  inspectionRows?: number;
  spans?: number;
  occupiedVolume?: number;
  entities?: number;
}

/** Existing tool budgets from bounded caller facts. Local write admission uses verified staged records. */
export function projectToolCapacity(input: ToolCapacityInput) {
  const { live, baseRows, changes, inspectionRows, spans, occupiedVolume, entities } = input;
  const { construction, inspection, stamp } = capacityLimits;
  const stampRows = metric("stamp live rows", live, stamp.maxLiveBlocks);
  if (live === 0) Object.assign(stampRows, { status: "exceeded", reason: "Place at least one block to freeze a stamp." });
  return {
    construction: group([metric("live blocks", live, construction.maxLiveBlocks)]),
    inspection: group([metric("inspection snapshot rows", inspectionRows ?? baseRows + changes, inspection.maxSnapshotRows),
      metric("inspection ownership spans", spans, inspection.maxOwnershipSpans)]),
    stamp: group([stampRows, metric("occupied bounding-box cells", occupiedVolume, stamp.maxOccupiedVolume),
      metric("stamp block entities", entities, stamp.maxBlockEntities)]),
  };
}

interface CapacityInput extends ToolCapacityInput {
  // The still-mounted candidate reader supplies legacy counters. Its tool budgets use the selected page root.
  full?: HistoryUsage;
  current?: HistoryUsage;
}

export function projectCapacity(input: CapacityInput) {
  return { ...projectToolCapacity(input), ...unmeasuredProjectCapacity };
}

export type ProjectCapacity = ReturnType<typeof projectCapacity>;

type Ownership = readonly { spans: readonly unknown[] }[];
const spanCounts = new WeakMap<Ownership, number>();
function spanCount(ownership: Ownership) {
  let count = spanCounts.get(ownership);
  if (count === undefined) {
    count = ownership.reduce((sum, part) => sum + part.spans.length, 0);
    spanCounts.set(ownership, count);
  }
  return count;
}

type DraftFacts = {
  history: SceneHistory;
  confirmedRevision: number;
  root: ScenePageRoot;
  spans: number;
};
const draftFacts = new WeakMap<ScenePatch["to"], DraftFacts>();

export interface SceneCapacityOptions {
  overlay?: SceneOverlay;
  size: Size;
  expandable?: boolean;
}

function projectToolScene(history: SceneHistory, patch: ScenePatch | undefined, overlay: SceneOverlay | undefined) {
  const point = history[sceneHistoryAccess]().point();
  if (!patch) return { root: point.root, baseRows: point.root.blockCount, spans: spanCount(point.metadata.workflow.ownership) };

  const draft = draftFacts.get(patch.from);
  const atDraft = overlay?.head === patch.to;
  const attachedDraft = atDraft || overlay?.nextPending === patch;
  const attached = draft ? draft.history === history && (draft.confirmedRevision === history.revision || attachedDraft)
    : patch.from.revision === history.revision && patch.from.cursor === history.version &&
      patch.from.latestVersion === history.latestVersion && patch.from.blockRevision === history.blockRevision;
  if (!attached) throw new Error("Rebase the capacity projection onto its confirmed head.");
  const before = draft?.root ?? point.root;
  const token = { ...before.token, cursor: patch.to.cursor, draftRevision: patch.to.revision, blockRevision: patch.to.blockRevision };
  if (!atDraft && history.isColdBacked && patch.kind === "move") throw new Error("A cold preview requires its prepared overlay.");
  const root = atDraft ? overlay.capture(token) : before.applyPatch(patch, token);
  const spans = patch.workflow ? spanCount(patch.workflow.after.ownership)
    : draft?.spans ?? spanCount(point.metadata.workflow.ownership);
  draftFacts.set(patch.to, { history, confirmedRevision: history.revision, root, spans });
  return { root, spans, baseRows: before.blockCount };
}

/** Read tool counts from the current or staged page root and the changed records. */
export function sceneProjection(history: SceneHistory, patch: ScenePatch | undefined, options: SceneCapacityOptions) {
  const { root, spans, baseRows } = projectToolScene(history, patch, options.overlay);
  const b = root.bounds;
  const occupiedVolume = b ? (b.maxX - b.minX + 1) * (b.maxY - b.minY + 1) * (b.maxZ - b.minZ + 1) : 0;
  return { input: { size: options.size, expandable: options.expandable, live: root.blockCount, baseRows,
    changes: patch?.cells.length ?? 0, spans, occupiedVolume, entities: root.blockCount === 0 ? 0 : undefined } };
}

export function projectSceneCapacity(history: SceneHistory, patch: ScenePatch | undefined, options: SceneCapacityOptions) {
  const projection = sceneProjection(history, patch, options);
  return { ...projection, report: projectCapacity(projection.input) };
}

// Compatibility for the v2 confirmed-reader publication. Count selected rows using cached
// immutable step identities. The v3 reader publishes its own facts and never calls this.
const selectedRows = new WeakMap<HistoryStep, number>();
const baseRowsByHistory = new WeakMap<SceneHistory, number>();

export function initializeOpenedCapacity(history: SceneHistory, base: ProjectBase) {
  baseRowsByHistory.set(history, base.blocks.length);
}

export function selectedLineageUsage(history: SceneHistory) {
  const { stepAt } = history[sceneHistoryAccess]();
  const steps = history.version;
  let extra = 0;
  const missing = [];
  for (let version = steps; version > 0; version--) {
    const step = stepAt(version);
    const cached = selectedRows.get(step);
    if (cached !== undefined) { extra = cached; break; }
    missing.push(step);
  }
  for (const step of missing.reverse()) {
    // Occupancy already counts net additions. Retained rows also include replacements and deletions.
    extra += step.blockCount - step.added + step.removed;
    selectedRows.set(step, extra);
  }
  return { rows: (steps === 0 ? baseRowsByHistory.get(history) ?? history.blockCount : history.blockCount) + extra, steps };
}

export function candidateCapacity(baseRows: number, size: Size, candidate: WorkflowCandidate, _selected?: HistoryUsage) {
  const live = baseRows + candidate.summary.added - candidate.summary.removed;
  const report = projectCapacity({ size, live, baseRows, changes: candidate.changes.length, spans: spanCount(candidate.ownership) });
  return { live, inspection: report.inspection.reason, portableFull: report.portableFull.reason, portableCurrent: report.portableCurrent.reason };
}

export function programPreviewCapacity(head: ProjectHead, history: SceneHistory, patch: ScenePatch | undefined, size: Size,
  _previewId: string, _saved: ReadonlyMap<string, PortableRecipe>, _staged?: readonly PortableRecipe[]) {
  return projectSceneCapacity(history, patch, { size, expandable: head.summary.expandable }).report;
}

/** The asset editor still requires a flat block list. Opening a paged blueprint does not. */
export function canImportBlueprintAsset(root: ScenePageRoot) {
  return root.blockCount > 0 && root.blockCount <= capacityLimits.construction.maxLiveBlocks;
}

type Unmeasured = Readonly<{ status: "unknown"; confidence: "unknown"; reason: string; measurements: null }>;

export type ExportCapacity<T> = Unmeasured |
  Readonly<{ status: "ok" | "warn"; confidence: "exact"; reason: string; measurements: Readonly<T> }> |
  Readonly<{ status: "blocked"; confidence: "unknown"; reason: string; measurements: null }>;

export type PortableCapacityMeasurements = Readonly<{
  sourceRevision: number; byteLength: number; sha256: FileReceipt["sha256"]; omissions: FileReceipt["omissions"];
}>;

export type PortableCapacityProbe<Mode extends ProjectWriteMode> = ExportCapacity<PortableCapacityMeasurements> &
  Readonly<{ mode: Mode; manifestHash: Hash; limitBytes: number; limits: FileLimits; cursorRecipeMarker?: string | null }>;

type LocalMeasurements = StagedStats & Readonly<{ requiredBytes: number }>;

type CheckedLocalCapacity = Readonly<{
  status: "ok" | "blocked" | "unknown"; confidence: "exact" | "unknown"; reason: string;
  measurements: LocalMeasurements | null; decision: LocalDecision;
}>;

export type LiveProjectCapacity = Readonly<{
  local: (Unmeasured & { readonly decision: null }) | CheckedLocalCapacity;
  portableFull: Unmeasured | PortableCapacityProbe<"full">; portableCurrent: Unmeasured | PortableCapacityProbe<"current">;
  blueprint: Unmeasured;
}>;

function unmeasured(reason: string): Unmeasured {
  return Object.freeze({ status: "unknown", confidence: "unknown", measurements: null, reason });
}

export const unmeasuredProjectCapacity: LiveProjectCapacity = Object.freeze({
  local: Object.freeze({ ...unmeasured("Local admission needs verified staged measurements."), decision: null }),
  portableFull: unmeasured("Request a full project export check."),
  portableCurrent: unmeasured("Request a current-only project export check."),
  blueprint: unmeasured("Choose a blueprint format to check its capacity."),
});

/** The store makes the final space decision if the platform cannot estimate available storage. */
export function checkLiveProjectCapacity(head: ProjectRecordHead | null, mutation: MutationRef, stats: StagedStats,
  guard: Readonly<ActiveWorkflowState> | null): LiveProjectCapacity & { readonly local: CheckedLocalCapacity } {
  const decision = Object.freeze(checkLocal(head, mutation, stats, guard));
  const { addedBytes, indexBytes, temporaryBytes, availableBytes } = stats;
  const requiredBytes = addedBytes + indexBytes + temporaryBytes;
  const invalid = !decision.ok && decision.code !== "LOCAL_SPACE";
  const unknown = decision.ok && availableBytes === null;
  const local: CheckedLocalCapacity = {
    decision, status: !decision.ok ? "blocked" : unknown ? "unknown" : "ok", confidence: unknown ? "unknown" : "exact",
    measurements: invalid ? null : Object.freeze({ ...stats, requiredBytes }),
    reason: invalid ? `Local project admission failed (${decision.metric}).` : unknown
      ? "Available local storage is unknown. The store will check space when it writes."
      : `The local write needs ${requiredBytes} bytes and has ${availableBytes} bytes available.`,
  };
  return Object.freeze({ ...unmeasuredProjectCapacity, local: Object.freeze(local) });
}
