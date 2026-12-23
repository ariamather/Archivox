import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { isSiteUnitAction, publicUnitReceipt, siteUnitKey, unitEvidenceError, type SiteUnitWrite, type UnitReceipt } from "./projectStore/siteUnitEvidence.ts";
import { EditOperationError, editError, readOpId, type EditReceipt } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { getNativeBridge } from "./nativeBridge.ts";
import type { DesktopAgentEvent } from "./projectStore/desktopAdapter.ts";
import { isIdentifier, sameProjectExpected, sameProjectGuard, type ProjectHead } from "./projectStore/records.ts";
import { readSiteCreation, SiteOperation } from "./projectStore/sites.ts";
import {
  bindAgentWrite, captureAgentResultRead, readAgentCreationEvidence, readAgentProjectEvidence,
  readAgentSideEvidence, readAgentWorkflowEvidence, recordAgentOperation, type AgentOperationResult,
} from "./projectStore/agentWrites.ts";
import { AgentEvidenceProjectUnreadable, type ProjectLiveScope } from "./projectStore/scope.ts";
import { workflowDigest } from "./workflowRunState.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import type { ConfirmedBuildContext } from "./agent/buildSnapshot.ts";
import { checkedSiteProposalResult, proposalUnknown, siteProposalAction,
  type SiteProposalReceipt, type SiteProposalWrite } from "./projectStore/siteProposal.ts";

export type AgentAuthority = {
  projectId: string;
  owner: string;
  windowId: string;
  mountId?: string;
  caller?: Exclude<WorkflowCaller, "user">;
  signal?: AbortSignal;
  desktopEvent?: DesktopAgentEvent;
  fileSave?: import("./projectFiles.ts").FileSaveBoundary;
  beforeDelivery?: (check: () => Promise<void>) => void;
  verify: () => void;
};

type Entry = AgentOperationResult & { pending?: true; unresolved?: EditOperationError };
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

export function rememberProjectHandoff(authority: AgentAuthority, target: string, entry: AgentOperationResult) {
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

export function isProjectCreationHandoff(authority: AgentAuthority, opId: string, source: string) {
  const receipt = findProjectHandoff(authority, opId)?.receipt;
  return receipt?.action === "project.create" && receipt.opId === opId && receipt.projectId === source &&
    receipt.resultRef === authority.projectId && receipt.scope === "durable" && receipt.status === "committed";
}

function skippedRender(saved?: AgentOperationResult): saved is AgentOperationResult & { receipt: { action: "scene_render"; status: "expired" } } {
  return saved?.receipt.action === "scene_render" && saved.receipt.status === "expired";
}

export function siteCreationProof(key: string, digest: string, id: string) {
  return workflowDigest(["site.create", key, digest, id]);
}

async function settleSiteCreation(key: string, saved: AgentOperationResult, scope: ProjectLiveScope) {
  const { receipt, digest } = saved;
  const id = receipt.resultRef;
  if (!isIdentifier(id)) throw editError("result_unknown", "The Site creation target could not be authenticated.");
  let head;
  try {
    head = await readSiteCreation(id, await siteCreationProof(key, digest, id), new SiteOperation(scope.signal, scope.verifyCurrent));
  } catch {
    scope.signal.throwIfAborted();
    scope.verifyCurrent();
    throw editError("result_unknown", "The saved Site creation could not be verified.");
  }
  return head ? { ...saved, receipt: { ...receipt, status: "committed" as const }, result: id } : saved;
}

export async function readUnitOperationEvidence(authority: AgentAuthority, opId: string) {
  const ops = await getProjectStorageOperations();
  const event = authority.caller === "mcp" ? authority.desktopEvent : undefined;
  const scope = { signal: authority.signal ?? new AbortController().signal, verifyCurrent: authority.verify };
  try {
    return await ops.readSiteUnitEvidence(authority.owner, opId, event, scope);
  } catch (error) {
    scope.signal.throwIfAborted();
    scope.verifyCurrent();
    if (error instanceof EditOperationError) throw error;
    unitEvidenceError();
  }
}

async function operationAttempt(authority: AgentAuthority, opId: string, key: string, digest?: string, action?: string) {
  const unit = await readUnitOperationEvidence(authority, opId);
  if (unit) return { key, durable: unit, skipped: undefined };
  const read = await captureAgentResultRead(authority, opId, key, digest);
  async function side(sideKey: string) {
    if (!read) return;
    const row = await readAgentSideEvidence(read, sideKey);
    const operation = row?.row.operation;
    if (isSiteUnitAction(operation?.receipt.action)) unitEvidenceError();
    if (operation?.receipt.status !== "unknown") return operation;
    if (operation.receipt.action === "site.create") return settleSiteCreation(sideKey, operation, read.scope);
    return (await readAgentSideEvidence(read, sideKey + ":done"))?.row.operation ?? operation;
  }
  let durable = await side(key);
  if (!durable && read) {
    durable = await readAgentProjectEvidence(read, action) ??
      (authority.caller ? await readAgentWorkflowEvidence(read, action) : undefined);
  }
  // Guard Site actions against project creation keys before entering their writer.
  if (!durable && (!getNativeBridge() || !action || action === "project.create" ||
      action === "site.create" || action === "site.open" || action === siteProposalAction || isSiteUnitAction(action))) {
    const creation = await captureAgentResultRead(authority, opId, await agentCreationKey(authority, opId), digest);
    if (creation?.saved != null) durable = await readAgentCreationEvidence(creation);
  }
  let skipped: AgentOperationResult | undefined;
  // A committed intent with an expired completion proves that its file adapter was never invoked.
  while (skippedRender(durable)) {
    if (digest !== undefined && durable.digest !== digest) throw editError("op_id_conflict", "This opId already names a different request.");
    skipped = durable;
    key = "op:render:" + await workflowDigest([key, "retry"]);
    durable = await side(key);
  }
  if (!durable && read?.saved && !skipped) {
    throw editError("result_unknown", "The original operation is retained but its result is unavailable under the current guards.");
  }
  return { key, durable, skipped };
}

export function agentProjectWriteAuthority(authority: AgentAuthority, route: ProjectLiveScope) {
  return bindAgentWrite(authority, route, attempt => {
    const { head, operation, expectedWorkflow, facts } = attempt;
    const row = facts.sides?.rows[0];
    const value = row?.store === "agentReceipts" ? row.value as { operation?: AgentOperationResult } : undefined;
    const receipt = value?.operation?.receipt;
    if (!head || head.id !== authority.projectId || operation.kind !== "none" || !expectedWorkflow || expectedWorkflow.archived ||
        !sameProjectExpected(facts.expected, head) || !sameProjectGuard(expectedWorkflow, facts.activeWorkflow) ||
        facts.sides?.rows.length !== 1 || facts.sides.checks.length !== 1 ||
        receipt?.action !== "workflow.create" || receipt.resultRef !== expectedWorkflow.runId ||
        receipt.status !== "committed" || receipt.scope !== "durable" || receipt.projectId !== head.id ||
        receipt.opId !== attempt.logicalOpId || value?.operation?.digest !== facts.agent?.requestDigest) {
      throw editError("stale_guards", "Workflow opening settlement requires the exact active workflow and a stationary Agent commit.");
    }
    return {};
  });
}

export async function readEditReceipt(authority: AgentAuthority, input: { opId: string }): Promise<EditReceipt> {
  const opId = readOpId(input.opId);
  authority.verify();
  const unknown: EditReceipt = { opId, projectId: authority.projectId, status: "unknown", replayed: false };
  let stored;
  try {
    stored = await latestOperationReceipt(authority, opId);
  } catch (error) {
    if (error instanceof AgentEvidenceProjectUnreadable) {
      authority.signal?.throwIfAborted();
      authority.verify();
      return unknown;
    }
    if (!(error instanceof EditOperationError && error.code === "result_unknown")) throw error;
  }
  authority.verify();
  const local = session(authority, false)?.get(opId);
  const receipt = stored?.receipt ?? (local?.receipt.scope !== "durable" ? local?.receipt : undefined) ?? findProjectHandoff(authority, opId)?.receipt;
  return receipt ? isSiteUnitAction(receipt.action) ? publicUnitReceipt(receipt as UnitReceipt, false) : { ...receipt } : unknown;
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

function checkOperationInput(saved: AgentOperationResult, digest: string, action: string) {
  if (saved.digest !== digest || saved.receipt.action !== action) {
    throw editError("op_id_conflict", "This opId already names a different request.");
  }
}

function replay<T>(saved: AgentOperationResult, digest: string, action: string, restore?: (saved: AgentOperationResult) => T | Promise<T>,
  resume?: (saved: AgentOperationResult) => Promise<T>) {
  checkOperationInput(saved, digest, action);
  if (saved.receipt.status === "unknown") {
    if (resume) return resume(saved);
    throw editError("result_unknown", "Check the receipt and saved workspace before making another request.");
  }
  return restore ? restore(saved) : saved.result as T;
}

export type OperationInput = { opId: string; action: string; args: unknown; digest?: string };
export type OperationContext = { key: string; originalKey?: string; digest: string; receipt: EditReceipt; authority?: AgentAuthority };

/** A concurrent writer can commit the same logical request with different prepared bytes. */
export async function recoverProjectOperation(authority: AgentAuthority, request: OperationContext, action: string) {
  authority.verify();
  const read = await captureAgentResultRead(authority, request.receipt.opId, request.key, request.digest);
  const saved = read && await readAgentProjectEvidence(read, action);
  authority.verify();
  if (saved) return { result: replay<unknown>(saved, request.digest, action), receipt: saved.receipt };
}

export async function recoverSiteProposal(authority: AgentAuthority, request: OperationContext) {
  const read = await captureAgentResultRead(authority, request.receipt.opId, request.key, request.digest);
  const saved = read && (await readAgentSideEvidence(read, request.key))?.row.operation;
  if (saved) {
    if (saved.receipt.action !== siteProposalAction) throw editError("op_id_conflict", "This opId already names a different request.");
    checkedSiteProposalResult(saved);
    return saved;
  }
  if (read?.saved) throw proposalUnknown();
}

export async function commitSiteProposal(authority: AgentAuthority, request: OperationContext, head: ProjectHead,
  route: ProjectLiveScope, write: SiteProposalWrite, receiptRoute: ProjectLiveScope) {
  const { key, digest, receipt } = request;
  const { siteId, siteRev } = write.result;
  const committed: SiteProposalReceipt = { ...receipt, scope: "durable", status: "committed", resultRef: siteId, siteRev };
  const expected = { digest, receipt: committed, result: write.result };
  const bound = bindAgentWrite(authority, route, ({ facts, head: source, operation, logicalOpId }) => {
    if (source !== head || operation.kind !== "none" || !sameProjectExpected(facts.expected, head) ||
        logicalOpId !== receipt.opId || facts.agent?.operationId !== key || facts.agent.requestDigest !== digest ||
        facts.sides?.rows.length !== 1 || facts.sides.checks.length !== 1 || facts.creation || facts.libraryAction ||
        head.summary.archived || head.summary.workflowMode === "strict_replication") {
      throw editError("stale_guards", "The layout publication no longer matches the authenticated writer.");
    }
    if (facts.activeWorkflow && !facts.activeWorkflow.archived) {
      throw editError("workflow_active", "Archive the active workflow before changing the Site layout.");
    }
    write.verifyCurrent();
    return { siteProposal: write };
  }, { receiptRoute });
  const outcome = await recordAgentOperation(head, authority.owner, key, expected, bound);
  if (!outcome.operation) throw proposalUnknown();
  checkedSiteProposalResult(outcome.operation);
  return { saved: outcome.operation, replayed: outcome.replayed, wrote: outcome.wrote };
}

/** One resolved action owns the stable key. The effect writer supplies any durable receipt. */
export async function runAgentOperation<T>(authority: AgentAuthority, input: OperationInput,
  perform: (operation: OperationContext) => Promise<{ result: T; receipt: EditReceipt; cachedResult?: unknown }>,
  restore?: (saved: AgentOperationResult) => T | Promise<T>, resume?: (saved: AgentOperationResult) => Promise<T>): Promise<T> {
  const opId = readOpId(input.opId);
  authority.verify();
  const operationKey = agentOperationKey(authority, opId);
  // Reserve the local queue before hashing so a concurrent retry cannot overtake the first apply.
  const lockKey = siteUnitKey(authority.owner, opId);
  return serialize(lockKey, async () => {
    const [key, digest] = await Promise.all([operationKey, input.digest ?? workflowDigest([input.action, input.args])]);
    authority.verify();
    const attempt = await operationAttempt(authority, opId, key, digest, input.action);
    authority.verify();
    const entries = session(authority, true)!;
    const cached = entries.get(opId);
    if (!attempt.durable && cached?.receipt.scope === "durable") {
      checkOperationInput(cached, digest, input.action);
      throw editError("result_unknown", "Check the receipt and saved workspace before making another request.");
    }
    const prior = attempt.durable ?? cached ?? findProjectHandoff(authority, opId);
    if (prior) {
      if (cached?.unresolved && !attempt.durable) {
        checkOperationInput(cached, digest, input.action);
        throw cached.unresolved;
      }
      const result = await replay(prior, digest, input.action, restore, resume);
      if (attempt.durable?.receipt.status === "committed" || attempt.durable?.receipt.status === "declined") entries.set(opId, attempt.durable);
      return result;
    }
    const receipt = { opId, projectId: authority.projectId, action: input.action, status: "unknown", replayed: false } as const;
    reserve(entries, { digest, receipt, pending: true });
    try {
      const effect = await perform({ key: attempt.key, originalKey: key, digest, receipt, authority });
      entries.set(opId, { digest, receipt: effect.receipt, result: effect.cachedResult ?? effect.result });
      return effect.result;
    } catch (error) {
      if (input.action !== "site.create" && !isSiteUnitAction(input.action) && error instanceof EditOperationError && error.code === "result_unknown") {
        entries.set(opId, { digest, receipt: { ...receipt, scope: "session" }, unresolved: error, pending: true });
      } else entries.delete(opId);
      throw error;
    }
  }, lockKey);
}

export function markPreviewReceipt(authority: AgentAuthority, opId: string, status: "expired" | "discarded" | "committed") {
  const saved = session(authority, false)?.get(opId);
  if (saved?.receipt.status === "staged") saved.receipt = { ...saved.receipt, status };
}

function effectResult(result: unknown) {
  if (!result || typeof result !== "object") return result;
  return Object.fromEntries(Object.entries(result).filter(([key]) => !["data", "image", "images", "base64", "content"].includes(key)));
}

type GuardedSave<T> = {
  save: (claim: (head: ProjectHead) => Promise<void>, scope: ProjectLiveScope) => Promise<T>;
  started: () => boolean;
};
export type AgentEffectScope = ProjectLiveScope & Readonly<{ readBuild: () => ConfirmedBuildContext }>;
type SessionEffect<T> = ((key: string, scope?: AgentEffectScope) => Promise<T>) | GuardedSave<T>;
export type AgentEffectWriter = <T>(use: (scope: AgentEffectScope, readHead: () => ProjectHead) => Promise<T>) => Promise<T>;

async function writeIntent(authority: AgentAuthority, key: string, result: AgentOperationResult,
  head: ProjectHead, route: ProjectLiveScope, queryKey: string, userSettlement?: true, siteUnit?: SiteUnitWrite) {
  const bound = bindAgentWrite(authority, route, attempt => {
    if (attempt.head !== head || attempt.operation.kind !== "none" || attempt.facts.agent?.operationId !== key ||
        attempt.logicalOpId !== result.receipt.opId || attempt.facts.agent.requestDigest !== result.digest) {
      throw editError("stale_guards", "Operation registration changed its original request.");
    }
    if (siteUnit && !sameProjectGuard(attempt.facts.activeWorkflow, siteUnit.reservation.sourceWorkflow)) {
      throw editError("stale_guards", "The source workflow changed after Unit registration.");
    }
    return { siteUnit };
  }, { queryOperationId: queryKey, userSettlement });
  return recordAgentOperation(head, authority.owner, key, result, bound);
}

export function writeUnitOperation(authority: AgentAuthority, request: OperationContext, receipt: UnitReceipt,
  head: ProjectHead, route: ProjectLiveScope, proof: SiteUnitWrite) {
  const initial = proof.phase === "register";
  const key = request.key + (initial ? "" : ":done");
  return writeIntent(authority, key, { digest: request.digest, receipt, ...(initial && { result: proof.reservation }) },
    head, route, request.key, undefined, proof);
}

/** Authenticate the registered target even when another writer won the registration CAS. */
export async function registerSiteCreation(authority: AgentAuthority, request: OperationContext, id: string,
  head: ProjectHead, route: ProjectLiveScope) {
  const { key, digest, receipt } = request;
  const intent = { digest, receipt: { ...receipt, scope: "durable", resultRef: id } as const };
  const recorded = await writeIntent(authority, key, intent, head, route, key);
  const saved = recorded.operation;
  if (!saved || saved.receipt.status !== "unknown" || !isIdentifier(saved.receipt.resultRef)) {
    throw editError("result_unknown", "The Site creation target was not registered.");
  }
  return saved;
}

async function claimSessionEffect(authority: AgentAuthority, key: string, result: AgentOperationResult,
  head: ProjectHead, route: ProjectLiveScope, queryKey: string) {
  const claimed = await writeIntent(authority, key, result, head, route, queryKey);
  if (claimed.replayed) throw editError("result_unknown", "This external effect may already have happened. Check its receipt.");
}

function unknownEffect(error: unknown) {
  const detail = error instanceof Error ? error.message : "The effect did not return a result.";
  return editError("result_unknown", detail + " Check the current workspace before trying again.");
}

/** Records intent before entering an effect that cannot join a project write transaction. */
export async function runSessionAgentAction<T>(authority: AgentAuthority, input: OperationInput, mode: "session" | "external",
  perform: SessionEffect<T>, check?: () => void | Promise<void>, withWriter?: AgentEffectWriter,
  deliverReceipt?: (receipt: EditReceipt) => void): Promise<T> {
  if (mode === "external" && (input.action === "scene_render" || input.action === "project.export") &&
      getNativeBridge() && !authority.desktopEvent) {
    throw editError("stale_guards", "The native Agent request is missing or expired.");
  }
  return runAgentOperation(authority, input, async ({ key, originalKey, receipt, digest }) => {
    await check?.();
    const base = { ...receipt, scope: mode === "external" ? "durable" : "session" } as const;
    if (mode === "external") {
      if (!withWriter) throw editError("stale_guards", "The external effect requires a held project writer.");
      const result = await serialize("effect:" + windowKey(authority), () => withWriter((route, readHead) =>
        settleExternalEffect(authority, { key, originalKey, digest, receipt: base }, perform, route, readHead)));
      deliverReceipt?.(result.receipt);
      return result;
    }
    if (typeof perform !== "function") throw editError("stale_guards", "A guarded save requires a durable effect writer.");
    const result = await perform(key);
    const status = typeof result === "object" && result && (
      "downloaded" in result && result.downloaded === false || "deleted" in result && result.deleted === false ||
      "error" in result && result.error
    ) ? "declined" : "committed";
    const saved = { ...base, status } as const;
    if (input.action === "project.select" && status === "committed" && result && typeof result === "object" &&
        "switched" in result && result.switched === true && "projectId" in result && typeof result.projectId === "string") {
      const receipt = { ...saved, resultRef: result.projectId };
      rememberProjectHandoff(authority, result.projectId, { digest, receipt, result: { ...result, switched: false } });
      return { result, receipt };
    }
    return { result, receipt: saved };
  }, mode === "external" ? saved => {
    deliverReceipt?.({ ...saved.receipt, replayed: true });
    return saved.result && typeof saved.result === "object" ? { ...saved.result, replayed: true } as T : saved.result as T;
  } : undefined);
}

async function settleExternalEffect<T>(authority: AgentAuthority, operation: OperationContext, effect: SessionEffect<T>,
  route: AgentEffectScope, readHead: () => ProjectHead) {
  const { key, originalKey = key, digest, receipt } = operation;
  const intent = { digest, receipt };
  const head = readHead();
  let claimed = false;
  const claim = async (selected: ProjectHead) => {
    if (selected !== head || readHead() !== head) throw editError("stale_guards", "The export project changed.");
    await claimSessionEffect(authority, key, intent, head, route, originalKey);
    claimed = true;
  };
  let result: T | undefined;
  let error: unknown;
  try {
    if (typeof effect === "function") {
      await claim(head);
      result = await effect(key, route);
    } else result = await effect.save(claim, route);
  } catch (caught) { error = caught; }

  if (!claimed) {
    if (error) throw error;
    throw editError("stale_guards", "The file adapter did not claim the original request.");
  }
  if (receipt.action === "navigation.play_tour" && !error && result && typeof result === "object" && "status" in result &&
      (result.status === "rendering" || result.status === "playing")) return { result, receipt };

  let settlement = authority;
  let status: "committed" | "declined" | "expired";
  if (authority.desktopEvent) {
    const { DesktopAgentFileExpired, readDesktopAgentEffect } = await import("./projectStore/desktopAdapter.ts");
    // A deadline crossed during encoding means no file command was sent. An ambiguous IPC failure still needs native evidence.
    const outcome = error instanceof DesktopAgentFileExpired ? { event: authority.desktopEvent, status: "expired" as const } :
      await readDesktopAgentEffect(authority.desktopEvent, route).catch(() => null);
    if (!outcome) throw unknownEffect(error);
    const { event } = outcome;
    if (event.owner !== authority.owner || event.projectId !== authority.projectId) throw unknownEffect(error);
    settlement = { ...authority, desktopEvent: event, signal: route.signal, verify: route.verifyCurrent };
    status = outcome.status;
  } else if (error) {
    if (typeof effect === "function" || effect.started() || route.signal.aborted) throw unknownEffect(error);
    status = "expired";
  } else {
    status = result && typeof result === "object" && ("downloaded" in result && result.downloaded === false ||
      "deleted" in result && result.deleted === false || "error" in result && !!result.error) ? "declined" : "committed";
  }
  const saved = { ...receipt, status } as const;
  const cachedResult = status === "expired" ? undefined : effectResult(result);
  const recorded = await writeIntent(settlement, key + ":done", { digest, receipt: saved, result: cachedResult }, readHead(), route, originalKey, true);
  if (error) throw status === "expired" ? error : unknownEffect(error);
  authority.verify();
  return { result: result as T, receipt: recorded.operation!.receipt, cachedResult };
}
