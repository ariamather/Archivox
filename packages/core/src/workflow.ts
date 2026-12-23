import type { Position, PartBox } from "./parts.ts";
import type { SceneBlock } from "./index.ts";
import type { WorkflowGraph } from "./workflowGraph.ts";
import type { FirstClassWorkflowTemplate } from "./workflowTemplates.ts";
import type { WorkflowArtifactMap, WorkflowInstanceId } from "./workflowModules/types.ts";
import type { ReplicationReferencePack, WorkflowReplicationState } from "./workflowReplicationTypes.ts";
import type { ShellConflictDiff, ShellDiffApproval, ShellSource } from "./workflowShellConflict.ts";

import type { InspectionLevel, InspectionRule, WorkflowAssessment, WorkflowWaiverReceipt } from "./workflowAssessment.ts";

export * from "./workflowAssessment.ts";
export * from "./workflowShellConflict.ts";
export { workflowReferenceFor, workflowReferenceNode, workflowArtifactsFor, workflowReceiptsFor } from "./workflowRunProjection.ts";

export type WorkflowNodeStatus = "ready" | "running" | "awaiting_review" | "succeeded" | "stale" | "failed";
export type WorkflowEngine = "scoped_v2";
export type WorkflowNodeId = WorkflowInstanceId;
export type WorkflowLayoutNode = WorkflowInstanceId;
export type WorkflowBuildNode = WorkflowInstanceId;
export type WorkflowCommitNode = WorkflowInstanceId;
export type WorkflowRole = "reference" | "plan" | "layout" | "build" | "commit";
export type WorkflowPreset = "standard" | "exterior" | "create_workshop" | "replication";
export type WorkflowScopeId = string;
export { workflowArtifactForNode, workflowRootScope, workflowRunScope, type WorkflowProjectionContext, type WorkflowProjectionRun } from "./workflowRunArtifacts.ts";
export type WorkflowFront = "+x" | "-x" | "+z" | "-z";
export type WorkflowSize = { width: number; height: number; length: number };
export const defaultWorkflowMaxRetries = 12;
export const maxWorkflowRetries = 50;

export interface SemanticPlan {
  brief: string;
  style: string;
  components: string[];
  roles: string[];
}

export interface RolePaletteBinding {
  catalogHash: string;
  roles: { roleId: string; state: string; writable: boolean; forms: Partial<Record<"block" | "stairs" | "slab" | "wall", string>> }[];
}

export interface WorkflowRoofProfile {
  style?: string;
  pitch?: number;
  ridgeAxis?: "x" | "z";
  eaveY?: number;
}

export interface WorkflowLoftSlice {
  y: number;
  cx?: number;
  cz?: number;
  rx: number;
  rz: number;
  yaw?: number;
}

/** Ellipse slices use horizontal cell-center coordinates and vertical face heights. */
export interface WorkflowLoftProfile {
  kind: "ellipse";
  center?: { x: number; z: number };
  interpolation?: "linear";
  slices: WorkflowLoftSlice[];
}

export interface WorkflowGuide {
  guideId: string;
  name: string;
  parentId?: string;
  kind: "mass" | "foundation" | "shell" | "roof" | "floor" | "room" | "corridor" | "stair" | "mechanical" | "opening";
  boxes: PartBox[];
  front?: WorkflowFront;
  storeyId?: string;
  zoneIntent?: string;
  roofProfile?: WorkflowRoofProfile;
  loftProfile?: WorkflowLoftProfile;
  /** Marks boxes that describe column axes or the leading edges of exterior steps. */
  layoutFeature?: "column_axis" | "stair_edge";
  openingIntent?: string;
  symmetryIntent?: boolean;
  surfaceTreatment?: string;
}

export interface WorkflowStorey {
  storeyId: string;
  floor: PartBox;
  surfaceY: number;
  nextFloorBottomY: number;
}

export interface MacroSpatialSpec {
  guides: WorkflowGuide[];
  storeys: WorkflowStorey[];
  front: WorkflowFront;
  eaveY?: number;
  bays?: { guideId: string; axis: "x" | "z"; stride: number; postWidth: number; exempt?: boolean; symmetryIntent?: boolean }[];
}

export interface AperturePermit {
  apertureId: string;
  hostPartId: string;
  boxes: PartBox[];
  purpose: "stairwell" | "doorway" | "shaft";
  baseMarker: string;
}

export interface InteriorLayoutSpec {
  baseMarker: string;
  guides: WorkflowGuide[];
  entry: Position;
  portals: { portalId: string; from: string; to: string; position: Position; facing: WorkflowFront }[];
  clearances: { guideId: string; boxes: PartBox[] }[];
  mechanicalAxes: { guideId: string; from: Position; to: Position }[];
  permits: AperturePermit[];
}

export interface ShellLock {
  baseMarker: string;
  partIds: string[];
}

export interface WorkflowScopeLock extends ShellLock {
  scopeId: WorkflowScopeId;
}

// RLE along +X. Each underlying layer is ordered bottom to top, before the visible owner.
export interface OwnedSpan {
  start: Position;
  length: number;
  state: string;
  priority: number;
  /** SHA-256 of the visible template entity bytes, including its stored position. */
  entityHash?: string;
  under: { state: string; partId?: string; priority?: number }[];
}

export interface PartOwnershipRecord {
  partId: string;
  guideId: string;
  engineVersion: WorkflowEngine;
  seed: number;
  inputHash: string;
  historyMarker: string;
  spans: OwnedSpan[];
}

export interface WorkflowSceneState {
  guides: WorkflowGuide[];
  ownership: PartOwnershipRecord[];
  macro?: MacroSpatialSpec;
  /** Approved macro-based layout, independent of the current physical shell. */
  interiorPlan?: InteriorLayoutSpec;
  /** Layout and aperture authority bound to the committed shell. */
  interior?: InteriorLayoutSpec;
  /** Runtime binding for a host-projected imported interiorPlan. Persist the plan through its existing scene field. */
  importedShellMarker?: string;
  shellLock?: ShellLock;
  scopeLock?: WorkflowScopeLock;
}

export interface WorkflowCandidate<Id extends string = WorkflowBuildNode> {
  candidateId: string;
  shellConflictDiff?: ShellConflictDiff;
  /** Per-job compiler output consumed before assembling the persisted candidate. */
  paletteReads?: string[];
  /** Exact material catalog used to compile a catalog-backed candidate. */
  catalogHash?: string;
  projectId: string;
  baseMarker: string;
  baseGeneration: number;
  nodeId: Id;
  engine: WorkflowEngine;
  changes: SceneBlock[];
  /** Initial entity bytes observed for writes and ownership edits, keyed by "x,y,z". Absent on entity-free bases. */
  baseTemplateEntities?: Record<string, { partId: string; entityHash: string }>;
  /** Provisional template owners retained across draft repairs until the draft is committed. */
  releasedDraftTemplates?: Record<string, string>;
  ownership: PartOwnershipRecord[];
  affectedPartIds: string[];
  summary: { added: number; removed: number; replaced: number };
}

export interface WorkflowInspectionSettings {
  rules?: Partial<Record<InspectionRule, InspectionLevel>>;
  /** Optional two-cell clearance and collision sweep for doors. */
  doorSweep?: InspectionLevel;
}

export interface WorkflowIssue<RepairId extends string = WorkflowNodeId> {
  rule: InspectionRule;
  severity: "error" | "warning" | "unknown";
  partId?: string;
  bounds: PartBox;
  message: string;
  repairNode: RepairId;
  positions?: Position[];
  /** Occupied cells attributed using the complete scene. Empty means the inspector found no exact target. */
  repairPositions?: Position[];
  observed?: number;
  expected?: number;
}

export interface WorkflowView {
  viewId: string;
  kind: "exterior" | "elevation" | "floor_plan" | "floor_oblique" | "vertical_section" | "interior" | "fallback";
  label: string;
  projection: "orthographic" | "perspective";
  eye: Position;
  target: Position;
  scale: number;
  fov: number;
  section?: PartBox;
  retainedHalfSpace?: { axis: "x" | "z"; coordinate: number; keep: "min" | "max" };
  guideId?: string;
  diagnostic?: "no_valid_eye" | "no_visible_target";
  diagnosticPosition?: Position;
}

export interface WorkflowInspectionReport<Id extends string = WorkflowCommitNode, RepairId extends string = WorkflowNodeId> {
  /** Absent on reports saved before per-rule measurement. */
  assessment?: WorkflowAssessment;
  /** Collision resources used by the host to measure this snapshot. */
  resourceFingerprint?: string;
  /** Measured after overlaying candidate changes. Absent on historical reports. */
  emptyBuild?: true;
  evidenceError?: string;
  candidateId: string;
  nodeId: Id;
  issues: WorkflowIssue<RepairId>[];
  views: WorkflowView[];
  coverage: { visited: number; complete: boolean };
  counts: Record<InspectionRule, number>;
}

export interface WorkflowNodeState<Id extends WorkflowNodeId = WorkflowNodeId> {
  nodeId: Id;
  status: WorkflowNodeStatus;
  attempt: number;
  enabled: boolean;
  breakpoint: boolean;
  engine: WorkflowEngine;
  maxRetries: number;
  inspection?: WorkflowInspectionSettings;
  inputHash?: string;
  stalePartIds?: string[];
  staleGuideIds?: string[];
  error?: string;
}

export interface WorkflowRun {
  schemaVersion: 2;
  /** Immutable run policy. Older schema 2 records use human approval. */
  humanApproval?: boolean;
  runId: string;
  /** Assigned by the host when a new renovation can review shell changes. */
  shellSource?: ShellSource;
  shellDiffApproval?: ShellDiffApproval;
  projectId: string;
  runVersion: number;
  baseMarker: string;
  preset: WorkflowPreset;
  originTemplate?: FirstClassWorkflowTemplate;
  scopeId?: WorkflowScopeId;
  currentInstance: WorkflowNodeId | null;
  nodes: Record<WorkflowNodeId, WorkflowNodeState>;
  artifacts: Partial<Record<WorkflowNodeId, WorkflowArtifact>>;
  graph: WorkflowGraph;
  checkReceipts?: WorkflowCheckReceipt[];
  waivers?: WorkflowWaiverReceipt[];
  /** Service-owned replication gate and check state. */
  replication?: WorkflowReplicationState;
}

export function workflowHumanApproval(run: Pick<WorkflowRun, "humanApproval">): boolean {
  if (!Object.hasOwn(run, "humanApproval")) return true;
  const value = run.humanApproval;
  if (typeof value !== "boolean") throw new TypeError("Corrupt workflow run: humanApproval must be a boolean.");
  return value;
}

export interface WorkflowStyleContext {
  references: { refId: string; source: string; facing: WorkflowFront }[];
  cues: string[];
}

type PlanningArtifact = WorkflowArtifactMap["base" | "brief" | "palette" | "layout"];
type ExecutionArtifact =
  | { candidate: WorkflowCandidate }
  | { report: WorkflowInspectionReport };

export type WorkflowArtifact = { scopeId?: WorkflowScopeId; nodeId: WorkflowNodeId } &
  (PlanningArtifact | ExecutionArtifact | WorkflowReferenceArtifact<ReplicationReferencePack>);

export type WorkflowLayoutDraft = Extract<WorkflowArtifact, { macro: MacroSpatialSpec }> & { requiredBounds: WorkflowSize };

export interface WorkflowReferenceArtifact<T = ReplicationReferencePack> {
  scopeId: WorkflowScopeId;
  approved: boolean;
  reference: T;
}

export interface WorkflowCheckReceipt<T = unknown> {
  scopeId: WorkflowScopeId;
  nodeId: WorkflowLayoutNode | WorkflowBuildNode;
  receipt: T;
}

export interface WorkflowCommand {
  opId: string;
  expectedRunVersion: number;
  nodeId: WorkflowNodeId;
  action: "start" | "submit" | "approve" | "rerun" | "rollback" | "configure" | "fail";
  artifact?: WorkflowArtifact;
  config?: Partial<Pick<WorkflowNodeState, "breakpoint" | "engine" | "maxRetries" | "inspection">>;
  graph?: WorkflowGraph;
  partIds?: string[];
  guideIds?: string[];
  error?: string;
}
