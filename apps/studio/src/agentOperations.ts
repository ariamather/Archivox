import { EditOperationError, editError, readOpId, type EditReceipt } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { getNativeBridge } from "./nativeBridge.ts";
import { projectCommitDigest, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { readAgentOperation, recordAgentOperation, type AgentOperationResult } from "./storage.ts";
import { workflowDigest } from "./workflowRunState.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import { workflowCreationReceiptId, type ExecutionReceipt } from "./workflowExecutionStorage.ts";

export type AgentAuthority = {
  projectId: string;
  owner: string;
  windowId: string;
  mountId?: string;
  caller?: Exclude<WorkflowCaller, "user">;
  verify: () => void;
};

type Entry = AgentOperationResult & { pending?: true };
type Session = Map<string, Entry>;
const libraries = new WeakMap<object, Map<string, Session>>();
const projectHandoffs = new WeakMap<object, Session>();
const locks = new Map<string, Promise<unknown>>();
const sessionLimit = 16;
const receiptLimit = 128;

export function agentLibrary() {
  return getNativeBridge() ?? globalThis;
}

export function ownerKey(authority: AgentAuthority) {
  return JSON.stringify([authority.projectId, authority.owner]);
}

export function windowKey(authority: AgentAuthority) {
  return JSON.stringify([ownerKey(authority), authority.windowId]);
}

export async function agentOperationKey(authority: AgentAuthority, opId: string) {
  return "op:" + await workflowDigest([ownerKey(authority), opId]);
}

/** Creation moves the authorization from the saved origin to a target in the same library. */
export async function agentCreationKey(authority: AgentAuthority, opId: string) {
  return "create:" + await workflowDigest([authority.owner, opId]);
}

function session(authority: AgentAuthority, create: boolean) {
  const library = agentLibrary();
  let book = libraries.get(library);
  if (!book) libraries.set(library, book = new Map());
  const key = windowKey(authority);
  let current = book.get(key);
  if (!current && create) {
    const oldest = Array.from(book).find(([, entries]) => !Array.from(entries.values()).some(entry => entry.pending));
    if (book.size >= sessionLimit && oldest) book.delete(oldest[0]);
    if (book.size >= sessionLimit) throw editError("operation_busy", "Too many Agent sessions have pending operations.");
    book.set(key, current = new Map());
  }
  return current;
}

function reserve(entries: Session, entry: Entry) {
  if (entries.size >= receiptLimit) {
    const oldest = Array.from(entries).find(([, previous]) => !previous.pending);
    if (!oldest) throw editError("operation_busy", "Too many pending Agent operations.");
    entries.delete(oldest[0]);
  }
  entries.set(entry.receipt.opId, entry);
}

function handoffKey(authority: AgentAuthority, opId: string) {
  return JSON.stringify([ownerKey(authority), opId]);
}

function memoryHandoffKey(authority: AgentAuthority, opId: string) {
  return JSON.stringify([handoffKey(authority, opId), authority.mountId]);
}

function rememberProjectHandoff(authority: AgentAuthority, target: string, entry: Entry) {
  const library = agentLibrary();
  let handoffs = projectHandoffs.get(library);
  if (!handoffs) projectHandoffs.set(library, handoffs = new Map());
  const key = memoryHandoffKey({ ...authority, projectId: target }, entry.receipt.opId);
  if (handoffs.size >= receiptLimit && !handoffs.has(key)) handoffs.delete(handoffs.keys().next().value!);
  handoffs.set(key, entry);
}

function findProjectHandoff(authority: AgentAuthority, opId: string) {
  return projectHandoffs.get(agentLibrary())?.get(memoryHandoffKey(authority, opId));
}

function workflowReceiptId(projectId: string, kind: "start" | "final", operation: string) {
  return JSON.stringify([projectId, "workflow-" + kind + ":" + operation]);
}

async function readWorkflowOperation(authority: AgentAuthority, opId: string, key: string): Promise<AgentOperationResult | undefined> {
  if (!authority.caller) return;
  const storage = libraryStorage();
  const operation = await workflowDigest(key);
  const final = await storage.get("workflowReceipts", workflowReceiptId(authority.projectId, "final", operation));
  const row = final ?? await storage.get("workflowReceipts", workflowReceiptId(authority.projectId, "start", operation));
  if (!row) return;
  const { result, operation: saved } = row as ExecutionReceipt & { operation?: AgentOperationResult };
  if (saved) return { ...saved, result };
  const after = typeof result?.revision === "number" ? result.revision : undefined;
  return { digest: row.digest, result, receipt: {
    opId, projectId: authority.projectId, action: "workflow.step", scope: "durable",
    status: final ? "committed" : "unknown", after, resultRef: row.run.runId, replayed: false,
  } };
}

async function readCreationOperation(authority: AgentAuthority, opId: string): Promise<AgentOperationResult | undefined> {
  const row = await libraryStorage().projectCreationReceipt(await agentCreationKey(authority, opId));
  const operation = (row?.receipt.result as { operation?: AgentOperationResult } | undefined)?.operation;
  if (!row || !operation || operation.receipt.opId !== opId ||
      operation.receipt.projectId !== authority.projectId && row.receipt.projectId !== authority.projectId) return;
  return { digest: row.requestDigest, result: row.receipt.projectId, receipt: { ...operation.receipt,
    after: row.receipt.after?.generation, resultRef: row.receipt.projectId } };
}

async function readStoredOperation(authority: AgentAuthority, key: string) {
  const stored = await readAgentOperation(authority.projectId, authority.owner, key);
  if (stored) {
    if (stored.receipt.status !== "unknown") return stored;
    return await readAgentOperation(authority.projectId, authority.owner, key + ":done") ??
      await recoverWorkflowCreation(authority, key) ?? await recoverDeletion(key, stored) ?? stored;
  }
}

async function readDurable(authority: AgentAuthority, opId: string, key: string) {
  const stored = await readStoredOperation(authority, key);
  if (stored) return stored;
  return await readCreationOperation(authority, opId) ??
    await readWorkflowMutation(authority, opId, key) ?? await readWorkflowAttachment(authority, key) ??
    await readProjectOperation(authority.projectId, key);
}

async function readWorkflowMutation(authority: AgentAuthority, opId: string, key: string) {
  return await readWorkflowOperation(authority, opId, key) ?? recoverWorkflowCreation(authority, key);
}

function skippedRender(saved?: AgentOperationResult): saved is AgentOperationResult & { receipt: { action: "scene_render"; status: "expired" } } {
  return saved?.receipt.action === "scene_render" && saved.receipt.status === "expired";
}

async function operationAttempt(authority: AgentAuthority, opId: string, key: string, digest?: string) {
  let durable = await readDurable(authority, opId, key);
  let skipped: AgentOperationResult | undefined;
  // A committed intent with an expired completion proves that its file adapter was never invoked.
  while (skippedRender(durable)) {
    if (digest !== undefined && durable.digest !== digest) throw editError("op_id_conflict", "This opId already names a different request.");
    skipped = durable;
    key = "op:render:" + await workflowDigest([key, "retry"]);
    durable = await readStoredOperation(authority, key);
  }
  return { key, durable, skipped };
}

async function readProjectOperation(projectId: string, key: string): Promise<AgentOperationResult | undefined> {
  const saved = await libraryStorage().projectCommitReceipt(projectId, key);
  const operation = (saved?.result as { operation?: AgentOperationResult } | undefined)?.operation;
  if (!operation) return;
  const after = saved?.after?.generation;
  const result = operation.result && typeof operation.result === "object" && "revision" in operation.result && after !== undefined
    ? { ...operation.result, revision: after } : operation.result;
  return { ...operation, result, receipt: { ...operation.receipt, before: saved?.before?.generation, after } };
}

async function recoverDeletion(key: string, intent: AgentOperationResult) {
  const target = intent.receipt.resultRef;
  if (intent.receipt.action === "project.delete" && target) return readProjectOperation(target, key);
}

async function readWorkflowAttachment(authority: AgentAuthority, key: string) {
  if (!authority.caller) return;
  const id = "workflow-reference:" + await projectCommitDigest(key);
  return readProjectOperation(authority.projectId, id);
}

async function recoverWorkflowCreation(authority: AgentAuthority, key: string): Promise<AgentOperationResult | undefined> {
  const saved: ExecutionReceipt | undefined = await libraryStorage().get("workflowReceipts", workflowCreationReceiptId(authority.projectId, key));
  if (saved?.operation && saved.result) return { ...saved.operation, result: saved.result };
}

export async function readEditReceipt(authority: AgentAuthority, input: { opId: string }): Promise<EditReceipt> {
  const opId = readOpId(input.opId);
  authority.verify();
  const stored = await latestOperationReceipt(authority, opId);
  authority.verify();
  const receipt = stored?.receipt ?? session(authority, false)?.get(opId)?.receipt ?? findProjectHandoff(authority, opId)?.receipt;
  return receipt ? { ...receipt } : { opId, projectId: authority.projectId, status: "unknown", replayed: false };
}

async function latestOperationReceipt(authority: AgentAuthority, opId: string) {
  const { durable, skipped } = await operationAttempt(authority, opId, await agentOperationKey(authority, opId));
  return durable ?? skipped;
}

function serialize<T>(key: string, run: () => Promise<T>, browserKey: string | Promise<string> = key) {
  const active = locks.get(key);
  const next = (async () => {
    if (active) await active.catch(() => undefined);
    return typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request("archivox-agent:" + await browserKey, run) : run();
  })();
  locks.set(key, next);
  return next.finally(() => { if (locks.get(key) === next) locks.delete(key); });
}

function replay<T>(saved: AgentOperationResult, digest: string, action: string, restore?: (saved: AgentOperationResult) => T | Promise<T>,
  resume?: () => Promise<T>) {
  if (saved.digest !== digest || saved.receipt.action !== action) {
    throw editError("op_id_conflict", "This opId already names a different request.");
  }
  if (saved.receipt.status === "unknown") {
    if (resume) return resume();
    throw editError("result_unknown", "Check the receipt and saved workspace before making another request.");
  }
  return restore ? restore(saved) : saved.result as T;
}

export type OperationInput = { opId: string; action: string; args: unknown; digest?: string };
export type OperationContext = { key: string; digest: string; receipt: EditReceipt };

/** A concurrent writer can commit the same logical request with different prepared bytes. */
export async function recoverProjectOperation(authority: AgentAuthority, request: OperationContext, action: string) {
  authority.verify();
  const saved = await readProjectOperation(authority.projectId, request.key).catch(() => undefined);
  authority.verify();
  if (saved) return { result: replay<unknown>(saved, request.digest, action), receipt: saved.receipt };
}

/** One resolved action owns the stable key. The effect writer supplies any durable receipt. */
export async function runAgentOperation<T>(authority: AgentAuthority, input: OperationInput,
  perform: (operation: OperationContext) => Promise<{ result: T; receipt: EditReceipt; cachedResult?: unknown }>,
  restore?: (saved: AgentOperationResult) => T | Promise<T>, resume?: () => Promise<T>): Promise<T> {
  const opId = readOpId(input.opId);
  authority.verify();
  const operationKey = agentOperationKey(authority, opId);
  // Reserve the local queue before hashing so a concurrent retry cannot overtake the first apply.
  return serialize(handoffKey(authority, opId), async () => {
    const [key, digest] = await Promise.all([operationKey, input.digest ?? workflowDigest([input.action, input.args])]);
    authority.verify();
    const attempt = await operationAttempt(authority, opId, key, digest);
    authority.verify();
    const entries = session(authority, true)!;
    const cached = entries.get(opId);
    const prior = attempt.durable ?? cached ?? findProjectHandoff(authority, opId);
    if (prior) {
      const original = !restore && cached?.digest === prior.digest && cached.receipt.status === prior.receipt.status ? cached : prior;
      return replay(original, digest, input.action, restore, resume);
    }
    const receipt = { opId, projectId: authority.projectId, action: input.action, status: "unknown", replayed: false } as const;
    reserve(entries, { digest, receipt, pending: true });
    try {
      const effect = await perform({ key: attempt.key, digest, receipt });
      entries.set(opId, { digest, receipt: effect.receipt, result: effect.cachedResult ?? effect.result });
      return effect.result;
    } catch (error) {
      if (error instanceof EditOperationError && error.code === "result_unknown") {
        entries.set(opId, { digest, receipt: { ...receipt, scope: "session" } });
      } else entries.delete(opId);
      throw error;
    }
  }, operationKey);
}

export function markPreviewReceipt(authority: AgentAuthority, opId: string, status: "expired" | "discarded" | "committed") {
  const saved = session(authority, false)?.get(opId);
  if (saved?.receipt.status === "staged") saved.receipt = { ...saved.receipt, status };
}

function effectResult(result: unknown) {
  if (!result || typeof result !== "object") return result;
  return Object.fromEntries(Object.entries(result).filter(([key]) => !["data", "image", "images", "base64", "content"].includes(key)));
}

async function writeIntent(authority: AgentAuthority, key: string, result: AgentOperationResult,
  source: ProjectHead | Promise<ProjectHead | undefined> = libraryStorage().projectHead(authority.projectId)) {
  const head = await source;
  authority.verify();
  if (!head) throw editError("stale_guards", "The bound project is no longer available.");
  return recordAgentOperation(head, authority.owner, key, result, authority.verify);
}

type GuardedSave<T> = {
  save: (claim: (head: ProjectHead) => Promise<void>) => Promise<T>;
  started: () => boolean;
};
type SessionEffect<T> = ((key: string) => Promise<T>) | GuardedSave<T>;

async function claimSessionEffect(authority: AgentAuthority, key: string, result: AgentOperationResult, head?: ProjectHead) {
  const claimed = await writeIntent(authority, key, result, head);
  if (claimed.replayed) throw editError("result_unknown", "This external effect may already have happened. Check its receipt.");
}

function unknownEffect(error: unknown) {
  const detail = error instanceof Error ? error.message : "The effect did not return a result.";
  return editError("result_unknown", detail + " Check the current workspace before trying again.");
}

async function runGuardedSave<T>(authority: AgentAuthority, key: string, result: AgentOperationResult,
  effect: GuardedSave<T>) {
  let claimed = false;
  try {
    return await effect.save(async head => {
      await claimSessionEffect(authority, key, result, head);
      claimed = true;
    });
  } catch (error) {
    if (effect.started()) throw unknownEffect(error);
    if (claimed) {
      // The slot is still held and the boundary confirms no file adapter was invoked.
      const settlement = { ...authority, verify() {} };
      await writeIntent(settlement, key + ":done", { ...result, receipt: { ...result.receipt, status: "expired" } });
    }
    throw error;
  }
}

async function performSessionEffect<T>(authority: AgentAuthority, mode: "session" | "external", key: string,
  result: AgentOperationResult, perform: SessionEffect<T>) {
  const lock = "effect:" + windowKey(authority);
  if (typeof perform !== "function") return serialize(lock, () => runGuardedSave(authority, key, result, perform));
  if (mode === "external") await claimSessionEffect(authority, key, result);
  try {
    return mode === "external" ? await serialize(lock, () => perform(key)) : await perform(key);
  } catch (error) {
    throw unknownEffect(error);
  }
}

/** Records intent before entering an effect that cannot join a project write transaction. */
export async function runSessionAgentAction<T>(authority: AgentAuthority, input: OperationInput, mode: "session" | "external",
  perform: SessionEffect<T>, check?: () => void | Promise<void>): Promise<T> {
  return runAgentOperation(authority, input, async ({ key, receipt, digest }) => {
    await check?.();
    const base = { ...receipt, scope: mode === "external" ? "durable" : "session" } as const;
    const result = await performSessionEffect(authority, mode, key, { digest, receipt: base }, perform);
    if (mode === "external" && input.action === "navigation.play_tour" && result && typeof result === "object" &&
        "status" in result && (result.status === "rendering" || result.status === "playing")) {
      return { result, receipt: base };
    }
    const status = typeof result === "object" && result && (
      "downloaded" in result && result.downloaded === false || "deleted" in result && result.deleted === false ||
      "error" in result && result.error
    ) ? "declined" : "committed";
    const saved = { ...base, status } as const;
    const cachedResult = mode === "external" ? effectResult(result) : undefined;
    if (mode === "external") await writeIntent(authority, key + ":done", { digest, receipt: saved, result: cachedResult });
    if (input.action === "project.select" && status === "committed" && result && typeof result === "object" &&
        "switched" in result && result.switched === true && "projectId" in result && typeof result.projectId === "string") {
      const receipt = { ...saved, resultRef: result.projectId };
      rememberProjectHandoff(authority, result.projectId, { digest, receipt, result: { ...result, switched: false } });
      return { result, receipt };
    }
    return { result, receipt: saved, cachedResult };
  }, mode === "external" ? saved => saved.result && typeof saved.result === "object"
    ? { ...saved.result, replayed: true } as T : saved.result as T : undefined);
}

export async function claimUncertainOperation(authority: AgentAuthority, operation: OperationContext, resultRef?: string,
  result?: unknown) {
  const { key, digest, receipt } = operation;
  const saved = await writeIntent(authority, key, { digest, result, receipt: { ...receipt, scope: "durable", resultRef } });
  if (saved.replayed) throw editError("result_unknown", "The effect may already have happened. Check its receipt.");
}
