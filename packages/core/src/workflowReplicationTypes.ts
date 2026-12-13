import type { Position } from "./parts.ts";
import type { InspectionRule, MacroSpatialSpec, WorkflowFront } from "./workflow.ts";

export type ReplicationPriority = "P0" | "P1" | "P2";
export type ReplicationLayer = "layout" | "build" | "palette";
export type ReplicationStage = "G1" | "Check-2";
export type ReplicationRoofForm = "flat" | "gable" | "hip" | "shed";
export type ReplicationPorchForm = "protruding" | "flush" | "recessed";
export type ReplicationBox = { x: number; y: number; width: number; height: number };
export type ReplicationPoint = { x: number; y: number };

export type ReplicationExpected =
  | { kind: "count"; value: number }
  | { kind: "ratio"; value: number; tolerance: number }
  | { kind: "enum"; value: string };

export type ReplicationObserved =
  | { kind: "count"; value: number }
  | { kind: "ratio"; value: number }
  | { kind: "enum"; value: string }
  | { kind: "unknown" };

/** Each field selects the named Macro guide and, independently, candidate parts associated with that guide. */
export type ReplicationGeometry =
  | { kind: "roofForm"; roof: string }
  | { kind: "columnCount"; columns: string }
  | { kind: "stairWidthRatio"; stairs: string; facade: string }
  | { kind: "towerRatio"; tower: string }
  | { kind: "porchProtrusion"; porch: string; facade: string };

export type ReplicationBudget =
  | { mode: "block-accurate" }
  | { mode: "approximated"; reason: string; expected?: ReplicationExpected }
  | { mode: "omitted"; reason: string };

export type ReplicationChecklistItem = {
  checkId: string;
  label: string;
  priority: ReplicationPriority;
  layer: ReplicationLayer;
  refId: string;
  refBox: ReplicationBox;
  expected: ReplicationExpected;
  /** Semantic checks may name guides for repair routing without claiming a geometric test. */
  guideIds: string[];
  geometry?: ReplicationGeometry;
};

export type ReplicationDatum = { origin: Position; front: WorkflowFront; blocksPerMeter: number };
export type ReplicationReference = {
  refId: string;
  source: string;
  sha256: string;
  width: number;
  height: number;
  facing: WorkflowFront;
  crop?: ReplicationBox;
};

export type ReplicationOverride = {
  overrideId: string;
  name: string;
  reason: string;
  checkId: string;
  expected: ReplicationExpected;
};

type References = {
  references: ReplicationReference[];
  checklist: ReplicationChecklistItem[];
  overrides: ReplicationOverride[];
};

export type ReplicationReferencePack =
  | { mode: "none" }
  | ({ mode: "style"; datum?: ReplicationDatum } & References)
  | ({ mode: "strict"; datum: ReplicationDatum; calibrations?: ReplicationCalibration[] } & References);
export type StrictReplicationPack = Extract<ReplicationReferencePack, { mode: "strict" }>;

export type ReplicationCamera = {
  refId: string;
  eye: Position;
  target: Position;
  /** Vertical field of view in degrees. */
  fov: number;
  /** Each anchor pairs a reference-panel coordinate with a point in the voxel scene. */
  anchors: { anchorId: string; reference: ReplicationPoint; world: Position }[];
  /** Ground-line height in the reference panel, measured down from its top. */
  referenceBaseline: number;
};

export type ReplicationPixelError = {
  points: { anchorId: string; pixels: number }[];
  meanPixels: number;
  maxPixels: number;
};

/** A user-declared white calibration box extends from the datum origin along world X/Y/Z. */
export type ReplicationCalibration = {
  modelMeters: Position;
  camera: ReplicationCamera;
  error: ReplicationPixelError;
};

export type ReplicationLayout = {
  macro: MacroSpatialSpec;
  camera: ReplicationCamera;
  /** Additional frozen poses for checklist items bound to other reference images. */
  additionalCameras?: ReplicationCamera[];
  /** Unlisted items use block-accurate representation. */
  budgets: { checkId: string; budget: ReplicationBudget }[];
};

export type ReplicationVerdict = "pass" | "fail" | "unknown";
export type ReplicationRepairRoute =
  | { kind: "none" }
  | { kind: "Layout"; guideIds: string[] }
  | { kind: "Build"; partIds: string[] }
  | { kind: "Human" };

export type ReplicationHashes = {
  candidateHash: string;
  packHash: string;
  cameraHash: string;
  checklistHash: string;
};

export type ReplicationEvidenceItem = {
  checkId: string;
  expected: ReplicationExpected;
  observed: ReplicationObserved;
  refBox: ReplicationBox;
  candBox: ReplicationBox;
  /** The complete candidate panel was used when no object crop was available. */
  candBoxSource?: "full-panel";
  verdict: ReplicationVerdict;
  route: ReplicationRepairRoute;
};

export type ReplicationApprovalActor = { kind: "human"; actorId: string } | { kind: "system"; actorId: "workflow-auto" };

export type ReplicationAcceptance = {
  basis: "structural" | "checklist";
  actor: ReplicationApprovalActor;
  candidateId: string;
  hashes: ReplicationHashes;
};

export type ReplicationReceipt = {
  version: 1;
  scopeId: string;
  hashes: ReplicationHashes;
  items: ReplicationEvidenceItem[];
};

export type ReplicationWaiver = {
  waiverId: string;
  name: string;
  reason: string;
  checkId: string;
  scopeId: string;
  stage: ReplicationStage;
  referenceDigest: string;
  relatedPartsDigest: string;
  /** Allows layout edits to retire a build waiver before the next candidate exists. */
  layoutDigest?: string;
  approvedBy: { kind: "human" | "agent"; actorId: string };
};

export type ReplicationLayoutApproval = {
  scopeId: string;
  packHash: string;
  layoutHash: string;
  approvedBy: ReplicationApprovalActor;
  confirmedApproximationCheckIds: string[];
};

export type ReplicationCheckResult = {
  checkId: string;
  priority: ReplicationPriority;
  budget: ReplicationBudget;
  expected: ReplicationExpected;
  observed: ReplicationObserved;
  /** G1 tower proportion of the guide box union. Contour checks need separate evidence. */
  measurementBasis?: "guide-envelope";
  verdict: ReplicationVerdict;
  route: ReplicationRepairRoute;
  disposition: "checked" | "omitted" | "waived";
  waiverId?: string;
  refBox: ReplicationBox;
  candBox?: ReplicationBox;
  candBoxSource?: ReplicationEvidenceItem["candBoxSource"];
};

export type ReplicationCriticReview = {
  scopeId: string;
  hashes: ReplicationHashes;
  reviewer: { kind: "independent-critic" | "human"; actorId: string };
  items: { checkId: string; observed: ReplicationObserved; candBox: ReplicationBox }[];
};

export type ReplicationRetryProgress = {
  automaticRounds: number;
  lastFingerprint?: string;
  escalated?: "unchanged_issue" | "retry_limit";
};

export type ReplicationRetryIssue = ReplicationRetryProgress & {
  checkId: string;
  route: "Layout" | "Build";
};

export type ReplicationRetryLedger = {
  version: 1;
  scopes: { scopeId: string; sequence: number; issues: ReplicationRetryIssue[] }[];
};

export type ReplicationWaiverAudit = {
  waiver: ReplicationWaiver;
  reason: "reference_changed" | "layout_changed" | "candidate_changed" | "replaced";
  runVersion: number;
};

export interface WorkflowReplicationState {
  budgets: ReplicationLayout["budgets"];
  referenceApproval?: { digest: string; actorId: string; actor?: ReplicationApprovalActor; caller?: "user" | "mcp" | "provider" };
  camera?: ReplicationCamera;
  additionalCameras?: ReplicationCamera[];
  layoutApproval?: ReplicationLayoutApproval;
  evidence?: { receipt: ReplicationReceipt; results: ReplicationCheckResult[] };
  acceptance?: ReplicationAcceptance;
  critic?: ReplicationCriticReview;
  waivers?: ReplicationWaiver[];
  waiverAudit?: ReplicationWaiverAudit[];
  retryLedger?: ReplicationRetryLedger;
  /** Hard inspection retries are scoped to this run's root and the selected rule. */
  inspectionRetries?: Partial<Record<InspectionRule, ReplicationRetryProgress>>;
  reinspection?: { candidateId: string; rounds: number };
  escalation?: {
    checkId: string;
    route: "Layout" | "Build" | "Human";
    reason: "unchanged_issue" | "retry_limit" | "unresolved_route";
  }[];
}
