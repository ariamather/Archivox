import type { SiteUnitWrite } from "./siteUnitEvidence.ts";
import { checkedSiteProposalResult, siteProposalAction, type SiteProposalWrite } from "./siteProposal.ts";
import type { AgentAuthority } from "../agentOperations.ts";
import {
  type ProjectLiveScope, studioProjectScope, type StudioAgentRequestQuery, captureStudioAgentRequestScope,
  type StudioProjectWriteScope, checkedAgentRequestQuery, checkProjectLiveScope, type StudioProjectReceiptScope,
  withProjectDocumentCreationLookup, type StudioProjectWriteFacts, sameStudioProjectCreation,
  agentOperationRequestKey,
} from "./scope.ts";
import {
  editError, EditOperationError, type EditReceipt, type EditGuards, readOpId,
} from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import {
  type Commit, openProjectRecordHistory, ProjectRecordMetadataReader, type ProjectPathRecord,
  decodeProjectPathNode, validateProjectPathStep, moveProjectPath, projectPathMoveTitle,
  workflowReceiptRowDigest, type ProjectCommitReceipt, type ProjectHead, sameProjectGuard, type Expected,
  sameProjectExpected, projectHeadToken,
} from "./records.ts";
import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import type { ProjectLiveReader } from "./session.ts";
import { type BuildVolume, containsBuildPosition, buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import { integerInRange } from "../../../../packages/core/src/workflowNumbers.ts";
import { readHistoryEntryMeta, stepChanges, freezeHistoryValue } from "../../../../packages/core/src/historySteps.ts";
import { toProjectJson, projectCommitDigest, type ProjectCreationKey } from "../projectPersistenceProtocol.ts";
import { getProjectStorageOperations } from "./binding.ts";
import { parseCanonicalJson } from "../../../../packages/project-file/src/v6Records.ts";
import type { StudioProjectOperations } from "./operations.ts";
import {
  workflowCreationReceiptId, readWorkflowExecutionReceipt, type ExecutionReceipt,
} from "../workflowExecutionStorage.ts";
import { workflowDigest } from "../workflowRunState.ts";
import type { BuildContext } from "../buildContext.ts";
import {
  type ConfirmedProjectScene, matchingProjectHistory, ProjectWriteSupersededError, type ConfirmedSceneWrite,
  projectConflict, requireProjectCommit, matchesSavedHead, ProjectWriteUnconfirmedError,
  type ProjectSceneBinding, requireGeneration,
} from "../projectWriteSet.ts";
import {
  type ScopedEditContext, type MaterialReplacementRequest, type MaterialReplacementDiff,
  parseMaterialReplacementRequest, planMaterialReplacement,
} from "../../../../packages/agent-tools/src/index.ts";
import type { Size } from "../scene.ts";
import {
  type ScenePatch, type SceneHistory, SceneOverlay, clipBoundsFromBox, type SceneBlock,
} from "../../../../packages/core/src/index.ts";
import { coordinateKey, sameBlock } from "../../../../packages/core/src/sceneValues.ts";
import { equalWriteMask } from "../sceneReadGeometry.ts";
import { type StudioProjectEdit, studioEditMutation, type PreparedProjectLiveWrite } from "./prepareEdit.ts";
import type { ProjectRecordCreateInput } from "./edits.ts";
import { hydrateProjectRecordHistory } from "../historyMove.ts";
import { sameProjectSize } from "../projectSize.ts";
import { sameSceneHead } from "../../../../packages/core/src/renderProtocol.ts";
import { canRebaseSave } from "../projectSaveAdmission.ts";
import { agentShellWriteGuard } from "../agentShellWriteGuard.ts";
import type { WithSuccessor, ProjectRecordSubmission } from "./commit.ts";
import { replayWrite, submitOrRecover } from "./writeRecovery.ts";
import {
  type TemplateEditRequest, type TemplateEditDiff, parseTemplateEditRequest, planTemplateEdit,
} from "../../../../packages/agent-tools/src/template-edit.ts";
import {
  type BuildEditRequest, type BuildEditDiff, buildProjectBounds, parseBuildEditRequest, planBuildEdit,
} from "../../../../packages/agent-tools/src/build-edit.ts";
import {
  type BuildOperationsRequest, parseBuildOperationsRequest, planBuildOperations,
} from "../../../../packages/agent-tools/src/build-operations.ts";
import type { AgentProgramRecord } from "../agentProgramsStorage.ts";
import { sceneToolBudget, readToolMask, readForTool } from "../sceneToolRead.ts";
import type { Growth } from "../../../../packages/agent-tools/src/planGrowth.ts";

const currentRequest = new AbortController().signal;

export function agentReadScope(authority: AgentAuthority, writer?: ProjectLiveScope): AgentProjectScope {
  const route = { signal: authority.signal ?? writer?.signal ?? currentRequest, verifyCurrent: authority.verify };
  const scope = writer ? studioProjectScope(writer, route) : route;
  scope.signal.throwIfAborted();
  return Object.freeze({ ...scope, projectId: authority.projectId, owner: authority.owner });
}

export function agentRequestQuery(authority: AgentAuthority, logicalOpId: string, operationId: string): StudioAgentRequestQuery {
  return Object.freeze({ windowSessionId: authority.owner, initiatingProjectId: authority.projectId, logicalOpId, operationId });
}

export async function agentLookupScope(authority: AgentAuthority, query: StudioAgentRequestQuery, route: ProjectLiveScope) {
  route.signal.throwIfAborted();
  if (query.windowSessionId !== authority.owner || query.initiatingProjectId !== authority.projectId) {
    throw editError("owner_mismatch", "The receipt belongs to another Agent or project.");
  }
  return captureStudioAgentRequestScope(query, route);
}

type AgentWriteGrant = Readonly<{ edit?: StudioProjectWriteFactsEdit; siteUnit?: SiteUnitWrite; siteProposal?: SiteProposalWrite }>;

type StudioProjectWriteFactsEdit = StudioProjectWriteScope["facts"]["edit"];

export function bindAgentWrite(authority: AgentAuthority, writer: ProjectLiveScope,
  admit: (attempt: AgentProjectWriteAttempt) => AgentWriteGrant | Promise<AgentWriteGrant>,
  binding?: Readonly<{ queryOperationId?: string; userSettlement?: true; receiptRoute?: ProjectLiveScope }>): AgentProjectWriteAuthority {
  const scope = agentReadScope(authority, writer);
  const settlementScope = binding?.receiptRoute && agentReadScope(authority, binding.receiptRoute);
  const origin = binding?.userSettlement ? "user" : "agent";
  if (origin === "user" && getNativeBridge() && !authority.desktopEvent) {
    throw editError("stale_guards", "Native effect settlement requires its observed event.");
  }
  let accepted: AgentProjectWriteAttempt | undefined;
  return Object.freeze({ ...scope, origin, settlementScope,
    async authorize(attempt: AgentProjectWriteAttempt) {
      scope.signal.throwIfAborted();
      const { facts, logicalOpId, head } = attempt;
      const actor = facts.agent;
      if (!actor || actor.windowSessionId !== scope.owner || actor.initiatingProjectId !== scope.projectId ||
          facts.origin !== origin || Boolean(facts.creation) !== (head === null) ||
          (origin === "user" && (attempt.operation.kind !== "none" || actor.receiptOnly !== true)) ||
          head && head.id !== facts.projectId || accepted && accepted.facts.opId !== facts.opId) {
        throw editError("stale_guards", "The write no longer matches the authenticated Agent request.");
      }
      checkedAgentRequestQuery(agentRequestQuery(authority, logicalOpId, binding?.queryOperationId ?? actor.operationId));
      const { edit, siteUnit, siteProposal } = await admit(attempt);
      checkProjectLiveScope(scope);
      accepted = attempt;
      return { ...scope, edit, siteUnit, siteProposal };
    },
    async recoveryScope(input: Commit): Promise<StudioProjectReceiptScope> {
      const facts = accepted?.facts;
      if (!accepted || !facts?.agent || input.opId !== facts.opId || input.projectId !== facts.projectId) {
        throw editError("stale_guards", "The receipt is outside the Agent attempt.");
      }
      const query = agentRequestQuery(authority, accepted.logicalOpId, binding?.queryOperationId ?? facts.agent.operationId);
      const route = await agentLookupScope(authority, query, settlementScope ?? scope);
      return { ...route, operation: { projectId: input.projectId, opId: input.opId, origin: input.origin }, agent: facts.agent, creation: facts.creation, libraryAction: facts.libraryAction };
    },
    async verifyReplay(row: StoredAgentReceipt, operation: AgentOperationResult) {
      const { operationId } = row.receipt;
      const read = await captureAgentResultRead(authority, operation.receipt.opId, binding?.queryOperationId ?? operationId, operation.digest, scope);
      const saved = read && await readAgentSideEvidence(read, operationId);
      if (!saved || !sameWorkflowValue(saved.row, row)) throw editError("result_unknown", "The original Agent receipt could not be verified.");
      scope.signal.throwIfAborted();
    },
  });
}

const historicalSize = Object.freeze({ width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER, length: Number.MAX_SAFE_INTEGER });

async function openAgentHistory(reader: ProjectLiveReader, signal: AbortSignal) {
  const { branch, path, readNode } = await openProjectRecordHistory(reader, signal);
  const metadata = new ProjectRecordMetadataReader(historicalSize, ref => reader.readRecord(ref, signal),
    hash => reader.readRecordByHash(hash, signal), { signal });
  async function parent(node: ProjectPathRecord) {
    const ref = node.node.previous;
    return ref && decodeProjectPathNode(ref, await readNode(ref));
  }
  async function readStep(node: ProjectPathRecord, previous: ProjectPathRecord | null) {
    const step = await metadata.readStep(node.node.step);
    validateProjectPathStep(branch.base, previous, node, step);
    return step;
  }
  async function titleAt(position: number) {
    const move = await path(moveProjectPath(branch, position));
    const step = move.titleEdge ? await readStep(move.titleEdge, await parent(move.titleEdge)) : undefined;
    return projectPathMoveTitle(move, reader.head.summary.title, step);
  }
  return { branch, path, parent, readStep, titleAt };
}

export async function verifyAgentHistoryDomain(reader: ProjectLiveReader, target: number, range: BuildVolume | null,
  mask: ReadonlySet<string> | undefined, signal: AbortSignal) {
  const { head } = reader;
  if (!integerInRange(target, 0, head.latestVersion)) throw new RangeError("Unknown history position.");
  if ((!range && !mask) || target === head.cursor) return;
  const history = await openAgentHistory(reader, signal);
  const { from, to, touched } = await history.path(moveProjectPath(history.branch, target));
  if (!touched) return;
  const lower = Math.min(head.cursor, target);
  let node = target > head.cursor ? to.record : from.record;
  while (node && node.node.position > lower) {
    const previous = await history.parent(node);
    if (node.node.touchedCount !== (previous?.node.touchedCount ?? 0)) {
      const { step } = await history.readStep(node, previous);
      for (let i = 0; i < step.blockCount; i++) {
        const position = step.positionAt(i);
        if (range && !containsBuildPosition(range, position) || mask && !mask.has(buildPositionKey(position))) {
          throw new Error("This history change crosses the user’s locked area.");
        }
      }
    }
    node = previous;
  }
}

export async function readAgentHistoryLive(reader: ProjectLiveReader, args: Record<string, unknown>, signal: AbortSignal) {
  const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 256);
  if (!integerInRange(offset, 0) || !integerInRange(limit, 1, 1024)) throw new RangeError("Invalid history page.");
  const { cursor, latestVersion } = reader.head;
  const history = await openAgentHistory(reader, signal);
  const end = args.changeId === undefined ? Math.min(latestVersion, offset + limit) : latestVersion;
  const entries = [];
  let node = (await history.path(moveProjectPath(history.branch, end))).to.record;
  while (node && (args.changeId !== undefined || node.node.position > offset)) {
    const previous = await history.parent(node);
    const position = node.node.position;
    {
      const { step } = await history.readStep(node, previous);
      const meta = readHistoryEntryMeta(step.metadata.entry);
      const entry = { id: meta?.id ?? "change-" + position, label: meta?.label ?? "Edit " + position, author: meta?.author ?? "user", time: meta?.time ?? null };
      if (args.changeId !== undefined) {
        if (entry.id === args.changeId) {
          const total = step.blockCount;
          const deltas = [];
          for (const change of stepChanges(step, offset, Math.max(0, Math.min(limit, total - offset)))) {
            if (change.kind === "block") deltas.push({ at: change.position, before: (change.before ?? "air").replace(/^minecraft:/, ""),
              after: (change.after ?? "air").replace(/^minecraft:/, "") });
          }
          const beforeName = await history.titleAt(position - 1);
          return { ...entry, beforeName, afterName: meta?.title?.after ?? beforeName, recipeChanged: Boolean(meta?.marker), total, deltas,
            nextOffset: offset + deltas.length < total ? offset + deltas.length : null };
        }
      } else entries.push({ ...entry, position, blockChanges: step.blockCount, applied: position <= cursor, afterTitle: meta?.title?.after });
    }
    node = previous;
  }
  if (args.changeId !== undefined) throw new Error("Change is no longer retained.");
  let title = entries.length ? await history.titleAt(offset) : reader.head.summary.title;
  const page = entries.reverse().map(({ afterTitle, ...entry }) => {
    const beforeName = title;
    title = afterTitle ?? title;
    return { ...entry, beforeName, afterName: title };
  });
  return { cursor, entries: page, ...(end < latestVersion && { nextOffset: end }) };
}

export function compactAgentResult(row: StoredAgentReceipt) {
  if (!row.operation) throw new Error("The Agent side write has no domain receipt.");
  const { digest, receipt } = row.operation;
  return { kind: "agent-operation" as const, id: row.id, rowDigest: workflowReceiptRowDigest(row),
    operation: { digest, receipt: toProjectJson(receipt) } };
}

export async function captureAgentResultRead(authority: AgentAuthority, logicalOpId: string, operationId: string,
  expectedDigest?: string, writer?: ProjectLiveScope) {
  const query = agentRequestQuery(authority, logicalOpId, operationId);
  const scope = await agentLookupScope(authority, query, agentReadScope(authority, writer));
  const ops = await getProjectStorageOperations();
  const saved = await ops.readAgentRequestDigest(query, scope);
  scope.signal.throwIfAborted();
  if (expectedDigest !== undefined && saved !== null && saved !== expectedDigest) {
    throw editError("op_id_conflict", operationId.startsWith("create:") ? "该操作 ID 已用于不同的改动请求。" :
      "This opId already names a different request.");
  }
  const requestDigest = expectedDigest ?? saved;
  if (!requestDigest) return;
  const { windowSessionId, initiatingProjectId } = query;
  return { ops, query, scope, saved, agent: { windowSessionId, initiatingProjectId, operationId, requestDigest } };
}

type Read = NonNullable<Awaited<ReturnType<typeof captureAgentResultRead>>>;

function resultUnknown(): never {
  throw editError("result_unknown", "The durable Agent result could not be authenticated for the current request.");
}

function checkedEnvelope(value: unknown, read: Read, action?: string) {
  const operation = (value as { operation?: AgentOperationResult } | null)?.operation;
  const receipt = operation?.receipt;
  if (!operation || !receipt || !receipt.action || operation.digest !== read.agent.requestDigest || receipt.scope !== "durable" ||
      receipt.opId !== read.query.logicalOpId || receipt.projectId !== read.query.initiatingProjectId ||
      action !== undefined && receipt.action !== action) return resultUnknown();
  return operation;
}

export async function readAgentSideEvidence(read: Read, sideOperationId: string) {
  const { ops, query, scope, agent } = read;
  const id = agentReceiptId(query.initiatingProjectId, query.windowSessionId, sideOperationId);
  const row = await ops.sides.agentReceipt(query.initiatingProjectId, id, scope);
  const evidence = await ops.readAgentEvidence(query, agent.requestDigest, { kind: "side", sideOperationId }, scope);
  scope.signal.throwIfAborted();
  if (!evidence) {
    if (row) return resultUnknown();
    return;
  }
  if (!row) return resultUnknown();
  checkedEnvelope(row, read);
  if (row.operation?.receipt.action === siteProposalAction) {
    checkedSiteProposalResult(row.operation);
    try {
      if (!sameWorkflowValue(parseCanonicalJson(evidence.result), compactAgentResult(row))) resultUnknown();
    } catch { resultUnknown(); }
  }
  return { row, receipt: evidence.receipt, superseded: evidence.superseded };
}

export async function readAgentCreationEvidence(read: Read) {
  const { ops, agent, scope } = read;
  const key = { opId: agent.operationId, requestDigest: agent.requestDigest };
  return withProjectDocumentCreationLookup(key, scope, async route => {
    const saved = await ops.creationReceipt(key, route);
    if (!saved) return;
    if ("status" in saved) throw editError("op_id_conflict", "This opId already names a different request.");
    const { receipt } = saved;
    if (!receipt.after) return resultUnknown();
    const value = await ops.readReceiptResult(receipt, { ...route, agent, creation: key, operation: { projectId: receipt.projectId, opId: receipt.opId, origin: "agent" } });
    const operation = checkedEnvelope(parseCanonicalJson(value), read, "project.create");
    if (operation.receipt.status !== "committed") return resultUnknown();
    route.signal.throwIfAborted();
    return { ...operation, result: receipt.projectId, receipt: { ...operation.receipt,
      after: receipt.after.generation, resultRef: receipt.projectId } };
  });
}

async function readLedgerResult(ops: StudioProjectOperations, scope: StudioProjectReceiptScope) {
  const saved = await ops.receipt(scope.operation, scope);
  if (!saved) return;
  if (!saved.result) return resultUnknown();
  const result = parseCanonicalJson(await ops.readReceiptResult(saved, scope));
  scope.signal.throwIfAborted();
  return { result, saved };
}

export async function readAgentProjectEvidence(read: Read, action?: string) {
  const { ops, scope, query, agent } = read;
  if (!action || action === "project.delete") {
    const deleted = await ops.readAgentEvidence(query, agent.requestDigest, { kind: "delete" }, scope);
    if (deleted) {
      const operation = checkedEnvelope(parseCanonicalJson(deleted.result), read, "project.delete");
      if (operation.receipt.status !== "committed" || operation.receipt.resultRef !== deleted.receipt.projectId ||
          deleted.receipt.opId !== query.operationId || deleted.receipt.after !== null) return resultUnknown();
      scope.signal.throwIfAborted();
      return operation;
    }
  }
  if (action && action !== "project.resize") return;
  const result = await readLedgerResult(ops, { ...scope, agent, operation: { projectId: query.initiatingProjectId, opId: query.operationId, origin: "agent" } });
  if (result) return checkedResizeEvidence(result.result, result.saved, read);
  if (read.saved === null) return;
  const superseded = await ops.readAgentEvidence(query, agent.requestDigest, { kind: "resize" }, scope);
  if (superseded?.superseded) return checkedResizeEvidence(parseCanonicalJson(superseded.result), superseded.receipt, read);
}

function checkedResizeEvidence(value: unknown, saved: ProjectCommitReceipt, read: Read) {
  const operation = checkedEnvelope(value, read, "project.resize");
  const { receipt } = operation;
  const before = saved.before?.generation, after = saved.after?.generation;
  if (before === undefined || after === undefined) return resultUnknown();
  return { ...operation, receipt: { ...receipt, before, after } };
}

export async function readAgentWorkflowEvidence(read: Read, action?: string): Promise<AgentOperationResult | undefined> {
  const { ops, agent, query, scope } = read;
  const projectId = query.initiatingProjectId, key = query.operationId;
  const actor = { ...agent, receiptOnly: true as const };
  if (!action || action === "workflow.attach_reference") {
    const result = await readLedgerResult(ops, { ...scope, agent: actor, operation: { projectId, opId: "workflow-reference:" + await projectCommitDigest(key), origin: "workflow" } });
    if (result) return checkedEnvelope(result.result, read, "workflow.attach_reference");
  }
  if (!action || action === "workflow.create") {
    const id = workflowCreationReceiptId(projectId, key);
    const row = await readWorkflowExecutionReceipt(projectId, id, await projectCommitDigest(id), scope, actor);
    if (row) return { ...checkedEnvelope({ operation: row.operation }, read, "workflow.create"), result: row.result };
  }
  if (!action || action === "workflow.step") {
    const step = await workflowDigest(key);
    const id = JSON.stringify([projectId, "workflow-final:" + step]);
    const row = await readWorkflowExecutionReceipt(projectId, id, agent.requestDigest, scope, actor);
    if (row) return { ...checkedEnvelope({ operation: row.operation }, read, "workflow.step"), result: row.result };
    return readAgentWorkflowClaim(read, step);
  }
}

async function readAgentWorkflowClaim(read: Read, step: string): Promise<AgentOperationResult | undefined> {
  const { ops, agent, query, scope } = read;
  const projectId = query.initiatingProjectId;
  const id = JSON.stringify([projectId, "workflow-start:" + step]);
  const { project, run: live, receipt } = await ops.sides.workflowProjectState(projectId, scope, { receiptId: id });
  const claim: ExecutionReceipt | undefined = receipt;
  if (!claim) return;
  if (!project || !live || live.archived || claim.id !== id || claim.digest !== agent.requestDigest || claim.operation || claim.result ||
      claim.run.projectId !== projectId || claim.run.runId !== live.run.runId) return resultUnknown();
  await ops.checkWebWorkflowReceipts?.(projectId, scope, claim);
  scope.signal.throwIfAborted();
  return { digest: agent.requestDigest, receipt: { opId: query.logicalOpId, projectId, action: "workflow.step", scope: "durable", status: "unknown", resultRef: live.run.runId, replayed: false } };
}

type SceneContext = BuildContext & { projectScene: ConfirmedProjectScene; selectionRevision?: number };

export function agentEditorGrant(sessionId: string, build: SceneContext, route: ProjectLiveScope,
  selection?: ScopedEditContext, manualTarget: Size | null = null,
  entityPatch?: ScenePatch): NonNullable<StudioProjectWriteScope["facts"]["edit"]> {
  const { head } = build.projectScene;
  const history = matchingProjectHistory(head, build.projectScene);
  const state = history.workflowState();
  const parts = new Set([...(state.shellLock?.partIds ?? []), ...(state.scopeLock?.partIds ?? [])]);
  const entities = new Map(entityPatch?.cells.filter(({ before, after }) => before?.entity || after?.entity)
    .map(cell => [coordinateKey(cell.position), cell]));
  const session = { id: sessionId, selectionRequired: Boolean(selection?.selection), selection: selection?.selection ?? null, selectionMask: selection?.selectionMask && new Set(selection.selectionMask),
    selectionRevision: selection?.selectionRevision ?? build.selectionRevision ?? 0, writeDomainRevision: build.contextRevision, protectionRevision: head.revision, writeRange: build.writeRange, writeMask: build.writeMask && new Set(build.writeMask) };
  return { session, manualTarget, workflow: null, authorizeCell({ position, after }, before) {
    route.verifyCurrent();
    if (parts.size && state.ownership.some(part => part.spans.some(({ start, length, under }) => position.y === start.y &&
        position.z === start.z && position.x >= start.x && position.x < start.x + length &&
        (parts.has(part.partId) || under.some(layer => layer.partId && parts.has(layer.partId)))))) return "deny";
    if (before?.entity === undefined && after?.entity === undefined) return "allow";
    const approved = entities.get(coordinateKey(position));
    return approved && sameBlock(approved.before ?? undefined, before) && sameBlock(approved.after ?? undefined, after) ? "allowEntity" : "deny";
  } };
}

export function verifyAgentWriterScene(start: SceneContext, live: SceneContext, allowFinished = false, checkSelection = true) {
  if (live.projectScene.head !== start.projectScene.head || live.projectScene.history !== start.projectScene.history ||
      live.projectId !== start.projectId || live.contextRevision !== start.contextRevision || live.revision !== start.revision ||
      checkSelection && live.selectionRevision !== start.selectionRevision || live.blockCatalog !== start.blockCatalog ||
      live.templateDataVersion !== start.templateDataVersion || !sameWorkflowValue(live.writeRange, start.writeRange) ||
      !equalWriteMask(live.writeMask, start.writeMask)) throw editError("stale_guards", "The Agent write scene or domain changed.");
  if (live.finished && !allowFinished) throw editError("collaboration_finished", "Wait for a new user request.");
}

export function bindAgentSceneWrite(authority: AgentAuthority, writer: ProjectLiveScope, sessionId: string,
  start: SceneContext, read: () => SceneContext,
  { selection, entityPatch, settleComponentWrite = false }: {
    selection?: ScopedEditContext; entityPatch?: ScenePatch; settleComponentWrite?: boolean;
  } = {}) {
  const route = { signal: writer.signal, verifyCurrent() { writer.verifyCurrent(); verifyAgentWriterScene(start, read()); } };
  // A newer selection is independent of an already published component edit. Recovery still requires its signed receipt.
  const receiptRoute = settleComponentWrite ? { signal: writer.signal, verifyCurrent() {
    writer.verifyCurrent();
    verifyAgentWriterScene(start, read(), false, false);
  } } : undefined;
  return bindAgentWrite(authority, route, attempt => {
    if (attempt.head !== start.projectScene.head) throw editError("stale_guards", "The Agent write predecessor changed.");
    if (attempt.operation.kind !== "append") return {};
    return { edit: agentEditorGrant(sessionId, start, route, selection, null, entityPatch) };
  }, { receiptRoute });
}

export function requireAgentSceneHead(head: ProjectHead, scene: ConfirmedProjectScene | undefined) {
  if (!scene) throw editError("stale_guards", "Read the confirmed project before preparing an edit.");
  return matchingProjectHistory(head, scene);
}

/** Captured by the authenticated Agent entry point, including for durable reads after restart. */
export type AgentProjectScope = ProjectLiveScope & Readonly<{ projectId: string; owner: string; }>;

export type AgentProjectWriteAttempt = Readonly<{
  facts: Omit<StudioProjectWriteFacts, "edit">; head: ProjectHead | null;
  operation: StudioProjectEdit | Extract<ProjectRecordCreateInput, { kind: "blank"; origin: "agent" }>;
  /** The MCP request ID, independently available to the actor gate. Side keys can be namespaced or suffixed. */
  logicalOpId: string; expectedWorkflow?: Commit["guard"];
}>;

export type AgentProjectWriteAuthority = AgentProjectScope & Readonly<{
  /** Only the user effect settlement gate can select user origin. */
  origin: "agent" | "user";
  authorize(attempt: AgentProjectWriteAttempt): AgentAuthorizedWrite | Promise<AgentAuthorizedWrite>;
  settlementScope?: ProjectLiveScope;
  recoveryScope?(input: Commit): StudioProjectReceiptScope | Promise<StudioProjectReceiptScope>;
  verifyReplay?(row: StoredAgentReceipt,
    operation: AgentOperationResult): Promise<void>;
}>;

type AgentAuthorizedWrite = AgentProjectScope &
  Pick<StudioProjectWriteScope, "expiresAt"> &
  AgentWriteGrant;

/** The document host checks physical occupancy and keeps both reservations through settlement. */
export type AgentProjectCreationScope = AgentProjectScope & Readonly<{
  key: Readonly<ProjectCreationKey>;
  withCreationLookup<T>(key: ProjectCreationKey, route: ProjectLiveScope,
    action: (scope: ProjectLiveScope, key: ProjectCreationKey) => Promise<T>): Promise<T>;
}>;

export type AgentProjectCreationAuthority = AgentProjectCreationScope & AgentProjectWriteAuthority & Readonly<{
  withTarget<T>(projectId: string, opId: string, route: ProjectLiveScope,
    action: (scope: ProjectLiveScope) => Promise<T>): Promise<T>;
}>;

export function requireAgentProjectScope(scope: AgentProjectScope, projectId: string, owner: string) {
  if (!scope?.signal || scope.projectId !== projectId || scope.owner !== owner || !projectId || !owner) {
    throw editError("owner_mismatch", "改动请求属于另一个窗口或工程。");
  }
  scope.signal.throwIfAborted();
}

export async function authorizeAgentProjectWrite(authority: AgentProjectWriteAuthority, attempt: AgentProjectWriteAttempt,
  route: ProjectLiveScope): Promise<StudioProjectWriteScope> {
  if (typeof authority.authorize !== "function") throw editError("stale_guards", "Agent write authorization is missing.");
  const granted = await authority.authorize(attempt);
  requireAgentProjectScope(granted, authority.projectId, authority.owner);
  return { ...granted, ...studioProjectScope(route, granted),
    facts: { ...attempt.facts, edit: granted.edit, siteUnit: granted.siteUnit, siteProposal: granted.siteProposal } };
}

async function readAgentProjectCreationReceipt(key: ProjectCreationKey, authority: AgentProjectCreationScope,
  operation?: AgentOperationResult): Promise<ProjectCommitReceipt | undefined> {
  requireAgentProjectScope(authority, authority?.projectId, authority?.owner);
  const capture = Object.freeze({ ...key });
  if (!sameStudioProjectCreation(capture, authority.key) || typeof authority.withCreationLookup !== "function" ||
      !/^create:[a-f0-9]{64}$/u.test(capture.opId) || !/^[a-f0-9]{64}$/u.test(capture.requestDigest)) {
    throw editError("owner_mismatch", "This authorization does not cover the requested project creation key.");
  }
  const ops = await getProjectStorageOperations();
  return authority.withCreationLookup(capture, authority, async (scope, bound) => {
    if (!sameStudioProjectCreation(capture, bound)) throw editError("owner_mismatch", "The project creation key changed.");
    const saved = await ops.creationReceipt(capture, scope);
    scope.signal.throwIfAborted();
    requireAgentProjectScope(authority, authority.projectId, authority.owner);
    if (!saved) return;
    if ("status" in saved) throw editError("op_id_conflict", "该操作 ID 已用于不同的改动请求。");
    const { receipt } = saved;
    if (!sameStudioProjectCreation(capture, saved) || receipt.before !== null || receipt.after?.generation !== 1 ||
        receipt.createdProjectId !== undefined || receipt.result?.type !== 10 || receipt.replayGuard !== null) {
      throw editError("result_unknown", "The project creation receipt could not be verified.");
    }
    if (operation) {
      const value = await ops.readReceiptResult(receipt, { ...scope, creation: capture, operation: { projectId: receipt.projectId, opId: receipt.opId, origin: "agent" },
        agent: { windowSessionId: authority.owner, initiatingProjectId: authority.projectId,
          operationId: capture.opId, requestDigest: capture.requestDigest } });
      if (!sameWorkflowValue(parseCanonicalJson(value), { operation })) {
        throw editError("result_unknown", "The project creation result does not match the initiating Agent operation.");
      }
    }
    scope.signal.throwIfAborted();
    return receipt;
  });
}

export async function readAgentProjectCreation(key: ProjectCreationKey, authority: AgentProjectCreationScope,
  operation?: AgentOperationResult): Promise<string | undefined> {
  return (await readAgentProjectCreationReceipt(key, authority, operation))?.projectId;
}

/** Creates a blank project only after the authenticated initiating key has been checked. */
export async function commitAgentProjectCreation(title: string, size: Size, authority: AgentProjectCreationAuthority,
  key: ProjectCreationKey, operation: AgentOperationResult): Promise<ProjectCommitReceipt> {
  requireAgentProjectScope(authority, authority?.projectId, authority?.owner);
  const creation = Object.freeze({ ...key });
  const inputResult = freezeHistoryValue(structuredClone(operation));
  const summary = freezeHistoryValue({ title, size: { ...size }, expandable: true, updated: Date.now() });
  const { receipt, digest } = inputResult;
  const expectedKey = "create:" + await workflowDigest([authority.owner, receipt.opId]);
  if (authority.origin !== "agent" || receipt.projectId !== authority.projectId || receipt.action !== "project.create" ||
      receipt.scope !== "durable" || receipt.status !== "committed" || digest !== creation.requestDigest ||
      creation.opId !== expectedKey) {
    throw editError("owner_mismatch", "The project creation key and result must belong to the initiating Agent operation.");
  }
  const saved = await readAgentProjectCreationReceipt(creation, authority, inputResult);
  if (saved) return saved;
  const ops = await getProjectStorageOperations();
  const projectId = crypto.randomUUID();
  const opId = crypto.randomUUID();
  const create = Object.freeze({
    kind: "blank", origin: "agent", projectId, opId, summary, creation, operation: inputResult,
  } satisfies ProjectRecordCreateInput);
  return authority.withTarget(projectId, opId, authority, async route => {
    const scope = await authorizeAgentProjectWrite(authority, {
      head: null, operation: create, logicalOpId: receipt.opId, facts: Object.freeze({
        projectId, opId, origin: "agent", expected: null, refsDigest: null, activeWorkflow: null,
        mutation: { kind: "create" as const }, creation, agent: Object.freeze({
          windowSessionId: authority.owner, operationId: creation.opId, requestDigest: digest,
          initiatingProjectId: authority.projectId,
        }),
      }),
    }, route);
    const prepare = () => ops.prepareCreate(create, scope);
    const write = await prepare();
    let unsettled = write.input;
    try {
      const { input, result } = await submitAgentProjectWrite(ops, write, authority, scope, undefined, prepare);
      unsettled = input;
      if (result.status === "committed" || result.status === "invalid" || result.status === "uncommitted") {
        return (await confirmAgentProjectWrite(ops, input, result, scope)).receipt;
      }
    } catch (error) {
      if (!(error instanceof AgentProjectWriteUnknown || error instanceof ProjectWriteSupersededError)) throw error;
      if (error instanceof AgentProjectWriteUnknown) unsettled = error.input;
    }
    let winner;
    try {
      winner = await readAgentProjectCreationReceipt(creation, authority, inputResult);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "op_id_conflict") throw error;
      throw new AgentProjectWriteUnknown(unsettled, undefined, error);
    }
    if (winner) return winner;
    throw new AgentProjectWriteUnknown(unsettled);
  });
}

export async function createAgentProject(title: string, size: Size, authority: AgentProjectCreationAuthority,
  key: ProjectCreationKey, operation: AgentOperationResult): Promise<string> {
  return (await commitAgentProjectCreation(title, size, authority, key, operation)).projectId;
}

type Append = Extract<StudioProjectEdit, { kind: "append" }>;

type Saved = { receipt: AgentReceipt; operation?: AgentOperationResult; replayed: boolean; wrote?: boolean; change?: ConfirmedSceneWrite;
  programState?: PreparedAgentScene["programState"] };

export function agentReceiptId(projectId: string, owner: string, operationId: string) {
  return JSON.stringify([projectId, owner, operationId]);
}

export function checkedAgentOperation(saved: AgentOperationResult | undefined, digest: string,
  action: AgentOperationResult["receipt"]["action"], logicalOpId: string) {
  if (!saved || saved.digest !== digest || saved.receipt.action !== action || saved.receipt.opId !== logicalOpId) {
    throw editError("op_id_conflict", "This opId already names a different request.");
  }
  return saved;
}

export async function withAgentProjectHistory<T>(ops: StudioProjectOperations, head: ProjectHead,
  cached: ConfirmedProjectScene | undefined, scope: ProjectLiveScope, use: (history: SceneHistory) => Promise<T>) {
  scope.signal.throwIfAborted();
  if (cached) return use(matchingProjectHistory(head, cached));
  const reader = await ops.openReader(head, scope);
  let retained = false;
  try {
    const history = await hydrateProjectRecordHistory(reader, scope.signal);
    await reader.renew(scope.signal);
    return await use(history);
  } catch (error) {
    if (error instanceof AgentProjectWriteUnknown && error.draft && !scope.signal.aborted) {
      error.retainReader(reader);
      retained = true;
    }
    throw error;
  } finally {
    if (!retained) await reader.release();
  }
}

function appendOperation(head: ProjectHead, prepared: PreparedAgentScene, history: SceneHistory | undefined, updated: number): Append | undefined {
  const { overlay, patch, programState, stageAttachments } = prepared;
  if (!patch) {
    if (programState !== undefined || stageAttachments || prepared.size && !sameProjectSize(prepared.size, head.summary.size)) {
      throw editError("stale_guards", "A receipt-only Agent operation cannot change project data.");
    }
    return;
  }
  if (!history || !overlay?.belongsTo(history) || patch.kind !== "append" || !sameSceneHead(head, patch.from) ||
      programState !== undefined && !stageAttachments) {
    throw editError("stale_guards", "The verified Agent append or its program attachments are missing.");
  }
  const draft = overlay.capturePendingAppend(patch);
  const before = head.summary.size, after = prepared.size ?? before;
  return Object.freeze({
    kind: "append", draft, updated, size: sameProjectSize(before, after) ? { kind: "keep" as const } :
      { kind: "grow" as const, before, after: Object.freeze({ ...after }) },
    ...(head.cursor < head.latestVersion && { branchId: crypto.randomUUID() }), stageAttachments,
  });
}

function agentEditRow(request: AgentRequest | AgentOperationBinding, prepared: PreparedAgentScene, operation: AgentOperationResult,
  updated: number, edit: StudioProjectEdit): StoredAgentReceipt {
  const { projectId, windowSessionId, operationId, generation } = request;
  const { diff, label } = prepared;
  const changed = edit.kind === "append" ? Math.max(1, edit.draft.step.blockCount + edit.draft.patch.parts.length) : Number(edit.kind !== "none");
  const after = generation + Number(edit.kind !== "none");
  const receipt = { projectId, windowSessionId, operationId, changed, diff, generationBefore: generation, generationAfter: after, committedAt: updated, ...(label && { label }) };
  return freezeHistoryValue(structuredClone({
    id: agentReceiptId(projectId, windowSessionId, operationId), request, receipt,
    operation: { ...operation, receipt: { ...operation.receipt, before: generation, after, changed } },
  }));
}

function commandOperation(prepared: PreparedAgentScene, history: SceneHistory | undefined, action: string | undefined) {
  const { operation, patch, overlay } = prepared;
  if (!operation) return;
  if (operation.kind === "move" && action === "history.checkout" && patch?.kind === "move" && operation.patch === patch &&
      history && overlay?.belongsTo(history) && overlay.nextPending === patch && operation.cursor === patch.to.cursor) return operation;
  if (operation.kind === "update" && (action === "navigation.set_spawn" || action === "navigation.set_tour") &&
      !patch && !overlay && operation.size.kind === "keep" && operation.stageAttachments && !operation.summary) return operation;
  throw editError("stale_guards", "The command does not match the original prepared project change.");
}

export async function writeAgentProjectEdit(ops: StudioProjectOperations, head: ProjectHead, activeWorkflow: Commit["guard"],
  request: AgentRequest | AgentOperationBinding, prepared: PreparedAgentScene, operation: AgentOperationResult,
  history: SceneHistory | undefined, authority: AgentProjectWriteAuthority, replayWinner: () => Promise<Saved | undefined>): Promise<Saved> {
  const { patch, overlay, expectedWorkflow } = prepared;
  const guard = activeWorkflow?.archived ? null : activeWorkflow;
  if (expectedWorkflow !== undefined && !sameProjectGuard(expectedWorkflow, guard)) {
    throw editError("stale_guards", "The workflow changed after this preview. Prepare a fresh preview.");
  }
  const updated = Date.now();
  const origin = authority.origin;
  const { action, status, scope: receiptScope } = operation.receipt;
  const command = commandOperation(prepared, history, action);
  const append = command ? undefined : appendOperation(head, prepared, history, updated);
  const edit = command ?? append ?? Object.freeze({ kind: "none" as const });
  if (!/^[a-f0-9]{64}$/u.test(operation.digest) ||
      origin !== "agent" && (origin !== "user" || edit.kind !== "none" || action === "edit_commit") ||
      append && !["edit_commit", "project.rename", "construction.set_components"].includes(action ?? "") ||
      edit.kind !== "none" && (status !== "committed" || receiptScope !== "durable")) {
    throw editError("stale_guards", "The Agent request or its settlement is unauthorized.");
  }
  const draft = patch && overlay && { patch, overlay };
  const attempt = { ops, edit, activeWorkflow, prepared, history, updated, draft, replayWinner };
  const first = await submitAgentEdit(attempt, head, authority, request, operation);
  if (!("input" in first)) return first;
  const rename = action === "project.rename" && append && prepared.renameRebase;
  if (!rename || first.result.status !== "conflict") return checkedAgentEdit(attempt, first);

  const before = await readRenameRebase(ops, head, first.result.current, activeWorkflow, authority);
  const rebasedRequest = { ...request, generation: before.generation };
  const rebasedOperation = { ...operation, result: rename.result(before) };
  const second = await submitAgentEdit(attempt, before, rename.authorize(before), rebasedRequest, rebasedOperation, rename.retain);
  return "input" in second ? checkedAgentEdit(attempt, second, { before, retain: rename.retain }) : second;
}

async function readRenameRebase(ops: StudioProjectOperations, head: ProjectHead, current: Expected | null,
  guard: Commit["guard"], scope: ProjectLiveScope) {
  const facts = await ops.readFacts(head.id, scope);
  scope.signal.throwIfAborted();
  const winner = facts.head;
  if (!winner || !sameProjectExpected(winner, current) || !canRebaseSave({ head }, winner) ||
      !sameProjectGuard(guard, facts.activeWorkflow)) throw projectConflict(winner);
  return winner;
}

type AgentEditAttempt = Readonly<{
  ops: StudioProjectOperations; edit: StudioProjectEdit; activeWorkflow: Commit["guard"]; prepared: PreparedAgentScene;
  history: SceneHistory | undefined; updated: number; draft: Pick<ConfirmedSceneWrite, "overlay" | "patch"> | undefined;
  replayWinner: () => Promise<Saved | undefined>;
}>;

async function submitAgentEdit(attempt: AgentEditAttempt, head: ProjectHead, authority: AgentProjectWriteAuthority,
  request: AgentRequest | AgentOperationBinding, operation: AgentOperationResult, retain?: ProjectLiveScope) {
  const { ops, activeWorkflow, edit, prepared, history, updated, draft, replayWinner } = attempt;
  const { projectId, windowSessionId, operationId } = request;
  const { origin } = authority;
  if (edit.kind === "append") await agentShellWriteGuard(ops, head, activeWorkflow, edit.draft.patch, history!, authority);
  const row = agentEditRow(request, prepared, operation, updated, edit);
  const opId = "agent-edit:" + await projectCommitDigest(row.id);
  const scope = await authorizeAgentProjectWrite(authority, Object.freeze({
    head, operation: edit, logicalOpId: operation.receipt.opId, expectedWorkflow: prepared.expectedWorkflow, facts: freezeHistoryValue({
      projectId, opId, origin, expected: projectHeadToken(head), refsDigest: head.refsDigest, activeWorkflow,
      mutation: studioEditMutation(edit),
      agent: { windowSessionId, operationId, requestDigest: operation.digest, initiatingProjectId: projectId,
        ...(origin === "user" && { receiptOnly: true as const }) },
      result: compactAgentResult(row),
      sides: {
        checks: [{ store: "agentReceipts" as const, id: row.id, generation: null }],
        rows: [{ store: "agentReceipts" as const, id: row.id, value: row }],
      },
    }),
  }), authority);
  if (edit.kind === "append" && !scope.facts.edit?.session) {
    throw editError("stale_guards", "The Agent append has no current selection and write-domain binding.");
  }
  if (edit.kind !== "append" && scope.facts.edit) throw editError("stale_guards", "This command requires an independent non-append gate.");
  const prepare = () => ops.prepareEdit(head, edit, scope, retain);
  let write;
  try {
    write = await prepare();
  } catch (error) {
    const winner = await replayWinner();
    if (winner) return winner;
    throw error;
  }
  const layout = scope.facts.siteProposal;
  let rejected: unknown;
  let submitted: ProjectRecordSubmission["status"] | undefined;
  const capture = layout ? { ...write, async submit() {
    try {
      layout.markSubmitted();
      const outcome = await write.submit();
      submitted = outcome.status;
      return outcome;
    }
    catch (error) { rejected = error; throw error; }
  } } : write;
  const { input, result } = await submitAgentProjectWrite(ops, capture, authority, scope, draft, layout ? undefined : prepare, retain);
  const acknowledged = result.status === "committed" || result.status === "replayed";
  if (result.status === "conflict" || result.status === "opIdReused" || layout && !acknowledged) {
    const winner = await replayWinner();
    if (winner) return winner;
  }
  if (layout && result.status === "uncommitted") {
    throw rejected ?? editError("operation_busy", "No layout was saved. Retry the same request after checking the workspace.");
  }
  const wrote = layout && acknowledged && submitted !== "replayed";
  return { input, result, scope: authority.settlementScope ?? scope, row, wrote };
}

async function checkedAgentEdit({ ops, draft, prepared }: AgentEditAttempt,
  { input, result, scope, row, wrote }: Exclude<Awaited<ReturnType<typeof submitAgentEdit>>, Saved>,
  rebase?: Readonly<{ before: ProjectHead; retain: ProjectLiveScope }>): Promise<Saved> {
  if (wrote !== undefined && (result.status === "committed" || result.status === "replayed")) {
    requireProjectCommit(result, input);
    return { receipt: row.receipt, operation: row.operation, replayed: result.status === "replayed", wrote };
  }
  const saved = await confirmAgentProjectWrite(ops, input, result, scope, draft, rebase?.retain);
  const binding = rebase && saved.successor && { before: rebase.before, successor: saved.successor };
  return { receipt: row.receipt, operation: row.operation, replayed: saved.replayed, wrote,
    change: draft && { ...draft, receipt: saved.receipt, head: saved.head, ...(binding && { rebase: binding }) },
    programState: prepared.programState };
}

type Draft = Readonly<{ patch: ScenePatch; overlay: SceneOverlay }>;

/** Keep the exact signed input and original overlay until the caller can authenticate recovery. */
export class AgentProjectWriteUnknown extends EditOperationError {
  #reader?: ProjectLiveReader;

  readonly input: Commit;
  readonly draft?: Draft;
  constructor(input: Commit, draft?: Draft, cause?: unknown) {
    super("result_unknown", "Check the receipt and saved workspace before making another request.");
    this.input = input;
    this.draft = draft;
    this.cause = cause;
  }

  retainReader(reader: ProjectLiveReader) { this.#reader = reader; }

  /** The caller owns this reader until the pending draft is recovered, copied or discarded. */
  get reader() { return this.#reader; }
}

export async function recoverAgentProjectWrite(ops: StudioProjectOperations, input: Commit, authority: AgentProjectWriteAuthority,
  draft?: Draft, retain?: ProjectLiveScope): Promise<WithSuccessor<ProjectRecordSubmission>> {
  try {
    const scope = await authority.recoveryScope?.(input);
    if (!scope) return { status: "unknown" };
    return await replayWrite(input, scope, ops, retain);
  } catch (error) {
    throw new AgentProjectWriteUnknown(input, draft, error);
  }
}

export async function submitAgentProjectWrite(ops: StudioProjectOperations, write: PreparedProjectLiveWrite,
  authority: AgentProjectWriteAuthority, scope: ProjectLiveScope, draft?: Draft,
  restage?: () => Promise<PreparedProjectLiveWrite>, retain?: ProjectLiveScope) {
  const settle = (attempt: PreparedProjectLiveWrite) => submitOrRecover(attempt, scope,
    input => recoverAgentProjectWrite(ops, input, authority, draft, retain));
  const result = await settle(write);
  if (result.status !== "uncommitted" || !restage) return { input: write.input, result };
  const retry = await restage();
  const { input } = write;
  if (retry.input.projectId !== input.projectId || retry.input.opId !== input.opId ||
      retry.input.origin !== input.origin || retry.input.digest !== input.digest) {
    await retry.cancel();
    throw new Error("Restaging changed the signed Agent operation.");
  }
  return { input: retry.input, result: await settle(retry) };
}

export async function confirmAgentProjectWrite(ops: StudioProjectOperations, input: Commit, result: WithSuccessor<ProjectRecordSubmission>,
  scope: ProjectLiveScope, draft?: Draft, retain?: ProjectLiveScope) {
  const { next } = input;
  const { successor } = result;
  if ("kind" in next) throw new Error("Unexpected deletion in Agent project write.");
  if (result.status === "superseded") {
    const current = await ops.readHead(input.projectId, scope).catch(() => null);
    throw new ProjectWriteSupersededError(current && projectHeadToken(current));
  }
  if (result.status === "uncommitted") throw new AgentProjectWriteUnknown(input, draft);
  let receipt;
  let current;
  try {
    receipt = requireProjectCommit(result, input);
    scope.signal.throwIfAborted();
    if (retain || successor) {
      if (!retain || !successor || !matchesSavedHead(successor.head, next)) throw new ProjectWriteUnconfirmedError(input);
      retain.signal.throwIfAborted();
      return { head: next, receipt, replayed: result.status === "replayed", successor };
    }
    current = await ops.readHead(next.id, scope);
    scope.signal.throwIfAborted();
  } catch (error) {
    await successor?.release().catch(() => {});
    if (!receipt && !(error instanceof ProjectWriteUnconfirmedError)) throw error;
    throw new AgentProjectWriteUnknown(input, draft, error);
  }
  if (!matchesSavedHead(current, next)) throw new ProjectWriteSupersededError(current && projectHeadToken(current));
  return { head: next, receipt, replayed: result.status === "replayed" };
}

export type AgentRequest = MaterialReplacementRequest | TemplateEditRequest | BuildEditRequest | BuildOperationsRequest;

type AgentDiff = MaterialReplacementDiff | TemplateEditDiff | BuildEditDiff;

export interface AgentReceipt {
  projectId: string; windowSessionId: string; operationId: string; changed: number; generationBefore: number;
  generationAfter: number; committedAt: number; label?: string; diff: AgentDiff;
}

export interface StoredAgentReceipt {
  id: string; request: AgentRequest | AgentOperationBinding; receipt: AgentReceipt; operation?: AgentOperationResult;
}

export type AgentOperationBinding = Pick<AgentRequest, "projectId" | "windowSessionId" | "operationId" | "generation">;

export type AgentOperationResult = { digest: string; receipt: EditReceipt; result?: unknown; candidate?: { guards: EditGuards; sourceDigest: string }; };

export type PreparedAgentScene = {
  patch?: ScenePatch;
  /** Required with a patch. Owns the original S1 capture and stays pending through settlement. */
  overlay?: SceneOverlay; size?: Size; diff: AgentDiff; label?: string; programState?: AgentProgramRecord[];
  stageAttachments?: Extract<StudioProjectEdit, { kind: "append" }>["stageAttachments"]; expectedWorkflow?: Commit["guard"];
  /** An already prepared command move or navigation attachment update under the selected writer. */
  operation?: Extract<StudioProjectEdit, { kind: "move" | "update" }>;
  renameRebase?: Readonly<{
    retain: ProjectLiveScope;
    authorize(head: ProjectHead): AgentProjectWriteAuthority;
    result(head: ProjectHead): AgentOperationResult["result"];
  }>;
};

export function emptyAgentDiff(head: ProjectHead, operationId: string): AgentDiff {
  return { kind: "build", operationId, range: buildProjectBounds(head.summary.size), changed: 0, placed: 0, replaced: 0, erased: 0, unchanged: 0, examples: [] };
}

export function recordAgentOperation(head: ProjectHead, owner: string, key: string, result: AgentOperationResult,
  authority: AgentProjectWriteAuthority) {
  return commitAgentOperation(head, owner, key, {}, { diff: emptyAgentDiff(head, key) }, result, authority);
}

export async function readAgentOperation(projectId: string, owner: string, operationId: string, scope: AgentProjectScope) {
  return (await readAgentOperationRow(projectId, owner, operationId, scope))?.operation;
}

export async function readAgentOperationRow(projectId: string, owner: string, operationId: string, scope: AgentProjectScope) {
  requireAgentProjectScope(scope, projectId, owner);
  const ops = await getProjectStorageOperations();
  return ops.sides.agentReceipt(projectId, agentReceiptId(projectId, owner, operationId), scope);
}

export async function getAgentReceipt(projectId: string, owner: string, operationId: string, scope: AgentProjectScope) {
  return (await readAgentOperationRow(projectId, owner, operationId, scope))?.receipt;
}

type DirectContext = ScopedEditContext & ProjectSceneBinding;

function agentEdit<T extends AgentRequest>(parse: (input: T, context: DirectContext) => T, plan: Parameters<typeof commitAgentEdit<T>>[2]) {
  return (context: DirectContext, value: T, authority: AgentProjectWriteAuthority) =>
    commitAgentEdit(context, parse(value, context), plan, authority);
}

export const commitAgentMaterial = agentEdit<MaterialReplacementRequest>(value => parseMaterialReplacementRequest(value), planMaterialReplacement);

export const commitAgentTemplate = agentEdit<TemplateEditRequest>(value => parseTemplateEditRequest(value), planTemplateEdit);

export const commitAgentBuild = agentEdit<BuildEditRequest>(value => parseBuildEditRequest(value), planBuildEdit);

export const commitAgentBuildOperations = agentEdit<BuildOperationsRequest>(
  (value, context) => parseBuildOperationsRequest(value, undefined, context.blockCatalog), planBuildOperations);

function plannerContext(context: DirectContext, head: ProjectHead, history: SceneHistory, authority: AgentProjectScope): ScopedEditContext {
  const { id: projectId, cursor, revision, blockRevision, generation, summary } = head;
  const root = history.capture({ projectId, cursor, confirmedRevision: revision, draftRevision: revision, blockRevision, confirmedGeneration: generation });
  const scene = { blockAt: history.blockAt.bind(history), blockCount: history.blockCount,
    blocks: () => { throw new Error("Agent edit requires a scoped scene query."); },
    readBlocks(range: Parameters<NonNullable<ScopedEditContext["scene"]["readBlocks"]>>[0]) {
      const budget = sceneToolBudget("Agent material replacement", { signal: authority.signal });
      const mask = context.selectionMask ?? context.writeMask;
      return mask ? readToolMask(root, range, mask, budget, context.selectionMask ? context.writeMask : undefined)
        : readForTool(root, clipBoundsFromBox(range), budget);
    },
  };
  return { ...context, scene, expandable: summary.expandable, projectBounds: buildProjectBounds(summary.size) };
}

function normalizeDirectRequest(saved: AgentRequest | AgentOperationBinding, context: DirectContext) {
  if (!("kind" in saved)) return parseMaterialReplacementRequest(saved);
  if (saved.kind === "build") return parseBuildEditRequest(saved);
  if (saved.kind === "build-operations") return parseBuildOperationsRequest(saved, undefined, context.blockCatalog);
  return parseTemplateEditRequest(saved);
}

type AgentEditPlan = { changes: SceneBlock[]; diff: AgentDiff; growth?: Growth };

async function commitAgentEdit<Request extends AgentRequest>(context: DirectContext, input: Request,
  plan: (context: ScopedEditContext, request: Request) => AgentEditPlan | Promise<AgentEditPlan>, authority: AgentProjectWriteAuthority) {
  const request = freezeHistoryValue(structuredClone(input));
  const { projectId, windowSessionId, operationId, generation } = request;
  requireAgentProjectScope(authority, projectId, windowSessionId);
  if (context.projectId !== projectId || context.windowSessionId !== windowSessionId || authority.origin !== "agent") {
    throw editError("owner_mismatch", "改动请求属于另一个窗口或工程。");
  }
  const logicalOpId = readOpId(operationId);
  const operationKey = agentOperationRequestKey({ windowSessionId, initiatingProjectId: projectId, logicalOpId });
  const digest = await workflowDigest(["agent-edit", request]);
  const operation: AgentOperationResult = { digest, receipt: {
    opId: logicalOpId, projectId, action: "edit_commit", status: "committed", scope: "durable", replayed: false,
  } };
  const id = agentReceiptId(projectId, windowSessionId, operationKey);
  const ops = await getProjectStorageOperations();
  const saved = await ops.sides.agentProjectState(projectId, id, authority);
  const replay = async (row: StoredAgentReceipt | undefined) => {
    if (!row) return;
    checkedAgentOperation(row.operation, digest, "edit_commit", logicalOpId);
    let original: AgentRequest | undefined;
    try {
      if (row.request.operationId === operationKey) {
        original = normalizeDirectRequest({ ...row.request, operationId: logicalOpId }, context);
      }
    } catch { /* An incompatible request cannot reuse this key. */ }
    if (JSON.stringify(original) !== JSON.stringify(request)) throw editError("op_id_conflict", "该操作 ID 已用于不同的改动请求。");
    await authority.verifyReplay?.(row, operation);
    return { receipt: row.receipt, replayed: true, change: undefined };
  };
  const prior = await replay(saved.receipt);
  if (prior) return prior;
  const replayWinner = async () => replay(await ops.sides.agentReceipt(projectId, id, authority));
  if (saved.project?.generation !== generation) {
    const winner = await replayWinner();
    if (winner) return winner;
  }
  const observed = requireGeneration(saved.project, generation);
  if (observed.summary.archived) throw editError("stale_guards", "Restore this project before editing.");
  const facts = await ops.readFacts(projectId, authority);
  if (!matchesSavedHead(facts.head, observed)) {
    const winner = await replayWinner();
    if (winner) return winner;
    throw projectConflict(facts.head);
  }
  const cached = context.projectScene;
  return withAgentProjectHistory(ops, observed, cached, authority, async history => {
    const head = cached?.head ?? observed;
    const { changes, diff, growth } = await plan(plannerContext(context, head, history, authority), request);
    const label = "label" in request ? request.label : undefined;
    const overlay = new SceneOverlay(history);
    const patch = overlay.stageEdit({ blocks: changes, meta: { label: label ?? "Agent edit", author: "agent", time: Date.now() } });
    return writeAgentProjectEdit(ops, head, facts.activeWorkflow, { ...request, operationId: operationKey },
      { patch, overlay, size: growth?.size ?? head.summary.size, diff, label }, operation, history, authority, replayWinner);
  });
}

/** Commit the original candidate append, or an authenticated, receipt-only settlement. */
export async function commitAgentOperation(
  head: ProjectHead, owner: string, operationId: string, scene: ProjectSceneBinding,
  prepared: PreparedAgentScene, operation: AgentOperationResult, authority: AgentProjectWriteAuthority,
) {
  const { id: projectId, generation } = head;
  requireAgentProjectScope(authority, projectId, owner);
  const result = freezeHistoryValue(structuredClone(operation));
  if (result.receipt.projectId !== projectId) throw editError("owner_mismatch", "The receipt belongs to another project.");
  const request = Object.freeze({ projectId, windowSessionId: owner, operationId, generation });
  const id = agentReceiptId(projectId, owner, operationId);
  const ops = await getProjectStorageOperations();
  const replayWinner = async (): Promise<Saved | undefined> => {
    const row = await ops.sides.agentReceipt(projectId, id, authority);
    if (!row) return;
    if (authority.verifyReplay) await authority.verifyReplay(row, result);
    return { receipt: row.receipt, replayed: true, change: undefined,
      operation: checkedAgentOperation(row.operation, result.digest, result.receipt.action, result.receipt.opId) };
  };
  const replay = await replayWinner();
  if (replay) return replay;
  const { head: live, activeWorkflow } = await ops.readFacts(projectId, authority);
  if (!matchesSavedHead(live, head)) {
    const winner = await replayWinner();
    if (winner) return winner;
    throw projectConflict(live);
  }
  if (head.summary.archived) throw editError("stale_guards", "Restore this project before editing.");
  if (!prepared.patch) return writeAgentProjectEdit(ops, head, activeWorkflow, request, prepared, result,
    undefined, authority, replayWinner);
  return withAgentProjectHistory(ops, head, scene.projectScene, authority, history =>
    writeAgentProjectEdit(ops, head, activeWorkflow, request, prepared, result, history, authority, replayWinner));
}
