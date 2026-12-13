import type { FirstClassWorkflowTemplate } from "../workflowTemplates.ts";
import type { Position } from "../parts.ts";
import type { InteriorLayoutSpec, MacroSpatialSpec, PartOwnershipRecord, RolePaletteBinding, SemanticPlan,
  WorkflowCandidate, WorkflowGuide, WorkflowInspectionReport, WorkflowInspectionSettings, WorkflowIssue, WorkflowStyleContext,
  WorkflowSize } from "../workflow.ts";
import type { WorkflowDelivery } from "../workflowInspection.ts";
import type { WorkflowPortType } from "../workflowGraph.ts";
import type { InteriorValidationContext } from "../workflowPlanning.ts";
import type { ReplicationReference, ReplicationReferencePack } from "../workflowReplicationTypes.ts";
import type { ShellConflictDiff, ShellSource } from "../workflowShellConflict.ts";

export type WorkflowInstanceId = string;
export type WorkflowTypeId = "base" | "reference" | "brief" | "palette" | "layout" | "build" | "review";

export type PolicySnapshot = Readonly<Omit<WorkflowInspectionSettings, "rules"> & {
  rules?: Readonly<WorkflowInspectionSettings["rules"]>;
}>;

export type WorkflowInteriorBasis = "macro" | "shell" | "imported";

export interface NodeConfigMap {
  base: { source: "imported_shell" };
  reference: { mode: "strict" | "style" };
  brief: Record<string, never>;
  palette: Record<string, never>;
  layout: { gate?: "human" } & (
    { scope: "exterior"; guides: "plot" | "authored"; basis?: never } |
    { scope: "interior"; guides: "authored"; basis: WorkflowInteriorBasis }
  );
  build: { phase: "whole" | "exterior" | "interior"; materials: "catalog" | "roles"; guideSelector?: readonly string[]; partPrefix?: string };
  review: { lock: "shell" | "none"; shellDiff: "off" | "review"; inspection: PolicySnapshot; delivery?: WorkflowDelivery };
}

export type NodeInstance<K extends WorkflowTypeId = WorkflowTypeId> = {
  [Type in K]: {
    id: WorkflowInstanceId;
    typeId: Type;
    label?: string;
    config: NodeConfigMap[Type];
  };
}[K];

export const workflowCommandActions = {
  execute: "execute",
  configure: "configure",
  approveShellDiff: "configure",
  rejectShellDiff: "configure",
  approve: "approve",
  rerun: "rerun",
  rollback: "rollback",
  reference: "configure",
  G0: "approve",
  camera: "configure",
  G1: "approve",
  evidence: "configure",
  critic: "configure",
  waive: "configure",
  repair: "rerun",
  G2: "approve",
} as const;

export type WorkflowNodeCommand = keyof typeof workflowCommandActions;
export type WorkflowApprovalCommand = "approve" | "G0" | "G1" | "G2";
export type WorkflowModuleGate =
  | { kind: "layout"; defaultBreakpoint: boolean; mandatory: boolean; strict?: "G1" }
  | { kind: "review"; strict?: "G2" }
  | { kind: "reference"; strict?: "G0" };
export type SceneWriteDomain = "guides" | "voxels" | "shell_lock";

export interface WorkflowInputPort {
  type: WorkflowPortType;
  required?: boolean;
}

export interface WorkflowArtifactValidationContext {
  /** If supplied, the artifact must belong to this instance. */
  instanceId?: WorkflowInstanceId;
  /** Live project dimensions for layout and delivery validation. */
  size?: WorkflowSize;
  /** Live shell context for interior layout validation. */
  interior?: InteriorValidationContext;
}

export interface WorkflowContractContext<C> {
  instanceId: WorkflowInstanceId;
  config: C;
  strictReference?: boolean;
  /** Live approval operation, or null when the node has no effective gate. */
  approval?: WorkflowApprovalCommand | null;
  humanApproval?: boolean;
  /** Live human authorization requirement for the effective approval operation. */
  requiresHuman?: boolean;
  reference?: ReplicationReference;
  styleReference?: Extract<ReplicationReferencePack, { mode: "style" }>;
  plan?: SemanticPlan;
  /** A palette with a connected brief binds that brief's exact roles. */
  planConnected?: boolean;
  palette?: RolePaletteBinding;
  materials?: Readonly<Record<string, string>>;
  start?: Position;
  shellMarker?: string;
  /** A plot layout or an unwired exterior build supplies the plot guide. */
  usesPlot?: boolean;
  defaultGuideId?: string;
  implicitGuide?: boolean;
  /** A connected build uses catalog states. */
  catalogBuild?: boolean;
  guides?: readonly WorkflowGuide[];
  ownership?: readonly PartOwnershipRecord[];
  stalePartIds?: readonly string[];
  shellSource?: ShellSource;
  /** The approved owned-shell layout has a live aperture permit. */
  permittedApertures?: boolean;
  /** The paired review accepts shell differences against the live baseline. */
  shellReviewId?: WorkflowInstanceId;
  candidateId?: string;
  allowedVerdicts?: readonly WorkflowReviewVerdict[];
  shellConflictDiff?: ShellConflictDiff;
  /** Exact ordinary template, absent for custom and strict runs. */
  reviewTemplate?: FirstClassWorkflowTemplate;
  /** The caller can use external candidate inspection and rendering tools. */
  candidateSceneTools?: boolean;
}

export type WorkflowReviewVerdict = "pass" | "fail";

interface WorkflowCommandInput {
  required: readonly string[];
  optional?: readonly string[];
  exampleInput?: Record<string, unknown>;
  requiresHuman?: boolean;
  source?: string;
}

export interface WorkflowNodeAgentContract extends WorkflowCommandInput {
  nodeId: WorkflowInstanceId;
  action: "execute" | "configure";
  hint?: string;
  stalePartIds?: readonly string[];
  buildScope?: { defaultGuideId?: string; guides: { guideId: string; origin: Position; bounds: { min: Position; max: Position } }[] };
  styleReference?: { references: Pick<ReplicationReference, "refId" | "facing" | "crop">[]; cues: string[] };
  approve?: WorkflowCommandInput & { allowedVerdicts?: readonly WorkflowReviewVerdict[] };
  rerun?: WorkflowCommandInput;
  shellReview?: WorkflowCommandInput & { action: "configure"; operations: readonly WorkflowNodeCommand[] };
}

export interface WorkflowArtifactEnvelope {
  nodeId: WorkflowInstanceId;
  scopeId?: string;
}

export interface WorkflowImportedBase {
  source: "imported_shell";
  projectId: string;
  baseMarker: string;
  baseGeneration: number;
  blockCount: number;
  entityCount: number;
  blockDigest: string;
  entityDigest: string;
}

export type WorkflowModuleCandidate = WorkflowCandidate<WorkflowInstanceId> & { engine: "scoped_v2" };

export type WorkflowModuleInspectionReport = Omit<WorkflowInspectionReport<WorkflowInstanceId>, "issues"> & {
  issues: (Omit<WorkflowIssue, "repairNode"> & { repairNode: WorkflowInstanceId })[];
};

export interface WorkflowArtifactMap {
  base: WorkflowArtifactEnvelope & { base: WorkflowImportedBase };
  reference: { nodeId: WorkflowInstanceId; scopeId: string; approved: boolean; reference: ReplicationReferencePack };
  brief: WorkflowArtifactEnvelope & { plan: SemanticPlan; styleContext?: WorkflowStyleContext };
  palette: WorkflowArtifactEnvelope & { palette: RolePaletteBinding };
  layout: WorkflowArtifactEnvelope & (
    { macro: MacroSpatialSpec; delivery?: WorkflowDelivery; requiredBounds?: WorkflowSize; styleContext?: WorkflowStyleContext }
    | { interior: InteriorLayoutSpec }
  );
  build: WorkflowArtifactEnvelope & { candidate: WorkflowModuleCandidate };
  review: WorkflowArtifactEnvelope & { report: WorkflowModuleInspectionReport };
}

/** Input facets for composing the public Brief, Base, Candidate and Review objects. */
export interface ProtocolProjectionFacets {
  base: WorkflowImportedBase;
  reference: ReplicationReferencePack;
  plan: SemanticPlan;
  palette: RolePaletteBinding;
  macro: MacroSpatialSpec;
  interior: InteriorLayoutSpec;
  delivery: WorkflowDelivery;
  candidate: WorkflowModuleCandidate;
  report: WorkflowModuleInspectionReport;
}

export interface WorkflowNodeModule<K extends WorkflowTypeId, A = unknown> {
  readonly typeId: K;
  readonly libraryGroup: "输入参考" | "规划导引" | "施工生成" | "验收提交";
  readonly inputEditor?: Extract<K, "brief" | "palette" | "layout" | "build">;
  readConfig(raw: unknown): NodeConfigMap[K];
  gate?(config: NodeConfigMap[K]): WorkflowModuleGate;
  ports(config: NodeConfigMap[K]): {
    inputs: readonly WorkflowInputPort[];
    outputs: readonly WorkflowPortType[];
  };
  commands(config: NodeConfigMap[K]): {
    commands: readonly WorkflowNodeCommand[];
    humanCommands: readonly WorkflowNodeCommand[];
    writes: readonly SceneWriteDomain[];
  };
  validateArtifact(artifact: unknown, config: NodeConfigMap[K], ctx?: WorkflowArtifactValidationContext): A;
  contract(ctx: WorkflowContractContext<NodeConfigMap[K]>): WorkflowNodeAgentContract;
  projectArtifact(artifact: A, instance: NodeInstance<K>): Partial<ProtocolProjectionFacets>;
  label(config: NodeConfigMap[K]): string;
}
