import { publicIdbRow, readWorkflowReadStampIdb, type WorkflowReadStamp } from "./projectWorkflowStamp.ts";
import { commitBrowserProject, readGuardedReceipt } from "./projectPersistenceWorker.ts";
import { decodePersistenceRow, isWorkflowRunStore } from "./projectPersistenceRows.ts";
export { encodeProjectSideWrite } from "./projectPersistenceRows.ts";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import type { Asset, ProjectSummary, StoredAgentReceipt } from "./storage.ts";
import { getNativeBridge } from "./nativeBridge.ts";
import { workflowHumanApproval, type WorkflowRun }
  from "../../../packages/core/src/workflow.ts";
import type { StoredWorkflowRun, StoredWorkflowReceipt } from "./workflowRunState.ts";
import { storableWorkflowImage, workflowViewKeys, type StoredWorkflowView } from "./workflowSavedViews.ts";
import {
  listProjectAssetsIdb,
  maintainProjectsIdb, openProjectDatabase, projectIdbTransaction,
  readProjectCreationIdb, readProjectHistoryIdb, type ProjectMaintenance, type ProjectMaintenanceResult,
} from "./projectIdb.ts";
import {
  projectReceiptId, projectSummary, toProjectJson,
  type ActiveWorkflowState, type ProjectCommitContext, type ProjectCommitReceipt, type ProjectCommitResult, type ProjectHead, type ProjectHistoryQuery,
  type ProjectCreationKey, type ProjectCreationReceipt,
  type ProjectHistoryRead, type ProjectPayload,
} from "./projectPersistenceProtocol.ts";

type DomainValues = {
  agentReceipts: StoredAgentReceipt;
  workflowRuns: StoredWorkflowRun;
  workflowReceipts: StoredWorkflowReceipt;
  workflowArchives: StoredWorkflowRun;
};
type ReadStoreValues = DomainValues & {
  projects: ProjectHead;
  workflowViews: StoredWorkflowView;
  projectCommitReceipts: ProjectCommitReceipt;
  projectPayloads: ProjectPayload;
};
type ReadStore = keyof ReadStoreValues;
type AgentState = { project?: ProjectHead; receipt?: StoredAgentReceipt };
type WorkflowState = { project?: ProjectHead; run?: StoredWorkflowRun; receipt?: StoredWorkflowReceipt;
  view?: StoredWorkflowView; projectReceipt?: ProjectCommitReceipt };
type WorkflowViewSave = StoredWorkflowView & { generation: number; runVersion: number };

type LibraryBackend = {
  get<S extends ReadStore>(store: S, id: string): Promise<ReadStoreValues[S] | undefined>;
  readWorkflowReadStamp(id: string): Promise<WorkflowReadStamp | undefined>;
  projectHead(id: string): Promise<ProjectHead | undefined>;
  projectHistory(query: ProjectHistoryQuery): Promise<ProjectHistoryRead>;
  projectCreationReceipt(opId: string): Promise<ProjectCreationReceipt | undefined>;
  commitProject(encoded: string, creation?: ProjectCreationKey): Promise<ProjectCommitResult>;
  maintainProjects(request: ProjectMaintenance): Promise<ProjectMaintenanceResult>;
  listProjects(): Promise<ProjectSummary[]>;
  listAssets(projectId: string): Promise<Asset[]>;
  agentProjectState(projectId: string, receiptId: string): Promise<AgentState>;
  guardedReceipt(projectId: string, opId: string): Promise<ProjectCommitContext>;
  workflowProjectState(projectId: string, receiptId?: string, viewId?: string, projectOpId?: string): Promise<WorkflowState>;
  saveWorkflowView(request: WorkflowViewSave): Promise<boolean>;
};

async function read<T>(stores: string | string[], request: (transaction: IDBTransaction) => () => T): Promise<T> {
  const db = await openProjectDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(stores);
    const result = request(transaction);
    transaction.oncomplete = () => {
      try { resolve(result()); } catch (error) { reject(error); }
    };
    transaction.onabort = () => reject(transaction.error ?? new Error("无法读取本机工程库。"));
  });
}

function webGet<T>(store: ReadStore, id: string): Promise<T | undefined> {
  return read(store, (transaction) => {
    const request = transaction.objectStore(store).get(id);
    return () => request.result;
  });
}

const viewKeyEncoder = new TextEncoder();

function assertWorkflowViewSaveScope(projectId: string, id: string, generation: number, runVersion: number) {
  const error = new Error("Invalid workflow view write.");
  if (id.length > 8192 || viewKeyEncoder.encode(id).length > 8192 ||
      [generation, runVersion].some(version => !Number.isSafeInteger(version) || version < 1)) throw error;
  let parts: unknown;
  try { parts = JSON.parse(id); } catch { throw error; }
  if (!Array.isArray(parts) || parts.length !== 4 || parts[0] !== projectId || JSON.stringify(parts) !== id ||
      parts.some(part => typeof part !== "string" || !part || viewKeyEncoder.encode(part).length > 512 || /[\uD800-\uDFFF]/u.test(part))) throw error;
}

const web: LibraryBackend = {
  get<S extends ReadStore>(store: S, id: string) {
    const read = webGet<ReadStoreValues[S]>(store, id);
    return read.then(row => publicIdbRow(store, row));
  },
  projectHead(id) {
    return webGet<ProjectHead>("projects", id);
  },
  readWorkflowReadStamp: readWorkflowReadStampIdb,
  guardedReceipt: readGuardedReceipt,
  projectHistory: readProjectHistoryIdb,
  maintainProjects: maintainProjectsIdb,
  projectCreationReceipt: readProjectCreationIdb,
  commitProject(encoded, creation) {
    return commitBrowserProject(encoded, creation);
  },
  listProjects() {
    return read("projects", (transaction) => {
      const summaries: ProjectSummary[] = [];
      const request = transaction.objectStore("projects").openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        summaries.push(projectSummary(cursor.value));
        cursor.continue();
      };
      return () => summaries;
    });
  },
  listAssets(projectId) {
    return listProjectAssetsIdb(projectId, (payloads) => assetsFromPayloads(payloads, projectId));
  },
  agentProjectState(projectId, receiptId) {
    return read(["projects", "agentReceipts"], (transaction) => {
      const project = transaction.objectStore("projects").get(projectId);
      const receipt = transaction.objectStore("agentReceipts").get(receiptId);
      return () => ({ project: project.result, receipt: receipt.result });
    });
  },
  workflowProjectState(projectId, receiptId, viewId, projectOpId) {
    const stores = ["projects", "workflowRuns"];
    if (receiptId !== undefined) stores.push("workflowReceipts");
    if (viewId !== undefined) stores.push("workflowViews");
    if (projectOpId !== undefined) stores.push("projectCommitReceipts");
    return read(stores, (transaction) => {
      const project = transaction.objectStore("projects").get(projectId);
      const run = transaction.objectStore("workflowRuns").get(projectId);
      const receipt = receiptId === undefined ? undefined : transaction.objectStore("workflowReceipts").get(receiptId);
      const view = viewId === undefined ? undefined : transaction.objectStore("workflowViews").get(viewId);
      const projectReceipt = projectOpId === undefined ? undefined
        : transaction.objectStore("projectCommitReceipts").get(projectReceiptId(projectId, projectOpId));
      return () => ({ project: project.result, run: publicIdbRow("workflowRuns", run.result), receipt: receipt?.result, view: view?.result, projectReceipt: projectReceipt?.result });
    });
  },
  async saveWorkflowView({ id, projectId, image, generation, runVersion }) {
    assertWorkflowViewSaveScope(projectId, id, generation, runVersion);
    return projectIdbTransaction<boolean>(["projects", "workflowRuns", "workflowViews"], "readwrite", (work, done) => {
      const { transaction } = work;
      const project = transaction.objectStore("projects").get(projectId);
      const run = transaction.objectStore("workflowRuns").get(projectId);
      const views = transaction.objectStore("workflowViews");
      const existing = views.getKey(id);
      work.after([project, run, existing], () => {
        if (project.result?.generation !== generation || run.result?.run?.runVersion !== runVersion ||
            existing.result !== undefined) return done(false);
        if (run.result.run.schemaVersion !== 2) throw new Error("Workflow view references require schemaVersion 2.");
        if (!workflowViewKeys(run.result, projectId)?.has(id)) throw new Error("Invalid workflow view write.");
        // Preserve the encoded bytes through native SQLite's decode and re-encode.
        if (!storableWorkflowImage(image) || btoa(atob(image.data)) !== image.data) {
          throw new Error("Workflow view must be a valid PNG.");
        }
        views.add({ id, projectId, image: { mimeType: image.mimeType, data: image.data } });
        done(true);
      });
    });
  },
};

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

export function encodeProjectAsset(asset: Asset): Extract<ProjectPayload, { kind: "asset" }>["value"] {
  const { projectId: _owner, ...value } = serializeAsset(asset);
  return toProjectJson(value) as Extract<ProjectPayload, { kind: "asset" }>["value"];
}

function decodeAsset(asset: SerializedAsset): Asset {
  return {
    ...asset,
    versions: asset.versions.map((version) => ({
      ...version,
      blocks: version.blocks.map(({ entity, ...block }) => entity ? { ...block, entity: Uint8Array.from(entity) } : block),
    })),
  };
}

function assetsFromPayloads(payloads: ProjectPayload[], projectId: string): Asset[] {
  return payloads.flatMap(payload => payload.kind === "asset"
    ? [decodeAsset({ ...payload.value as unknown as Omit<SerializedAsset, "projectId">, projectId })] : []);
}

function decode<S extends ReadStore>(store: S, value: unknown): ReadStoreValues[S] {
  return decodePersistenceRow(store, value) as ReadStoreValues[S];
}

type Invoke = <T>(command: string, args: Record<string, unknown>) => Promise<T>;

function desktop(invoke: Invoke): LibraryBackend {
  return {
    async get<S extends ReadStore>(store: S, id: string) {
      const [value] = await invoke<unknown[]>("library_get", { keys: [{ store, id }] });
      if (value == null) return undefined;
      return decode(store, value);
    },
    async readWorkflowReadStamp(workflowReadStamp) {
      return await invoke<WorkflowReadStamp | null>("library_get", { workflowReadStamp }) ?? undefined;
    },
    async guardedReceipt(id, opId) {
      const [current, run, receipt] = await invoke<[ProjectHead | null, ActiveWorkflowState | null, ProjectCommitReceipt | null]>("library_get", {
        keys: [{ store: "projects", id }, { store: "workflowRunGuard", id }, { store: "projectCommitReceipts", id: projectReceiptId(id, opId) }],
      });
      return { current, activeWorkflow: run ?? undefined, receipt: receipt ?? undefined };
    },
    async projectHead(id) {
      const [row] = await invoke<[ProjectHead | null]>("library_get", { keys: [{ store: "projects", id }] });
      return row ?? undefined;
    },
    projectHistory({ projectHistory, attachmentRefs }) {
      return invoke("library_get", { projectHistory, ...(attachmentRefs !== undefined && { attachmentRefs }) });
    },
    async projectCreationReceipt(opId) {
      const receipt = await invoke<ProjectCreationReceipt | null>("library_get", { creationOpId: opId });
      return receipt ?? undefined;
    },
    commitProject(encoded, creation) {
      return invoke("library_commit", { projectCommit: encoded, ...(creation && { projectCreation: creation }) });
    },
    maintainProjects(request) {
      return invoke("library_commit", { projectMaintenance: JSON.stringify(request) });
    },
    listProjects() {
      return invoke<ProjectSummary[]>("library_list", { store: "projects" });
    },
    async listAssets(projectId) {
      return (await invoke<SerializedAsset[]>("library_list", { store: "assets", projectId })).map(decodeAsset);
    },
    async agentProjectState(projectId, receiptId) {
      const [project, receipt] = await invoke<[ProjectHead | null, StoredAgentReceipt | null]>("library_get", {
        keys: [{ store: "projects", id: projectId }, { store: "agentReceipts", id: receiptId }],
      });
      return { project: project ?? undefined, receipt: receipt ?? undefined };
    },
    async workflowProjectState(projectId, receiptId, viewId, projectOpId) {
      const keys: { store: ReadStore; id: string }[] = [{ store: "projects", id: projectId }, { store: "workflowRuns", id: projectId }];
      if (receiptId !== undefined) keys.push({ store: "workflowReceipts", id: receiptId });
      if (viewId !== undefined) keys.push({ store: "workflowViews", id: viewId });
      if (projectOpId !== undefined) keys.push({ store: "projectCommitReceipts", id: projectReceiptId(projectId, projectOpId) });
      const [project, run, ...extra] = await invoke<[ProjectHead | null, unknown, ...unknown[]]>("library_get", { keys });
      const receipt = receiptId === undefined ? undefined : extra.shift();
      const view = viewId === undefined ? undefined : extra.shift();
      return {
        project: project ?? undefined,
        run: run == null ? undefined : decode("workflowRuns", run),
        receipt: receipt == null ? undefined : decode("workflowReceipts", receipt),
        view: (view ?? undefined) as StoredWorkflowView | undefined,
        projectReceipt: (extra[0] ?? undefined) as ProjectCommitReceipt | undefined,
      };
    },
    saveWorkflowView(request) {
      return invoke("library_save_workflow_view", { request });
    },
  };
}

function resolveWorkflowRow<T extends { run: WorkflowRun }>(row: T | undefined): T | undefined {
  if (!row) return;
  const humanApproval = workflowHumanApproval(row.run);
  return row.run.humanApproval === humanApproval ? row : { ...row, run: { ...row.run, humanApproval } };
}

function withProjectReads(backend: LibraryBackend) {
  return {
    ...backend,
    async get<S extends ReadStore>(store: S, id: string) {
      const row = await backend.get(store, id);
      if (!isWorkflowRunStore(store)) return row;
      return resolveWorkflowRow(row as StoredWorkflowRun | StoredWorkflowReceipt | undefined) as ReadStoreValues[S] | undefined;
    },
    async workflowProjectState(...args: Parameters<LibraryBackend["workflowProjectState"]>) {
      const state = await backend.workflowProjectState(...args);
      return { ...state, run: resolveWorkflowRow(state.run), receipt: resolveWorkflowRow(state.receipt) };
    },
    projectCommitReceipt(projectId: string, opId: string) {
      return backend.get("projectCommitReceipts", projectReceiptId(projectId, opId));
    },
    projectPayload(id: string) {
      return backend.get("projectPayloads", id);
    },
  };
}

const webStorage = withProjectReads(web);

export function libraryStorage() {
  const host = getNativeBridge();
  return host ? withProjectReads(desktop(host.invoke.bind(host))) : webStorage;
}

export function readWorkflowReadStamp(projectId: string) {
  return libraryStorage().readWorkflowReadStamp(projectId);
}
