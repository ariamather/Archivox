import type { SiteUnitWrite } from "./siteUnitEvidence.ts";
import type { SiteProposalWrite } from "./siteProposal.ts";
import type {
  ProjectRecordTransitionAuthority, ProjectCommitPreflightScope, ProjectRecordLibraryAction,
} from "./commit.ts";
import { type ProjectHead, type Commit, type ProjectRecordAgentBinding, isIdentifier, projectHeadToken } from "./records.ts";
import { type ProjectCreationKey, isProjectCreationOpId } from "../projectPersistenceProtocol.ts";
import type { ProjectRecordEditRequest } from "./prepareEdit.ts";
import type { ByteSource } from "../../../../packages/project-file/src/v6Container.ts";
import { sha256Hex, canonicalJsonBytes } from "../../../../packages/project-file/src/v6Records.ts";
import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import { getProjectStorageLifecycle } from "./binding.ts";
import type { openProjectLiveIdbConnection } from "./idb.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";
import { projectRecordStores } from "./idbPrimitives.ts";
import { projectDatabaseTransaction } from "../projectIdb.ts";

type EditAuthority = Omit<ProjectRecordTransitionAuthority, "origin" | "activeWorkflow" | "workflow"> & Readonly<{
  /** Workflow changes carry the transition facts used by the Web commit planner. */
  workflow: Omit<NonNullable<ProjectRecordTransitionAuthority["workflow"]>, "digest"> | null;
}>;

/** Capture under the actual writer, selection, protection and actor gates before preparing any data. */
export type StudioProjectWriteFacts = ProjectLiveWriteIntent & Readonly<{
  refsDigest: ProjectHead["refsDigest"] | null; activeWorkflow: Commit["guard"]; edit?: EditAuthority;
  readShrinkProof?: ProjectCommitPreflightScope["transition"]["readShrinkProof"]; libraryAction?: ProjectRecordLibraryAction;
  agent?: ProjectRecordAgentBinding & Readonly<{ initiatingProjectId?: string }>; creation?: ProjectCreationKey;
  sides?: ProjectRecordEditRequest["sides"]; result?: ProjectRecordEditRequest["result"]; siteUnit?: SiteUnitWrite; siteProposal?: SiteProposalWrite;
}>;

export type StudioProjectWriteScope = ProjectLiveScope & Readonly<{
  expiresAt?: number; legacyConsent?: { source: ByteSource; opId: string; used?: boolean }; facts: StudioProjectWriteFacts;
}>;

export type StudioProjectReceiptScope = ProjectLiveScope & Readonly<{
  operation: ProjectLiveOperation;
  /** Captured by the authenticated Agent route independently of the receipt and result. */
  agent?: StudioProjectWriteFacts["agent"]; creation?: ProjectCreationKey; libraryAction?: ProjectRecordLibraryAction;
}>;

export type StudioProjectWebPolicy = Readonly<{
  observeKey?(id: string): void;
  canReadProject(projectId: string): boolean;
  /** Authorize the authenticated Agent's library-wide lookup, including archived and deleted targets. */
  canReadCreation?(opId: string): boolean;
}>;

type DocumentAuthority = {
  database?: ReturnType<typeof openProjectLiveIdbConnection>;
  visibility: Set<string>;
  targets: Map<string, ProjectLiveScope>;
  creationReads: Map<string, Set<ProjectLiveScope>>;
};

export type StudioProjectLifecycle = ProjectLiveScope & Readonly<{
  web?: StudioProjectWebPolicy;
  document?: DocumentAuthority;
}>;

export function invalidStudioProjectOperation(message: string): never { throw new Error("Studio project operation: " + message); }

export function isScopeCurrent(scope: ProjectLiveScope) {
  try { scope.verifyCurrent(); return !scope.signal.aborted; }
  catch { return false; }
}

export function studioProjectScope(lifecycle: ProjectLiveScope, scope: ProjectLiveScope): ProjectLiveScope {
  if (lifecycle === scope) return lifecycle;
  const signal = AbortSignal.any([lifecycle.signal, scope.signal]);
  return { signal, verifyCurrent() {
    signal.throwIfAborted();
    lifecycle.verifyCurrent();
    scope.verifyCurrent();
  } };
}

export function sameStudioProjectCreation(left: ProjectCreationKey | undefined, right: ProjectCreationKey | undefined) {
  return left?.opId === right?.opId && left?.requestDigest === right?.requestDigest;
}

export function matchStudioProjectOperation(left: ProjectLiveOperation, right: ProjectLiveOperation) {
  return left.projectId === right.projectId && left.opId === right.opId && left.origin === right.origin;
}

export type StudioAgentRequestQuery = Readonly<{
  windowSessionId: string; initiatingProjectId: string; logicalOpId: string; operationId: string;
}>;

export type StudioAgentEvidenceSelector = Readonly<{ kind: "delete" } | { kind: "resize" } | { kind: "side"; sideOperationId: string }>;

export class AgentEvidenceProjectUnreadable extends Error {
  constructor() { super("Project Agent evidence authorization denied."); }
}

export function agentEvidenceAddress(query: StudioAgentRequestQuery, sideOperationId: string) {
  const id = JSON.stringify([query.initiatingProjectId, query.windowSessionId, sideOperationId]);
  return { id, opId: "agent-edit:" + sha256Hex(encoder.encode(id)) };
}

const encoder = new TextEncoder();

export function receiptActorId(value: unknown): value is string { return isIdentifier(value, 768); }

export function agentOperationRequestKey({ windowSessionId, initiatingProjectId, logicalOpId }: Omit<StudioAgentRequestQuery, "operationId">) {
  const owner = JSON.stringify([initiatingProjectId, windowSessionId]);
  return "op:" + sha256Hex(canonicalJsonBytes([owner, logicalOpId]));
}

export function checkedAgentRequestQuery(query: StudioAgentRequestQuery): StudioAgentRequestQuery {
  const { windowSessionId, initiatingProjectId, logicalOpId, operationId } = query;
  if (!receiptActorId(windowSessionId) || !receiptActorId(initiatingProjectId) ||
      !/^[A-Za-z0-9._:-]{1,128}$/u.test(logicalOpId)) throw new Error("Invalid project Agent request identity.");
  const expected = operationId.startsWith("create:") ?
    "create:" + sha256Hex(canonicalJsonBytes([windowSessionId, logicalOpId])) : agentOperationRequestKey(query);
  if (operationId !== expected) throw new Error("Invalid project Agent request key.");
  return Object.freeze({ windowSessionId, initiatingProjectId, logicalOpId, operationId });
}

export function captureStudioAgentRequestScope(query: StudioAgentRequestQuery, route: ProjectLiveScope) {
  route.signal.throwIfAborted();
  return { ...route, query: checkedAgentRequestQuery(query) };
}

export function authorizeStudioAgentRequest(query: StudioAgentRequestQuery, scope: ReturnType<typeof captureStudioAgentRequestScope>) {
  if (!sameWorkflowValue(scope.query, query)) throw new Error("Project Agent request scope does not match.");
  return scope.query;
}

export type ProjectLiveScope = Readonly<{
  signal: AbortSignal;
  /** Throw when the captured document, writer, selection, write domain or protection policy changes. */
  verifyCurrent(): void;
}>;

export function checkProjectLiveScope(scope: ProjectLiveScope) {
  scope.signal.throwIfAborted();
  scope.verifyCurrent();
}

export type ProjectLiveOperation = Pick<Commit, "projectId" | "opId" | "origin">;

export type ProjectLiveMutation = Readonly<
  | { kind: "create" | "delete" }
  | { kind: "move"; cursor: number }
  | { kind: "copy"; id: string; at: "current" | "latest" }
  | { kind: "replace"; branchId: string }
  | { kind: "append"; branchId?: string }
  | { kind: "update"; resize?: readonly [number, number, number]; archive?: boolean }
  | { kind: "none"; archive?: boolean }
>;

export type ProjectLiveWriteIntent = Pick<Commit, "projectId" | "opId" | "expected" | "origin"> &
  Readonly<{ mutation: ProjectLiveMutation }>;

export type ProjectLiveRecoveryScope = ProjectLiveScope & Partial<StudioProjectReceiptScope>;

/** Owned by the UI or authenticated workflow route and retained through receipt settlement. */
export type WorkflowLiveWriteScope = ProjectLiveScope;

export function workflowLiveReceiptScope(scope: WorkflowLiveWriteScope, projectId: string, opId: string,
  origin: Commit["origin"], agent?: StudioProjectWriteScope["facts"]["agent"]): StudioProjectReceiptScope {
  return Object.freeze({ signal: scope.signal, verifyCurrent: () => checkProjectLiveScope(scope),
    operation: Object.freeze({ projectId, opId, origin }), ...(agent && { agent: Object.freeze({ ...agent }) }) });
}

export function workflowLiveWriteScope(scope: WorkflowLiveWriteScope, receipt: StudioProjectReceiptScope, head: ProjectHead,
  row: ExecutionRow | undefined, kind: "none" | "update",
  evidence: Pick<StudioProjectWriteScope["facts"], "sides" | "result"> = {}): StudioProjectWriteScope {
  scope.signal.throwIfAborted();
  const activeWorkflow = row ? { runId: row.run.runId, runVersion: row.run.runVersion,
    ...(row.archived === true && { archived: true }) } : null;
  const facts: StudioProjectWriteScope["facts"] = Object.freeze({
    ...receipt.operation, expected: projectHeadToken(head), refsDigest: head.refsDigest, activeWorkflow, mutation: { kind }, agent: receipt.agent, ...evidence,
  });
  return { signal: receipt.signal, verifyCurrent: receipt.verifyCurrent, facts };
}

export function createProjectDocumentScope(lifetime: ProjectLiveScope, database: DocumentAuthority["database"]): StudioProjectLifecycle {
  const visibility = new Set<string>();
  const targets = new Map<string, ProjectLiveScope>();
  const creationReads = new Map<string, Set<ProjectLiveScope>>();
  const web = database && Object.freeze({
    observeKey(id: string) { visibility.add(id); },
    canReadProject(id: string) {
      const target = targets.get(id);
      return visibility.has(id) || (target !== undefined && isScopeCurrent(target));
    },
    canReadCreation(opId: string) {
      const scopes = creationReads.get(opId);
      if (!scopes) return false;
      for (const lookup of scopes) if (isScopeCurrent(lookup)) return true;
      return false;
    },
  });
  return Object.freeze({ ...lifetime, web, document: { database, visibility, targets, creationReads } });
}

function requireDocumentScope() {
  const lifecycle = getProjectStorageLifecycle();
  if (!lifecycle?.document) throw new Error("工作台存储未初始化。");
  checkProjectLiveScope(lifecycle);
  return { lifecycle, authority: lifecycle.document };
}

export function projectDocumentDatabase() {
  return getProjectStorageLifecycle()?.document?.database;
}

/** Bind an authenticated route to the document without changing its authority. */
export function projectDocumentScope(route?: ProjectLiveScope): ProjectLiveScope {
  const { signal, verifyCurrent } = requireDocumentScope().lifecycle;
  const document = { signal, verifyCurrent };
  return route ? studioProjectScope(document, route) : Object.freeze(document);
}

/** Refresh the whole catalog for listing, or a single physical key for direct access. */
export async function refreshProjectDocumentVisibility(route: ProjectLiveScope, projectId?: string) {
  const { authority } = requireDocumentScope();
  const scope = projectDocumentScope(route);
  checkProjectLiveScope(scope);
  if (!authority.database) return;
  const { db } = await authority.database;
  if (projectId !== undefined) return projectOccupied(db, authority, scope, projectId);
  for (const store of catalogStores) {
    for await (const id of projectLiveIdbProjectIds(db, store, scope.signal)) authority.visibility.add(id);
  }
}

/** Scan keys only. The page size bounds each transaction, including on libraries with many projects. */
export async function* projectLiveIdbProjectIds(db: IDBDatabase, store: "projects" | typeof projectRecordStores.heads, signal: AbortSignal) {
  const batch = 128;
  let after: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const ids: IDBValidKey[] = await projectDatabaseTransaction(db, store, "readonly", (work, done) => {
      const query = after === undefined ? null : IDBKeyRange.lowerBound(after, true);
      const page = work.transaction.objectStore(store).getAllKeys(query, batch);
      work.after([page], () => done(page.result));
    });
    for (const id of ids) {
      signal.throwIfAborted();
      if (typeof id !== "string") throw new Error("Invalid project IndexedDB migration project key");
      after = id;
      yield id;
    }
    if (ids.length < batch) return;
  }
}

/** V2 rows are read-only and a v3 deletion retains a tombstone. An occupied ID stays occupied. */
const catalogStores = ["projects", projectRecordStores.heads] as const;

async function projectOccupied(db: IDBDatabase, host: DocumentAuthority, scope: ProjectLiveScope, id: string) {
  if (host.visibility.has(id)) return true;
  const occupied = await projectDatabaseTransaction<boolean>(db, [...catalogStores], "readonly", (work, finish) => {
    const keys = catalogStores.map(store => work.transaction.objectStore(store).getKey(id));
    work.after(keys, () => finish(keys.some(key => key.result === id)));
  });
  scope.signal.throwIfAborted();
  if (occupied) host.visibility.add(id);
  return occupied;
}

/** Temporarily expose the route's reserved target for creation; the writer independently authorizes the mutation. */
export async function withProjectDocumentTarget<T>(projectId: string, opId: string, route: ProjectLiveScope,
  action: (scope: ProjectLiveScope) => Promise<T>): Promise<T> {
  const { authority: host } = requireDocumentScope();
  const end = new AbortController();
  const scope = studioProjectScope(projectDocumentScope(route), { signal: end.signal, verifyCurrent() { end.signal.throwIfAborted(); } });
  checkProjectLiveScope(scope);
  if (!projectId || !opId) throw new Error("新工程缺少操作标识。");
  if (host.database) {
    const { db } = await host.database;
    if (await projectOccupied(db, host, scope, projectId) || host.targets.has(projectId)) throw new Error("目标工程标识已被占用。");
    scope.verifyCurrent();
    host.targets.set(projectId, scope);
  }
  try {
    return await action(scope);
  } finally {
    end.abort();
    if (host.targets.get(projectId) === scope) host.targets.delete(projectId);
  }
}

/** Called only after the initiating Agent route verifies its exact derived creation key. */
export async function withProjectDocumentCreationLookup<T>(key: ProjectCreationKey, route: ProjectLiveScope,
  action: (scope: ProjectLiveScope, key: ProjectCreationKey) => Promise<T>): Promise<T> {
  const { authority: host } = requireDocumentScope();
  const captured = Object.freeze({ opId: key.opId, requestDigest: key.requestDigest });
  if (!isProjectCreationOpId(captured.opId) || !/^[a-f0-9]{64}$/u.test(captured.requestDigest)) {
    throw new Error("工程创建查询缺少有效的代理操作标识。");
  }
  const end = new AbortController();
  const scope = studioProjectScope(projectDocumentScope(route), { signal: end.signal, verifyCurrent() { end.signal.throwIfAborted(); } });
  checkProjectLiveScope(scope);
  const scopes = host.creationReads.get(captured.opId) ?? new Set<ProjectLiveScope>();
  host.creationReads.set(captured.opId, scopes);
  scopes.add(scope);
  try {
    return await action(scope, captured);
  } finally {
    end.abort();
    scopes.delete(scope);
    if (!scopes.size) host.creationReads.delete(captured.opId);
  }
}
