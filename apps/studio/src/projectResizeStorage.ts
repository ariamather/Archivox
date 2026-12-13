import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import type { SceneQueryHandle } from "../../../packages/core/src/index.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { projectCommitDigest, projectHeadToken, projectPath, projectReceiptId, toProjectJson,
  type ProjectCommitReceipt, type ProjectCommitResult, type ProjectHead, type ProjectHistoryRead,
  type ProjectJson, type ProjectPayload, type ProjectRefs } from "./projectPersistenceProtocol.ts";
import { ProjectResizeError, validateProjectResizeEligibility, validateProjectResizeScope, validateProjectShrink,
  type ProjectResizeScope } from "./projectResize.ts";
import { projectSizeFits, readProjectSize, sameProjectSize } from "./projectSize.ts";
import { prepareProjectWrite, projectHeadAfterWrite, ProjectWriteUnconfirmedError, requireProjectCommit, sameProjectScene,
  submitProjectWrite, type ConfirmedProjectScene, type PreparedProjectWrite } from "./projectWriteSet.ts";
import type { Size } from "./scene.ts";
import type { AgentOperationResult } from "./storage.ts";

type ResizeDimensions = { previousSize: Size; size: Size; changed: boolean };
export type ProjectResizeReply = ResizeDimensions & {
  projectId: string;
  name: string;
  revision: number;
  switched: false;
  history: { cursor: number; length: number };
};

type ResizeChange = ResizeDimensions & { head: ProjectHead; generation: number; historyLength: number };
type ResizeOrigin = { kind: "user" } | {
  kind: "agent";
  key: string;
  buildOperation: (change: ResizeChange) => AgentOperationResult & { result: ProjectResizeReply };
};

export type ProjectResizeRequest = {
  scene: ConfirmedProjectScene;
  query: SceneQueryHandle;
  target: Size;
  source?: { id: string; size: Size };
  readScope: () => ProjectResizeScope;
  /** The caller holds the saving lock and verifies its live session, writer and requester. */
  verifyCurrent: () => void;
  origin: ResizeOrigin;
};

type ResizeEvidence = ResizeDimensions & { receipt: ProjectCommitReceipt };
export type ProjectResizeCommit = ResizeEvidence & ({ status: "confirmed"; head: ProjectHead } | { status: "superseded" });

const refs = ["sourceId", "assetsId", "programStateId", "inspectionId", "referenceAssetsId"] as const satisfies (keyof ProjectRefs)[];

function sameResizeHead(saved: ProjectHead | undefined, head: ProjectHead): boolean {
  return !!saved && saved.id === head.id && saved.generation === head.generation && sameProjectScene(saved, head) &&
    saved.latestEditId === head.latestEditId && saved.cursor === head.cursor && saved.blockRevision === head.blockRevision &&
    refs.every(ref => saved[ref] === head[ref]) && sameWorkflowValue(saved.summary, head.summary);
}

function staleResize() {
  return editError("stale_guards", "The saved project changed. Reopen the resize form or read scene_state before retrying.");
}

function unknownResize() {
  return editError("result_unknown", "The resize result is unconfirmed. Reconcile the saved project before resubmitting, or check edit_receipt and retry with identical arguments and opId.");
}

function verifyConfirmedScene({ head, history }: ConfirmedProjectScene, query: SceneQueryHandle) {
  let token;
  try {
    token = query.token;
  } catch {
    throw staleResize();
  }
  if (head.summary.archived || history.version !== head.cursor || history.revision !== head.revision ||
      history.blockRevision !== head.blockRevision || token.projectId !== head.id || token.confirmedGeneration !== head.generation ||
      token.confirmedRevision !== head.revision || token.draftRevision !== head.revision ||
      token.cursor !== head.cursor || token.blockRevision !== head.blockRevision) throw staleResize();
}

function invalidData(reason: string) {
  return new ProjectResizeError("project_resize_invalid_data", reason, { reason });
}

function readAttachment<K extends "inspection" | "programState">(
  rows: NonNullable<ProjectHistoryRead>, id: string | null, kind: K,
) {
  if (id === null) return undefined;
  const payload = rows.payloads?.find((item): item is Extract<ProjectPayload, { kind: K }> => item.id === id && item.kind === kind);
  if (!payload) throw invalidData(`The saved ${kind} attachment is missing. Reopen the project before shrinking.`);
  return payload;
}

async function validateRetainedHistory(request: ProjectResizeRequest, target: Size) {
  const { scene: { head, history }, query, source } = request;
  const rows = await libraryStorage().projectHistory({ projectHistory: head.id, attachmentRefs: ["inspectionId", "programStateId"] })
    .catch(() => { throw invalidData("The retained history or its attachments could not be read. Reopen the project before shrinking."); });
  if (!rows || !sameResizeHead(rows.head, head)) throw staleResize();
  let path;
  try {
    path = projectPath(rows.head, rows.edits);
  } catch {
    throw invalidData("The retained history path is inconsistent. Reopen the project before shrinking.");
  }
  if (rows.base.baseId !== head.baseId || path.length !== history.latestVersion) {
    throw invalidData("The base or retained history does not match the confirmed scene. Reopen the project before shrinking.");
  }
  if (head.sourceId && (source?.id !== head.sourceId || !source.size)) {
    throw invalidData("The original blueprint dimensions are unavailable. Reopen the project before shrinking.");
  }
  const recipes = readAttachment(rows, head.programStateId, "programState")?.value;
  const inspection = readAttachment(rows, head.inspectionId, "inspection")?.value;
  const navigation = inspection?.spawn || inspection?.route ? await import("./agentNavigation.ts") : undefined;
  verifyConfirmedScene(request.scene, query);
  validateProjectShrink({ target, previous: head.summary.size, base: rows.base, path, query,
    sourceSize: head.sourceId ? source?.size : undefined, recipes, inspection, navigation });
}

function prepareAgentResult(origin: ResizeOrigin, change: ResizeChange) {
  if (origin.kind === "user") return undefined;
  const operation = origin.buildOperation(change);
  const { head, generation, historyLength, previousSize, size, changed } = change;
  const expected: ProjectResizeReply = { projectId: head.id, name: head.summary.title, revision: generation, switched: false,
    history: { cursor: head.cursor, length: historyLength }, previousSize, size, changed };
  const receipt = operation.receipt;
  if (!sameWorkflowValue(operation.result, expected) || receipt.projectId !== head.id || receipt.action !== "project.resize" ||
      receipt.status !== "committed" || receipt.scope !== "durable" ||
      (receipt.before !== undefined && receipt.before !== head.generation) ||
      (receipt.after !== undefined && receipt.after !== generation)) {
    throw new Error("The agent resize reply does not match the prepared update.");
  }
  return toProjectJson({ operation });
}

function validateResizeReceipt(receipt: ProjectCommitReceipt | undefined, write: PreparedProjectWrite, digest: string,
  change: ResizeChange, result: ProjectJson | undefined) {
  const before = projectHeadToken(change.head);
  const after = { ...before, generation: change.generation };
  return !!receipt && receipt.id === projectReceiptId(write.projectId, write.opId) && receipt.projectId === write.projectId &&
    receipt.opId === write.opId && receipt.requestDigest === digest && sameWorkflowValue(receipt.before, before) &&
    sameWorkflowValue(receipt.after, after) && receipt.createdProjectId === undefined && sameWorkflowValue(receipt.result, result);
}

function confirmedResize(change: ResizeChange, receipt: ProjectCommitReceipt, updated: number) {
  const { previousSize, size, changed } = change;
  const head = projectHeadAfterWrite(change.head, receipt, { updated, summary: { size } });
  return { status: "confirmed" as const, head, receipt, previousSize, size, changed };
}

async function recoverResize(write: PreparedProjectWrite, digest: string, change: ResizeChange, updated: number,
  operation: ProjectJson | undefined, failure: Error): Promise<ProjectResizeCommit> {
  // A guarded retry can be refused even when these exact bytes committed earlier.
  const state = await libraryStorage().workflowProjectState(write.projectId, undefined, undefined, write.opId)
    .catch(() => { throw failure; });
  const { projectReceipt: receipt, project } = state;
  if (!receipt) throw failure;
  if (receipt.requestDigest !== digest) {
    // The keyed agent layer can distinguish a logical replay from changed input.
    throw editError("op_id_conflict", "This opId already names a different prepared request.");
  }
  if (!validateResizeReceipt(receipt, write, digest, change, operation)) throw unknownResize();
  const result = confirmedResize(change, receipt, updated);
  if (sameResizeHead(project, result.head)) return result;
  const { previousSize, size, changed } = result;
  return { status: "superseded", receipt, previousSize, size, changed };
}

/** Commits only the size summary. Session adoption and logical keyed replay belong to the callers. */
export async function commitProjectResize(request: ProjectResizeRequest): Promise<ProjectResizeCommit> {
  const { scene: { head, history }, query, origin, readScope, verifyCurrent } = request;
  const size = readProjectSize(request.target);
  const verify = () => {
    verifyCurrent();
    verifyConfirmedScene(request.scene, query);
    validateProjectResizeScope(size, readScope());
  };

  verify();
  const { project, run } = await libraryStorage().workflowProjectState(head.id);
  if (!sameResizeHead(project, head)) throw staleResize();
  validateProjectResizeEligibility(head.summary, history.workflowState(), !!run && !run.archived);

  const previousSize = head.summary.size;
  if (!projectSizeFits(previousSize, size)) await validateRetainedHistory(request, size);
  const changed = !sameProjectSize(previousSize, size);
  const change = { head, previousSize, size, changed, generation: head.generation + Number(changed), historyLength: history.latestVersion };
  const updated = Date.now();
  const operation = prepareAgentResult(origin, change);
  const write = prepareProjectWrite({
    projectId: head.id, opId: origin.kind === "agent" ? origin.key : crypto.randomUUID(), expected: projectHeadToken(head),
    expectedWorkflow: null, writeOrigin: origin.kind, mutation: { kind: "update", summary: { size }, updated }, result: operation,
  });
  const digest = await projectCommitDigest(write.encoded);

  verify();
  let result: ProjectCommitResult;
  try {
    result = await submitProjectWrite(write, verify);
  } catch (error) {
    if (!(error instanceof ProjectWriteUnconfirmedError)) throw error;
    return recoverResize(write, digest, change, updated, operation, unknownResize());
  }
  if (!result) return recoverResize(write, digest, change, updated, operation, unknownResize());
  if (result.status === "conflict" || result.status === "opIdReused") {
    const failure = result.status === "conflict" ? staleResize()
      : editError("op_id_conflict", "This opId already names a different prepared request.");
    return recoverResize(write, digest, change, updated, operation, failure);
  }
  const receipt = requireProjectCommit(result);
  if (result.status === "replayed" || !validateResizeReceipt(receipt, write, digest, change, operation)) {
    return recoverResize(write, digest, change, updated, operation, unknownResize());
  }
  return confirmedResize(change, receipt, updated);
}
