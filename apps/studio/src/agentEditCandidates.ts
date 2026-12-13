import { projectSceneCapacity, type ProjectCapacity } from "./project/capacity.ts";
import { verifyPreviewHead } from "./agent/previewRead.ts";
import { equalWriteMask } from "./sceneReadGeometry.ts";
import { SceneOverlay, type SceneBlock, type SceneHistory } from "../../../packages/core/src/index.ts";
import { planMaterialReplacement, type ScopedEditContext } from "../../../packages/agent-tools/src/index.ts";
import { buildProjectBounds, planBuildEdit } from "../../../packages/agent-tools/src/build-edit.ts";
import { parseTemplateEditRequest, planTemplateEdit } from "../../../packages/agent-tools/src/template-edit.ts";
import { parseBuildOperationsRequest, planBuildOperations } from "../../../packages/agent-tools/src/build-operations.ts";
import { checkEditGuards, editError, type EditGuards, type EditTarget } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { agentLibrary, agentOperationKey, markPreviewReceipt, ownerKey, runAgentOperation, type AgentAuthority } from "./agentOperations.ts";
import { prepareProgramScene, type AgentProgramReceipt, type ProgramSource } from "./agentProgramsStorage.ts";
import type { BuildContext } from "./buildContext.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { strictReplicationWriteError, type ActiveWorkflowGuard, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { confirmedProjectHistory, requireGeneration, sameProjectScene, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { commitAgentOperation, readAgentOperationRow, type AgentOperationResult, type PreparedAgentScene } from "./storage.ts";
import type { Size } from "./scene.ts";
import { workflowDigest } from "./workflowRunState.ts";
import type { ProgramSnapshot, StrictProgramSource } from "./standaloneProgram.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { buildAxes } from "@voxel/workflow-kernel/buildInspection";

export type CandidateContext = BuildContext & ProjectSceneBinding & { selectionRevision?: number };
export type EditHost = AgentAuthority & {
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
  strict?: { bound?: StrictDraft };
};
type PlannedDraft = DraftScene & { onPrepared?: () => void };
type Draft = DraftScene & {
  authority: EditHost;
  opId: string;
  guards: EditGuards;
  head: ProjectHead;
  catalog: BuildContext["blockCatalog"];
  programContext?: Pick<BuildContext, "templateDataVersion" | "writeRange" | "writeMask">;
  previewId: string;
  stagedVersion?: number;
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
    if (item.expiresAt <= Date.now()) release(table, item, "expired");
  }
  return table;
}

function release(table: Map<string, Draft>, item: Draft, status: "expired" | "committed" | "discarded") {
  table.delete(item.previewId);
  clearTimeout(item.timer);
  markPreviewReceipt(item.authority, item.opId, status);
}

function save(item: Omit<Draft, "timer">) {
  const table = drafts();
  if (table.size === maxDrafts) release(table, table.values().next().value!, "expired");
  const timer = setTimeout(() => {
    const saved = table.get(item.previewId);
    if (saved) release(table, saved, "expired");
  }, lifetimeMs);
  table.set(item.previewId, { ...item, timer });
}

function unavailable() {
  return editError("preview_expired", "Unknown previewId or expired candidate for this project and agent session.");
}

function getDraft(host: AgentAuthority, previewId: string) {
  host.verify();
  const item = drafts().get(previewId);
  if (!item || ownerKey(item.authority) !== ownerKey(host) || item.authority.windowId !== host.windowId) throw unavailable();
  return item;
}

export function liveEditGuards({ build, selection }: ReturnType<EditHost["read"]>): EditGuards {
  return { projectId: build.projectId, revision: build.revision, contextRevision: build.contextRevision,
    selectionRevision: selection?.selectionRevision ?? build.selectionRevision };
}

function verifyDraft(host: EditHost, guards: EditGuards, catalog: BuildContext["blockCatalog"], programContext?: Draft["programContext"]) {
  host.verify();
  const view = host.read();
  checkEditGuards(guards, liveEditGuards(view));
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

async function recheckWorkflow(head: ProjectHead, expected: ActiveWorkflowGuard | null | undefined) {
  if (expected === undefined) return;
  const { project, run } = await libraryStorage().workflowProjectState(head.id);
  if (!project || project.summary.archived || project.generation !== head.generation || !sameProjectScene(project, head) ||
      !sameWorkflowValue(expected, activeWorkflow(run))) {
    throw editError("stale_guards", "The project or workflow changed. Read workflow.get and prepare a fresh preview.");
  }
  return run?.run.runVersion;
}

async function prepareDraft(host: EditHost, input: DraftInput,
  prepare: (view: ReturnType<EditHost["read"]>, head: ProjectHead, history: SceneHistory, id: string) =>
    PlannedDraft | Promise<PlannedDraft>) {
  return runAgentOperation(host, input, async ({ receipt, digest }) => {
    const view = host.read();
    const liveGuards = liveEditGuards(view);
    checkEditGuards(input.guards, liveGuards, input.usesSelection);
    if (view.build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const head = requireGeneration(await libraryStorage().projectHead(host.projectId), input.guards.revision);
    if (head.summary.archived) throw new Error("Restore this project before editing.");
    const history = await confirmedProjectHistory(head, view.build.projectScene);
    const random = crypto.getRandomValues(new Uint8Array(32));
    const previewId = "program-" + Array.from(random, byte => byte.toString(16).padStart(2, "0")).join("");
    const { blockCatalog, templateDataVersion, writeRange, writeMask } = view.build;
    const { onPrepared, ...scene } = await prepare(view, head, history, previewId);
    const isProgram = scene.prepared.expectedWorkflow !== undefined;
    const guards = isProgram ? liveGuards : { ...input.guards };
    const programContext = isProgram ? { templateDataVersion, writeRange, writeMask } : undefined;
    let stagedVersion: number | undefined;
    if (isProgram) stagedVersion = await recheckWorkflow(head, scene.prepared.expectedWorkflow);
    else {
      const current = requireGeneration(await libraryStorage().projectHead(head.id), head.generation);
      if (!sameProjectScene(current, head)) throw editError("stale_guards", "The saved project changed while preparing this preview.");
    }
    const { build } = verifyDraft(host, guards, blockCatalog, programContext);
    if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const expiresAt = Date.now() + lifetimeMs;
    save({ ...scene, authority: host, opId: input.opId, previewId, head, guards, digest,
      catalog: blockCatalog, programContext, stagedVersion, expiresAt });
    onPrepared?.();
    const result = { previewId, expiresAt, diff: scene.prepared.diff, ...scene.info };
    return { result, receipt: { ...receipt, scope: "session", status: "staged", before: head.generation, resultRef: previewId } };
  }, async saved => {
    const item = getDraft(host, saved.receipt.resultRef!);
    await recheckWorkflow(item.head, item.prepared.expectedWorkflow);
    verifyDraft(host, item.guards, item.catalog, item.programContext);
    return saved.result as { previewId: string; expiresAt: number; diff: PreparedAgentScene["diff"] } & Partial<AgentProgramReceipt>;
  });
}

function expandForChanges(size: Size, changes: readonly SceneBlock[], expandable?: boolean) {
  if (!expandable) return size;
  const expanded = { ...size };
  for (const cell of changes) {
    if (cell.state === "minecraft:air") continue;
    expanded.width = Math.max(expanded.width, cell.x + 1);
    expanded.height = Math.max(expanded.height, cell.y + 1);
    expanded.length = Math.max(expanded.length, cell.z + 1);
  }
  return expanded;
}

function planVoxelEdit(edit: VoxelEdit, view: ReturnType<EditHost["read"]>, head: ProjectHead,
  history: SceneHistory, binding: { owner: string; opId: string }) {
  const { build, selection } = view;
  const { expandable, size } = head.summary;
  const context: ScopedEditContext = { ...selection, windowSessionId: binding.owner, projectId: head.id, generation: head.generation,
    selection: selection?.selection ?? null, selectionRevision: selection?.selectionRevision ?? 0,
    projectBounds: buildProjectBounds(size), expandable, scene: history, blockCatalog: build.blockCatalog,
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
    const { changes, diff } = await planVoxelEdit(edit, view, head, history, { owner: host.owner, opId });
    const size = expandForChanges(head.summary.size, changes, head.summary.expandable);
    const overlay = new SceneOverlay(history);
    const label = edit.kind === "operations" && typeof edit.label === "string" ? edit.label : "Agent edit";
    const patch = overlay.stageEdit({ blocks: changes, meta: { author: "agent", label, time: Date.now() } });
    const { report: capacity } = projectSceneCapacity(history, patch, { size, expandable: head.summary.expandable });
    return { overlay, capacity, prepared: { patch, diff, size, label } };
  });
}

export function prepareProgramEdit(host: EditHost, input: { opId: string; guards: EditGuards; kind: "program" | "import"; args: unknown },
  compile: (build: CandidateContext, snapshot: ProgramSnapshot) => Promise<ProgramSource>) {
  const action = input.kind === "program" ? "program.preview" : "project.preview_import";
  return prepareDraft(host, { ...input, action, args: [input.guards, input.args] }, async (view, head, history, id) => {
    const strict = head.summary.workflowMode === "strict_replication";
    if (strict && input.kind === "import") throw new Error(strictReplicationWriteError);
    const { project, run: row } = await libraryStorage().workflowProjectState(head.id);
    if (!project || project.summary.archived || project.generation !== head.generation || !sameProjectScene(project, head)) {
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
    const live = verifyDraft(host, liveEditGuards(view), view.build.blockCatalog, view.build);
    if (live.build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const scoped = { size: head.summary.size, expandable: head.summary.expandable, projectBounds: buildProjectBounds(head.summary.size),
      blocks: history.blocks(), writeRange: view.build.writeRange && structuredClone(view.build.writeRange),
      writeMask: view.build.writeMask && new Set(view.build.writeMask) };
    const build = Object.defineProperties({} as CandidateContext, {
      ...Object.getOwnPropertyDescriptors(view.build), ...Object.getOwnPropertyDescriptors(scoped),
    });
    const source = await compile(build, { build, head, history, workflow });
    verifyProgramHistory(head, history);
    const result = await prepareProgramScene(head, history, build, id, host.owner, source, strict);
    const bound = source.strict && expectedWorkflow ? { source: source.strict.source, node: { ...expectedWorkflow, nodeId: source.strict.nodeId } } : undefined;
    return { ...result, capacity: result.info.capacity, sourceDigest: source.sourceDigest, onPrepared: source.onPrepared,
      prepared: { ...result.prepared, expectedWorkflow }, strict: strict ? { bound } : undefined };
  });
}

export async function inspectEditCandidate(host: EditHost, previewId: string) {
  const item = getDraft(host, previewId);
  const verify = () => {
    getDraft(host, previewId);
    verifyDraft(host, item.guards, item.catalog, item.programContext);
  };
  const durable = async () => {
    await verifyPreviewHead(item.head, item.prepared.expectedWorkflow, item.stagedVersion, item.opId);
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
  const head = await libraryStorage().projectHead(context.projectId);
  if (head?.generation === context.revision && head.summary.workflowMode === "strict_replication" &&
      !head.summary.archived && sameProjectScene(head, item.head)) {
    try { verifyDraft(item.authority, item.guards, item.catalog, item.programContext); } catch { return; }
    return bound.source;
  }
}

export function discardEdit(host: EditHost, input: EditTarget) {
  return runAgentOperation(host, { ...input, action: "edit_discard", args: { previewId: input.previewId } }, async ({ receipt }) => {
    const item = getDraft(host, input.previewId);
    release(drafts(), item, "discarded");
    const result = { ...receipt, scope: "session", status: "discarded", resultRef: item.previewId } as const;
    return { result, receipt: result };
  }, saved => ({ ...saved.receipt, scope: "session", status: "discarded", resultRef: input.previewId, replayed: true }));
}

export function releaseEditCandidate(host: AgentAuthority, previewId: string) {
  release(drafts(), getDraft(host, previewId), "discarded");
}

type Committed = Awaited<ReturnType<typeof commitAgentOperation>>;
export type CandidateCommit = { receipt: AgentOperationResult["receipt"]; legacy?: Committed["receipt"]; program?: AgentProgramReceipt };
type CommitEffects = (write: (verify: () => void) => Promise<Committed>, prepared?: PreparedAgentScene) => Promise<Committed>;

async function replayCommit(host: EditHost, opId: string): Promise<Committed> {
  const saved = await readAgentOperationRow(host.projectId, host.owner, await agentOperationKey(host, opId));
  host.verify();
  if (!saved?.operation) throw editError("result_unknown", "The durable receipt is no longer available.");
  return { receipt: saved.receipt, operation: saved.operation, replayed: true, change: undefined };
}

export function commitEdit(host: EditHost, input: EditTarget, withWriter: CommitEffects = write => write(host.verify)): Promise<CandidateCommit> {
  return runAgentOperation(host, { ...input, action: "edit_commit", args: { previewId: input.previewId } }, async ({ key, digest, receipt }) => {
    const item = getDraft(host, input.previewId);
    if (item.strict) throw new Error(strictReplicationWriteError);
    const verify = () => {
      const { build } = verifyDraft(host, item.guards, item.catalog, item.programContext);
      if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
      return build;
    };
    const scene = verify();
    const sourceDigest = item.sourceDigest ? await workflowDigest([item.digest, item.sourceDigest]) : item.digest;
    const write = await withWriter(verifyWriter => commitAgentOperation(item.head, host.owner, key, scene, item.prepared, {
      digest, result: item.committed, candidate: { guards: item.guards, sourceDigest },
      receipt: { ...receipt, scope: "durable", status: "committed", resultRef: item.previewId },
    }, () => { verifyWriter(); verify(); }), item.prepared);
    release(drafts(), item, "committed");
    const saved = write.operation!;
    return { result: { receipt: { ...saved.receipt, replayed: write.replayed }, legacy: write.receipt,
      program: saved.result as AgentProgramReceipt | undefined }, receipt: saved.receipt };
  }, async saved => {
    const legacy = await withWriter(async () => replayCommit(host, input.opId));
    return { receipt: { ...saved.receipt, replayed: true }, legacy: legacy.receipt, program: saved.result as AgentProgramReceipt | undefined };
  });
}
