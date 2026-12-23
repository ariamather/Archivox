import type { SceneBlock } from "../../../packages/core/src/index.ts";
import { workflowHumanApproval, type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { StudioProjectReceiptScope, ProjectLiveScope } from "./projectStore/scope.ts";
import type {
  ProjectLiveSideLookup, ProjectLiveSideRows, ProjectLiveSideStore, ProjectLiveWorkflowViewSave,
} from "./projectStore/session.ts";
import type { StudioProjectOperations } from "./projectStore/operations.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { toProjectJson, type ProjectPayload } from "./projectPersistenceProtocol.ts";
import { isWorkflowRunStore } from "./projectPersistenceRows.ts";
import type { Commit, ProjectHead } from "./projectStore/records.ts";
import type { Asset } from "./projectStore/assets.ts";

export { encodeProjectSideWrite } from "./projectPersistenceRows.ts";
export { getDesktopProjectRecordStore as libraryRecordStorage } from "./projectStore/desktopAdapter.ts";

export type WorkflowProjectRead = NonNullable<Parameters<StudioProjectOperations["sides"]["workflowProjectState"]>[2]>;

type SerializedAsset = Omit<Asset, "versions"> & {
  versions: Array<Omit<Asset["versions"][number], "blocks"> & {
    blocks: Array<Omit<SceneBlock, "entity"> & { entity?: number[] }>;
  }>;
};

function serializeAsset(asset: Asset): SerializedAsset {
  return { ...asset, versions: asset.versions.map(version => ({
    ...version,
    blocks: version.blocks.map(({ entity, ...block }) => entity ? { ...block, entity: Array.from(entity) } : block),
  })) };
}

/** Kept for legacy fixture encoding during the v3 cutover. */
export function encodeProjectAsset(asset: Asset): Extract<ProjectPayload, { kind: "asset" }>["value"] {
  const { projectId: _owner, ...value } = serializeAsset(asset);
  return toProjectJson(value) as Extract<ProjectPayload, { kind: "asset" }>["value"];
}

function resolveWorkflowRow<T extends { run: WorkflowRun }>(row: T | undefined): T | undefined {
  if (!row) return;
  const humanApproval = workflowHumanApproval(row.run);
  return row.run.humanApproval === humanApproval ? row : { ...row, run: { ...row.run, humanApproval } };
}

const library = {
  async get<S extends ProjectLiveSideStore>(store: S, id: string, scope: ProjectLiveScope, lookup?: Pick<ProjectLiveSideLookup, "projectId">) {
    const { sides } = await getProjectStorageOperations();
    const row = await sides.get(store, id, scope, lookup);
    if (!isWorkflowRunStore(store)) return row;
    return resolveWorkflowRow(row as ProjectLiveSideRows["workflowRuns" | "workflowReceipts"] | undefined) as typeof row;
  },
  async projectHead(projectId: string, scope: ProjectLiveScope) {
    const operations = await getProjectStorageOperations();
    return (await operations.readHead(projectId, scope)) ?? undefined;
  },
  async readFacts(projectId: string, scope: ProjectLiveScope) {
    return (await getProjectStorageOperations()).readFacts(projectId, scope);
  },
  async openReader(head: ProjectHead, scope: ProjectLiveScope) {
    // Operations fences the pin acquisition and releases it if the scope is replaced mid-open.
    return (await getProjectStorageOperations()).openReader(head, scope);
  },
  async projectCommitReceipt(scope: StudioProjectReceiptScope) {
    return (await getProjectStorageOperations()).receipt(scope.operation, scope);
  },
  async recover(input: Commit, scope: StudioProjectReceiptScope) {
    return (await getProjectStorageOperations()).recover(input, scope);
  },
  async agentReceipt(projectId: string, id: string, scope: ProjectLiveScope) {
    return (await getProjectStorageOperations()).sides.agentReceipt(projectId, id, scope);
  },
  async agentProjectState(projectId: string, id: string, scope: ProjectLiveScope) {
    return (await getProjectStorageOperations()).sides.agentProjectState(projectId, id, scope);
  },
  async workflowProjectState(projectId: string, scope: ProjectLiveScope, request?: WorkflowProjectRead) {
    const { sides } = await getProjectStorageOperations();
    const state = await sides.workflowProjectState(projectId, scope, request);
    return { ...state, run: resolveWorkflowRow(state.run), receipt: resolveWorkflowRow(state.receipt) };
  },
  async saveWorkflowView(request: ProjectLiveWorkflowViewSave, scope: ProjectLiveScope) {
    return (await getProjectStorageOperations()).sides.saveWorkflowView(request, scope);
  },
  async readWorkflowReadStamp(projectId: string, scope: ProjectLiveScope) {
    return (await getProjectStorageOperations()).sides.readWorkflowReadStamp(projectId, scope);
  },
};

export function libraryStorage() {
  return library;
}

export function readWorkflowReadStamp(projectId: string, scope: ProjectLiveScope) {
  return libraryStorage().readWorkflowReadStamp(projectId, scope);
}
