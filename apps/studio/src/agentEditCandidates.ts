import { projectSceneCapacity, type ProjectCapacity } from "./project/capacity.ts";
import { sameUnitVersion, type UnitVersion } from "../../../packages/agent-tools/src/unit-binding.ts";
import { verifyPreviewHead } from "./agent/previewRead.ts";
import { equalWriteMask } from "./sceneReadGeometry.ts";
import { clipBoundsFromBox, SceneOverlay, type SceneBlock, type SceneHistory } from "../../../packages/core/src/index.ts";
import { planMaterialReplacement, type ScopedEditContext } from "../../../packages/agent-tools/src/index.ts";
import { buildProjectBounds, planBuildEdit } from "../../../packages/agent-tools/src/build-edit.ts";
import { validateProjectResizeEligibility, validateProjectResizeScope } from "./projectResize.ts";
import { parseTemplateEditRequest, planTemplateEdit } from "../../../packages/agent-tools/src/template-edit.ts";
import { parseBuildOperationsRequest, planBuildOperations } from "../../../packages/agent-tools/src/build-operations.ts";
import { checkEditGuards, editError, type EditGuards, type EditTarget } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { agentLibrary, agentOperationKey, markPreviewReceipt, ownerKey, runAgentOperation, type AgentAuthority } from "./agentOperations.ts";
import {
  agentReadScope, captureAgentResultRead, readAgentSideEvidence, bindAgentSceneWrite, requireAgentSceneHead,
  AgentProjectWriteUnknown, commitAgentOperation, type AgentOperationResult, type PreparedAgentScene,
} from "./projectStore/agentWrites.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { prepareAgentProgramAttachments, prepareProgramScene, type AgentProgramReceipt, type ProgramSource } from "./agentProgramsStorage.ts";
import { withBuildContext, type BuildContext } from "./buildContext.ts";
import { strictReplicationWriteError, type ActiveWorkflowGuard } from "./projectPersistenceProtocol.ts";
import { sameProjectExpected, type ProjectHead } from "./projectStore/records.ts";
import { matchesProjectRecordReply } from "./projectStore/commit.ts";
import { matchesSavedHead, requireGeneration, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { workflowDigest } from "./workflowRunState.ts";
import type { ProgramSnapshot, StrictProgramSource } from "./standaloneProgram.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { buildAxes } from "@voxel/workflow-kernel/buildInspection";
import { captureToolScene, readForTool, readToolMask, sceneToolBudget } from "./sceneToolRead.ts";

export type CandidateContext = BuildContext & ProjectSceneBinding & { selectionRevision?: number };
export type EditHost = AgentAuthority & {
  signal?: AbortSignal;
  read: () => { build: CandidateContext; selection?: ScopedEditContext };
};
export type VoxelEdit =
  | { kind: "material"; fromBlockId: string; toBlockId: string }
  | { kind: "cells"; edits: unknown }
  | { kind: "template"; position: unknown; edit: unknown }
  | { kind: "operations"; operations: unknown; label?: unknown };
export type PrepareEditInput = { opId: string; guards: EditGuards; edit: VoxelEdit };
type DraftInput = { opId: string; guards: EditGuards; action: string; args: unknown; usesSelection?: boolean };

type StrictNode = ActiveWorkflowGuard & { nodeId: string };
type StrictDraft = { source: StrictProgramSource; node: StrictNode };
type DraftScene = {
  overlay: SceneOverlay;
  capacity?: ProjectCapacity;
  prepared: PreparedAgentScene;
  info?: AgentProgramReceipt;
  committed?: AgentProgramReceipt;
  sourceDigest?: string;
  authorizesEntities?: boolean;
  strict?: { bound?: StrictDraft };
};
type PlannedDraft = DraftScene & { onPrepared?: () => void };
type Draft = DraftScene & {
  authority: EditHost;
  opId: string;
  guards: EditGuards;
  head: ProjectHead;
  catalog: BuildContext["blockCatalog"];
  unitScope?: UnitVersion;
  programContext?: Pick<BuildContext, "templateDataVersion" | "writeRange" | "writeMask">;
  previewId: string;
  usesSelection?: boolean;
  pending?: AgentProjectWriteUnknown;
  expiresAt: number;
  digest: string;
  timer: ReturnType<typeof setTimeout>;
};

const lifetimeMs = 10 * 60_000;
const maxDrafts = 16;
const candidates = new WeakMap<object, Map<string, Draft>>();

function drafts() {
  const library = agentLibrary();
  let table = candidates.get(library);
  if (!table) candidates.set(library, table = new Map());
  for (const item of table.values()) {
    if (!item.pending && item.expiresAt <= Date.now()) release(table, item, "expired");
  }
  return table;
}

function release(table: Map<string, Draft>, item: Draft, status: "expired" | "committed" | "discarded") {
  table.delete(item.previewId);
  clearTimeout(item.timer);
  markPreviewReceipt(item.authority, item.opId, status);
  return item.pending?.reader?.release().catch(() => {});
}

function save(item: Omit<Draft, "timer">) {
  const table = drafts();
  if (table.size === maxDrafts) {
    const oldest = [...table.values()].find(candidate => !candidate.pending);
    if (!oldest) throw editError("operation_busy", "Pending Agent commits must settle before another preview can be retained.");
    release(table, oldest, "expired");
  }
  const timer = setTimeout(() => {
    const saved = table.get(item.previewId);
    if (saved && !saved.pending) release(table, saved, "expired");
  }, lifetimeMs);
  table.set(item.previewId, { ...item, timer });
}

function unavailable() {
  return editError("preview_expired", "Unknown previewId or expired candidate for this project and agent session.");
}

function getDraft(host: AgentAuthority, previewId: string, allowExpiredPending = false) {
  host.verify();
  const item = drafts().get(previewId);
  if (!item || ownerKey(item.authority) !== ownerKey(host) || item.authority.windowId !== host.windowId ||
      item.expiresAt <= Date.now() && !(allowExpiredPending && item.pending)) throw unavailable();
  return item;
}

export function liveEditGuards({ build, selection }: ReturnType<EditHost["read"]>): EditGuards {
  return { projectId: build.projectId, revision: build.revision, contextRevision: build.contextRevision,
    selectionRevision: selection?.selectionRevision ?? build.selectionRevision };
}

function verifyDraft(host: EditHost, { guards, catalog, programContext, unitScope }: Pick<Draft, "guards" | "catalog" | "programContext" | "unitScope">) {
  host.verify();
  const view = host.read();
  checkEditGuards(guards, liveEditGuards(view));
  if (!sameUnitVersion(unitScope, view.build.unitScope)) {
    throw editError("stale_guards", "The focused Unit changed. Prepare a fresh preview.");
  }
  if (view.build.blockCatalog !== catalog) throw editError("stale_guards", "The block catalog changed. Read the current scene.");
  if (programContext) {
    const { build } = view;
    if (programContext.templateDataVersion !== build.templateDataVersion || !equalWriteMask(programContext.writeMask, build.writeMask) ||
        !sameWorkflowValue(programContext.writeRange, build.writeRange) || liveEditGuards(view).selectionRevision !== guards.selectionRevision) {
      throw editError("stale_guards", "The construction resources or write selection changed. Prepare a fresh preview.");
    }
  }
  return view;
}

function activeWorkflow(row?: ExecutionRow): ActiveWorkflowGuard | null {
  return row && !row.archived ? { runId: row.run.runId, runVersion: row.run.runVersion } : null;
}

function verifyProgramHistory(head: ProjectHead, history: SceneHistory) {
  if (history.revision !== head.revision || history.version !== head.cursor || history.blockRevision !== head.blockRevision) {
    throw editError("stale_guards", "The confirmed history changed. Prepare a fresh preview.");
  }
}

async function recheckWorkflow(head: ProjectHead, expected: ActiveWorkflowGuard | null | undefined, scope: ProjectLiveScope) {
  if (expected === undefined) return;
  const { project, run } = await (await getProjectStorageOperations()).sides.workflowProjectState(head.id, scope);
  if (!project || project.summary.archived || !matchesSavedHead(project, head) ||
      !sameWorkflowValue(expected, activeWorkflow(run))) {
    throw editError("stale_guards", "The project or workflow changed. Read workflow.get and prepare a fresh preview.");
  }
}

async function prepareDraft(host: EditHost, input: DraftInput,
  prepare: (view: ReturnType<EditHost["read"]>, head: ProjectHead, history: SceneHistory, id: string) =>
    PlannedDraft | Promise<PlannedDraft>) {
  return runAgentOperation(host, input, async ({ receipt, digest }) => {
    const view = host.read();
    const liveGuards = liveEditGuards(view);
    checkEditGuards(input.guards, liveGuards, input.usesSelection);
    if (view.build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const scope = agentReadScope(host);
    const ops = await getProjectStorageOperations();
    const head = requireGeneration(await ops.readHead(host.projectId, scope) ?? undefined, input.guards.revision);
    if (head.summary.archived) throw new Error("Restore this project before editing.");
    const history = requireAgentSceneHead(head, view.build.projectScene);
    const random = crypto.getRandomValues(new Uint8Array(32));
    const previewId = "program-" + Array.from(random, byte => byte.toString(16).padStart(2, "0")).join("");
    const { blockCatalog, templateDataVersion, writeRange, writeMask, unitScope } = view.build;
    const { onPrepared, ...scene } = await prepare(view, head, history, previewId);
    const isProgram = scene.prepared.expectedWorkflow !== undefined;
    const guards = isProgram ? liveGuards : { ...input.guards };
    const programContext = isProgram ? { templateDataVersion, writeRange, writeMask } : undefined;
    if (isProgram) await recheckWorkflow(head, scene.prepared.expectedWorkflow, scope);
    else {
      const current = await ops.readHead(head.id, scope);
      if (!matchesSavedHead(current, head)) throw editError("stale_guards", "The saved project changed while preparing this preview.");
    }
    const checked = { guards, catalog: blockCatalog, programContext, unitScope };
    const { build } = verifyDraft(host, checked);
    if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const expiresAt = Date.now() + lifetimeMs;
    save({ ...scene, ...checked, authority: host, opId: input.opId, previewId, head, digest,
      usesSelection: input.usesSelection, expiresAt });
    onPrepared?.();
    const result = { previewId, expiresAt, diff: scene.prepared.diff, ...scene.info };
    return { result, receipt: { ...receipt, scope: "session", status: "staged", before: head.generation, resultRef: previewId } };
  }, async saved => {
    const item = getDraft(host, saved.receipt.resultRef!);
    await recheckWorkflow(item.head, item.prepared.expectedWorkflow, agentReadScope(host));
    verifyDraft(host, item);
    return saved.result as { previewId: string; expiresAt: number; diff: PreparedAgentScene["diff"] } & Partial<AgentProgramReceipt>;
  });
}

function materialReadMasks(selection?: ReadonlySet<string>, write?: ReadonlySet<string>) {
  if (!selection || !write || selection.size <= write.size) return { mask: selection ?? write, other: selection && write };
  return { mask: write, other: selection };
}

function planVoxelEdit(edit: VoxelEdit, view: ReturnType<EditHost["read"]>, head: ProjectHead,
  history: SceneHistory, binding: { owner: string; opId: string; signal?: AbortSignal }) {
  const { build, selection } = view;
  const { expandable, size } = head.summary;
  const query = captureToolScene(history, head.id, head.generation);
  const budget = sceneToolBudget("edit_material", { signal: binding.signal });
  const { mask, other } = materialReadMasks(selection?.selectionMask, build.writeMask);
  const context: ScopedEditContext = { ...selection, windowSessionId: binding.owner, projectId: head.id, generation: head.generation,
    selection: selection?.selection ?? null, selectionRevision: selection?.selectionRevision ?? 0,
    projectBounds: buildProjectBounds(size), expandable, scene: { blockCount: query.blockCount,
      blockAt: query.getBlock.bind(query), blocks: () => [...readForTool(query, null, budget)],
      readBlocks: range => mask ? readToolMask(query, range, mask, budget, other) : readForTool(query, clipBoundsFromBox(range), budget) },
    blockCatalog: build.blockCatalog,
    templateDataVersion: build.templateDataVersion, writeRange: build.writeRange, writeMask: build.writeMask };
  const request = { ...edit, projectId: head.id, generation: head.generation, selectionRevision: context.selectionRevision,
    windowSessionId: binding.owner, operationId: binding.opId };
  if (edit.kind === "material") return planMaterialReplacement(context, { ...request, range: context.selection });
  if (edit.kind === "cells") return planBuildEdit(context, request);
  if (edit.kind === "template") return planTemplateEdit(context, parseTemplateEditRequest(request));
  const scoped = { ...context, selection: build.writeRange, selectionMask: build.writeMask, selectionRevision: build.contextRevision };
  const operations = parseBuildOperationsRequest({ operations: edit.operations, label: edit.label, expectedProjectId: head.id,
    expectedRevision: head.generation, expectedContextRevision: build.contextRevision }, request, build.blockCatalog);
  return planBuildOperations(scoped, operations);
}

export function prepareEdit(host: EditHost, input: PrepareEditInput) {
  input = structuredClone(input);
  const { edit, opId } = input;
  const action = edit.kind === "template" ? "template.preview" : edit.kind === "operations" ? "construction.preview_operations" : "edit_preview";
  return prepareDraft(host, { ...input, action, args: input, usesSelection: edit.kind !== "operations" }, async (view, head, history) => {
    if (head.summary.workflowMode === "strict_replication") throw new Error(strictReplicationWriteError);
    const plan = await planVoxelEdit(edit, view, head, history, { owner: host.owner, opId, signal: host.signal });
    const { changes, diff } = plan;
    const size = "growth" in plan ? plan.growth.size : head.summary.size;
    if ("growth" in plan && plan.growth.axes.length) {
      const { activeWorkflow } = await (await getProjectStorageOperations()).readFacts(head.id, agentReadScope(host));
      validateProjectResizeEligibility(head.summary, history.workflowState(), !!activeWorkflow && !activeWorkflow.archived);
      validateProjectResizeScope(size, view.build);
    }
    const overlay = new SceneOverlay(history);
    const label = edit.kind === "operations" && typeof edit.label === "string" ? edit.label : "Agent edit";
    const patch = overlay.stageEdit({ blocks: changes, meta: { author: "agent", label, time: Date.now() } });
    const { report: capacity } = projectSceneCapacity(history, patch, { size, expandable: head.summary.expandable, overlay });
    return { overlay, capacity, authorizesEntities: edit.kind === "template", prepared: { patch, overlay, diff, size, label } };
  });
}

export function prepareProgramEdit(host: EditHost, input: { opId: string; guards: EditGuards; kind: "program" | "import"; args: unknown },
  compile: (build: CandidateContext, snapshot: ProgramSnapshot) => Promise<ProgramSource>) {
  const action = input.kind === "program" ? "program.preview" : "project.preview_import";
  return prepareDraft(host, { ...input, action, args: [input.guards, input.args], usesSelection: false }, async (view, head, history, id) => {
    const strict = head.summary.workflowMode === "strict_replication";
    if (strict && input.kind === "import") throw new Error(strictReplicationWriteError);
    const scope = agentReadScope(host);
    const { project, run: row } = await (await getProjectStorageOperations()).sides.workflowProjectState(head.id, scope);
    if (!project || project.summary.archived || !matchesSavedHead(project, head)) {
      throw editError("stale_guards", "The project changed before compilation. Prepare a fresh preview.");
    }
    verifyProgramHistory(head, history);
    const workflow = row?.archived ? undefined : row;
    const expectedWorkflow = activeWorkflow(workflow);
    const scene = history.workflowState();
    const run = workflow?.run;
    if (scene.ownership.length || scene.shellLock || scene.scopeLock || scene.importedShellMarker || scene.interior?.permits.length ||
        workflow?.shellMarker || run?.shellSource === "imported_shell" || run?.shellDiffApproval || Object.values(run?.artifacts ?? {}).some(artifact =>
          artifact && "candidate" in artifact && artifact.candidate.shellConflictDiff)) {
      throw new Error("This project has workflow-managed geometry or a protected shell. Read workflow.get and submit work at the current build node.");
    }
    const live = verifyDraft(host, { guards: liveEditGuards(view), catalog: view.build.blockCatalog,
      programContext: view.build, unitScope: view.build.unitScope });
    if (live.build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const query = captureToolScene(history, head.id, head.generation);
    const budget = sceneToolBudget(input.kind === "program" ? "program.preview" : "project.preview_import", { signal: host.signal });
    let blocks: readonly SceneBlock[];
    const scoped = { size: head.summary.size, expandable: head.summary.expandable, projectBounds: buildProjectBounds(head.summary.size),
      query, get blocks() { return blocks ??= readForTool(query, null, budget); },
      writeRange: view.build.writeRange && structuredClone(view.build.writeRange),
      writeMask: view.build.writeMask && new Set(view.build.writeMask) };
    const build = Object.defineProperties({} as CandidateContext, {
      ...Object.getOwnPropertyDescriptors(view.build), ...Object.getOwnPropertyDescriptors(scoped),
    });
    Object.defineProperties(build, { query: { enumerable: false }, blocks: { enumerable: false } });
    const source = await compile(build, { build, head, history, workflow });
    verifyProgramHistory(head, history);
    const result = await prepareProgramScene(head, history, build, id, host.owner, source, scope, strict, expectedWorkflow);
    const bound = source.strict && expectedWorkflow ? { source: source.strict.source, node: { ...expectedWorkflow, nodeId: source.strict.nodeId } } : undefined;
    return { ...result, capacity: result.info.capacity, sourceDigest: source.sourceDigest, onPrepared: source.onPrepared,
      authorizesEntities: !!source.recipe,
      strict: strict ? { bound } : undefined };
  });
}

export async function inspectEditCandidate(host: EditHost, previewId: string) {
  const item = getDraft(host, previewId);
  const verify = () => {
    getDraft(host, previewId);
    verifyDraft(host, item);
  };
  const durable = async () => {
    await verifyPreviewHead(item.head, item.prepared.expectedWorkflow, agentReadScope(host));
    verify();
  };
  await durable();
  return { verify, durable, overlay: item.overlay, patch: item.prepared.patch, capacity: item.capacity,
    size: item.prepared.size ?? item.head.summary.size, regions: item.info?.parts };
}

export async function readStrictProgramPreview(context: CandidateContext, authority: { owner: string; windowId?: string; caller: WorkflowCaller },
  previewId: string, node: StrictNode, target: StrictProgramSource["target"]) {
  const item = drafts().get(previewId);
  const bound = item?.strict?.bound;
  if (!bound || item.authority.owner !== authority.owner || item.authority.windowId !== authority.windowId ||
      (item.authority.caller ?? "mcp") !== authority.caller || item.head.id !== context.projectId ||
      item.catalog !== context.blockCatalog || context.revision !== item.guards.revision ||
      context.contextRevision !== item.guards.contextRevision || !sameWorkflowValue(bound.node, node) ||
      !sameWorkflowValue(bound.source.target, target)) return;
  const scope = agentReadScope(item.authority);
  const head = await (await getProjectStorageOperations()).readHead(context.projectId, scope);
  if (head?.generation === context.revision && head.summary.workflowMode === "strict_replication" &&
      !head.summary.archived && matchesSavedHead(head, item.head)) {
    try { verifyDraft(item.authority, item); } catch { return; }
    return bound.source;
  }
}

export function discardEdit(host: EditHost, input: EditTarget) {
  return runAgentOperation(host, { ...input, action: "edit_discard", args: { previewId: input.previewId } }, async ({ receipt }) => {
    const item = getDraft(host, input.previewId, true);
    await release(drafts(), item, "discarded");
    const result = { ...receipt, scope: "session", status: "discarded", resultRef: item.previewId } as const;
    return { result, receipt: result };
  }, saved => ({ ...saved.receipt, scope: "session", status: "discarded", resultRef: input.previewId, replayed: true }));
}

export function releaseEditCandidate(host: AgentAuthority, previewId: string) {
  const item = getDraft(host, previewId, true);
  if (item.pending) return false;
  void release(drafts(), item, "discarded");
  return true;
}

export function hasUnsettledAgentCandidate(host: AgentAuthority, previewId: string) {
  const item = drafts().get(previewId);
  return !!item?.pending && ownerKey(item.authority) === ownerKey(host) && item.authority.windowId === host.windowId;
}

type Committed = Awaited<ReturnType<typeof commitAgentOperation>> & {
  superseded?: boolean;
  programState?: PreparedAgentScene["programState"];
};
export type CandidateCommit = { receipt: AgentOperationResult["receipt"]; legacy?: Committed["receipt"]; program?: AgentProgramReceipt };
type CommitEffects = (write: (scope: ProjectLiveScope, sessionId: string, retention?: ProjectLiveScope) => Promise<Committed>,
  prepared?: PreparedAgentScene) => Promise<Committed>;

async function replayCommit(host: EditHost, input: EditTarget, digest: string, scope: ProjectLiveScope): Promise<Committed> {
  const { opId, previewId } = input;
  const key = await agentOperationKey(host, opId);
  const read = await captureAgentResultRead(host, opId, key, digest, scope);
  const saved = read && await readAgentSideEvidence(read, key);
  host.verify();
  if (!saved?.row.operation || saved.row.operation.receipt.resultRef !== previewId) {
    throw editError("result_unknown", "The durable receipt is no longer available.");
  }
  const item = drafts().get(previewId);
  const pending = item?.authority.owner === host.owner && item.authority.projectId === host.projectId ? item.pending : undefined;
  const live = host.read().build.projectScene;
  const change = !saved.superseded && pending?.draft && live && !("kind" in pending.input.next) &&
    matchesProjectRecordReply(pending.input, saved.receipt) && sameProjectExpected(live.head, saved.receipt.before) &&
    pending.draft.overlay.belongsTo(live.history) ? { ...pending.draft, head: pending.input.next, receipt: saved.receipt } : undefined;
  return { receipt: saved.row.receipt, operation: saved.row.operation, replayed: true, change, superseded: saved.superseded,
    programState: change ? item?.prepared.programState : undefined };
}

export function commitEdit(host: EditHost, input: EditTarget, withWriter: CommitEffects): Promise<CandidateCommit> {
  return runAgentOperation(host, { ...input, action: "edit_commit", args: { previewId: input.previewId } }, async ({ key, digest, receipt }) => {
    const item = getDraft(host, input.previewId);
    if (item.strict) throw new Error(strictReplicationWriteError);
    const verify = () => {
      const { build } = verifyDraft(host, item);
      if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
      return build;
    };
    verify();
    const sourceDigest = item.sourceDigest ? await workflowDigest([item.digest, item.sourceDigest]) : item.digest;
    const write = await withWriter(async (scope, sessionId, retention) => {
      checkProjectLiveScope(scope);
      const { build, selection } = verifyDraft(host, item);
      requireAgentSceneHead(item.head, build.projectScene);
      if (!build.projectScene) throw unavailable();
      const writer = { signal: scope.signal, verifyCurrent() { scope.verifyCurrent(); verify(); } };
      item.prepared = await prepareAgentProgramAttachments(item.prepared, agentReadScope(host, writer));
      const read = () => {
        const current = verify();
        if (!current.projectScene) throw unavailable();
        return withBuildContext(current, { projectScene: current.projectScene });
      };
      const authority = bindAgentSceneWrite(host, writer, sessionId, withBuildContext(build, { projectScene: build.projectScene }), read,
        { selection: item.usesSelection ? selection : undefined, entityPatch: item.authorizesEntities ? item.prepared.patch : undefined });
      const reader = item.prepared.patch && retention ? await (await getProjectStorageOperations()).openReader(item.head, retention) : undefined;
      try {
        return await commitAgentOperation(build.projectScene.head, host.owner, key, build, item.prepared, {
          digest, result: item.committed, candidate: { guards: item.guards, sourceDigest },
          receipt: { ...receipt, scope: "durable", status: "committed", resultRef: item.previewId },
        }, authority);
      } catch (error) {
        if (error instanceof AgentProjectWriteUnknown) {
          if (reader) error.retainReader(reader);
          item.pending = error;
        }
        throw error;
      } finally {
        if (reader && item.pending?.reader !== reader) await reader.release();
      }
    }, item.prepared);
    await release(drafts(), item, "committed");
    const saved = write.operation!;
    return { result: { receipt: { ...saved.receipt, replayed: write.replayed }, legacy: write.receipt,
      program: saved.result as AgentProgramReceipt | undefined }, receipt: saved.receipt };
  }, async saved => {
    const item = drafts().get(input.previewId);
    const legacy = await withWriter(scope => replayCommit(host, input, saved.digest, scope), item?.prepared);
    if (item && ownerKey(item.authority) === ownerKey(host) && item.authority.windowId === host.windowId) await release(drafts(), item, "committed");
    return { receipt: { ...saved.receipt, replayed: true }, legacy: legacy.receipt, program: saved.result as AgentProgramReceipt | undefined };
  });
}
