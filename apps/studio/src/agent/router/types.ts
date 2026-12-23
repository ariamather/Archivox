import type { SiteUnitWriter } from "../useAgentHost.ts";
import type { AgentBuildBinding } from "../useAgentScope.ts";
import type { ReadPin } from "./readBinding.ts";
import type { Profile, ToolLeaf } from "../../../../relay/catalog.mjs";
import type { Position } from "../../../../../packages/core/src/index.ts";
import type { MaterialReplacementDiff, ScopedEditContext } from "../../../../../packages/agent-tools/src/index.ts";
import type { TemplateEditDiff } from "../../../../../packages/agent-tools/src/template-edit.ts";
import type { BuildEditDiff } from "../../../../../packages/agent-tools/src/build-edit.ts";
import type { BuildContext } from "../../buildContext.ts";
import type { BuildRequest } from "../../buildRequests.ts";
import type { CaptureGuard, PreparedPng } from "../../agentCapture.ts";
import type { AgentReceipt } from "../../projectStore/agentWrites.ts";
import type { AgentRelayDispatch, AgentRelayStatus, RelayClose, RelayOccupancy } from "../../agentRelay.ts";
import type { RelayMode } from "../../agentRelayEndpoint.ts";
import type { ProviderConfig, ProviderDraft } from "../../agentProvider.ts";
import type { WorkflowSeed } from "../../workflowBoardModel.ts";
import type { RegisterWorkflowInput } from "../../workflowAdvance.ts";
import type { WorkflowCall } from "../../workflowEndpoint.ts";
import type { CandidateCommit } from "../../agentEditCandidates.ts";
import type { AgentAuthority, AgentEffectScope, OperationContext } from "../../agentOperations.ts";
import type { EditTarget } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import type { ProjectSceneBinding } from "../../projectWriteSet.ts";
import type { ProjectHead } from "../../projectStore/records.ts";
import type { StructureTool } from "../../agentStructure.ts";
import type { AgentNavigationTool } from "../../agentNavigation.ts";
import type { InboxTool } from "../../agentInbox.ts";
import type { ProjectTool } from "../../agentProjects.ts";
import type { AgentMaterialScene } from "../../agentMaterials.ts";
import type { CaptureCandidate } from "../commands/project.ts";
import type { DesktopAgentEvent } from "../../projectStore/desktopAdapter.ts";
import type { WorkflowRenderScene } from "../../workflowRender.ts";

export type RouteModel = {
  buildContext: BuildContext;
  selectionKey: string;
  scopeKey: string;
  componentView: { hidden: readonly string[]; isolated?: string; selected?: string };
  materialScene: Pick<AgentMaterialScene, "catalog" | "filter" | "maxLayer">;
};

export type RouteTools = {
  readyRender(session: string, signal?: AbortSignal): Promise<unknown>;
  siteRenderResources(signal?: AbortSignal): Promise<Pick<WorkflowRenderScene, "previews">>;
  acquireConfirmedRead: (session: string) => ReturnType<AgentBuildBinding["acquireConfirmedRead"]>;
  admitRenderEffectRead(session: string): void;
  withAgentEffectWriter<T>(session: string, signal: AbortSignal | undefined,
    use: (scope: AgentEffectScope, readHead: () => ProjectHead) => Promise<T>, purpose?: "render"): Promise<T>;
  withSiteUnitWriter<T>(session: string, signal: AbortSignal | undefined, use: (unit: SiteUnitWriter) => Promise<T>): Promise<T>;
  loadBuildRequest: (session: string, requestId: string) => Promise<BuildRequest | undefined>;
  runInboxTool: (session: string, name: InboxTool, args: Record<string, unknown>, signal?: AbortSignal,
    writer?: AgentEffectScope) => Promise<unknown>;
  decorateInboxResult: (session: string, name: string, result: unknown, owner: string) => Promise<unknown>;
  runProjectTool: (session: string, name: ProjectTool, args: Record<string, unknown>, transfer: (id: string) => void,
    authority?: AgentAuthority) => Promise<unknown>;
  runStructureTool: (session: string, name: StructureTool, args: Record<string, unknown>, operation?: OperationContext) => Promise<unknown>;
  runNavigationTool: (session: string, name: AgentNavigationTool, args: Record<string, unknown>, operation?: OperationContext,
    writer?: AgentEffectScope) => Promise<unknown>;
  commitCandidate: (session: string, authority: AgentAuthority, input: EditTarget) => Promise<CandidateCommit>;
  read: (session: string) => ScopedEditContext & ProjectSceneBinding;
  readView: (session: string, view: unknown, guard?: CaptureGuard) => Promise<unknown>;
  prepareScene: (session: string, view: unknown, guard: CaptureGuard, candidate?: CaptureCandidate) => Promise<PreparedPng>;
  prepareViewport: (session: string, revision: unknown, guard: CaptureGuard) => Promise<PreparedPng>;
};

export type PairedRelay = { id: string; controller: AbortController; status: AgentRelayStatus;
  mode: RelayMode; mountId?: string; close: RelayClose;
  binding: { session: string; projectId: string; projectTitle: string };
  send: AgentRelayDispatch; notify: (status: AgentRelayStatus) => void };
type LocalRelayPreference = "enabled" | "paused" | "resume-required";
type RelayOccupancyState =
  | { state: "waiting"; recheck: RelayOccupancy }
  | { state: "rechecking"; connection: PairedRelay }
  | { state: "conflict" };

export type RelayHandoff = {
  current: { target: string; connection: PairedRelay; adoptedSession?: string } | null;
  active?: PairedRelay;
  ensure?: Promise<unknown>;
  localPreference?: LocalRelayPreference;
  onPreferenceChange?: () => void;
  epoch?: number;
  mode?: RelayMode;
  cancel?: () => void;
  pendingClose?: { close: PairedRelay["close"]; attempt: Promise<boolean>; mode: RelayMode };
  occupancy?: RelayOccupancyState;
  storageFailed?: boolean;
};


export type AgentConnectionsProps = {
  model: RouteModel & {
    selectionName?: string;
    markedPosition?: Position;
    providerDraft?: ProviderDraft;
    showAgentPreview?: boolean;
  };
  tools: RouteTools;
  connection: {
    session: string;
    relayHandoff: RelayHandoff;
    runWorkflowTool?: WorkflowCall;
    workflowSeed: WorkflowSeed;
    freePlotIssue?: string;
    openPendingReview?: () => void;
    registerWorkflowInput?: RegisterWorkflowInput;
  };
};
export type Review = { settings: ProviderConfig; task: string; requestId?: string; allowBuildingView: boolean; projectId: string; contextRevision: number; generation: number; changed: number };
export type Preview = { scopeKey: string; owner: string; connection?: PairedRelay; previewId: string;
  authority: AgentAuthority & { desktopEvent?: DesktopAgentEvent }; commitId: string; selectionBound: boolean } & (
  { kind: "material"; diff: MaterialReplacementDiff } |
  { kind: "template"; diff: TemplateEditDiff } |
  { kind: "build"; diff: BuildEditDiff; review?: Review }
);

export type Workspace = {
  model: RouteModel;
  tools: RouteTools;
  session: string;
  relayHandoff: RelayHandoff;
  runWorkflowTool?: WorkflowCall;
};

export type BindingHost = {
  readLatest: () => Workspace;
  mounted: () => boolean;
  readRelay: () => PairedRelay | null;
  providerOwner: string;
  providerSignal: () => AbortSignal | undefined;
};

export type ModelContext = {
  allowImages?: boolean;
  selection?: boolean;
  usedView?: boolean;
  allowBuildOperations?: boolean;
};

export type CallIntent =
  | { kind: "mcp" }
  | { kind: "model"; profile: Profile; context: ModelContext }
  | { kind: "proposal"; profile: "materialOnly" | "general"; context: ModelContext; review?: Review }
  | { kind: "confirm"; context: ModelContext }
  | { kind: "applyPreview" }
  | { kind: "workflowCreate" };

export type ToolCall = {
  owner: string;
  local: boolean;
  connection?: PairedRelay;
  operationWindowId: string;
  desktopEvent?: DesktopAgentEvent;
  session: string;
  signal?: AbortSignal;
  intent: CallIntent;
  verify: () => Workspace;
  transferTo: (target: string) => void;
  cancelTransfer: () => void;
  transferred: () => boolean;
};

export type PreviewHost = {
  staged: { current: Preview | undefined };
  show: (item: Preview) => void;
  discard: () => void;
  beginApply: () => (item: Preview, receipt: AgentReceipt, opId: string) => void;
  finishApply: () => void;
};

export type DispatchContext = {
  previews: PreviewHost;
  captureInbox: (call: ToolCall, run: () => Promise<unknown>) => Promise<unknown>;
  applyScopedChange?: <T>(run: () => T) => T;
};

export type Handler = (route: DispatchContext & {
  call: ToolCall;
  leaf: ToolLeaf;
  workspace: Workspace;
  beforeDelivery: ReadPin["beforeDelivery"];
  pin?: ReadPin;
  scope: ScopedEditContext;
}, args: Record<string, unknown>) => unknown;
