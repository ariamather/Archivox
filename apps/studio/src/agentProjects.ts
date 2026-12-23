import { SceneOverlay } from "../../../packages/core/src/index.ts";
import { checkEditGuards, editError, type EditGuards } from "../../../packages/agent-tools/src/edit-transaction.ts";
import {
  agentLookupScope, agentReadScope, agentRequestQuery, bindAgentWrite, readAgentHistoryLive,
  verifyAgentHistoryDomain, agentEditorGrant, bindAgentSceneWrite, verifyAgentWriterScene,
  authorizeAgentProjectWrite, type AgentProjectCreationAuthority, commitAgentProjectCreation,
  commitAgentOperation, emptyAgentDiff, type AgentOperationResult, type PreparedAgentScene,
} from "./projectStore/agentWrites.ts";
import {
  refreshProjectDocumentVisibility, withProjectDocumentCreationLookup, withProjectDocumentTarget,
  type ProjectLiveScope, checkProjectLiveScope,
} from "./projectStore/scope.ts";
import { createSessionProject } from "./projectStore/edits.ts";
import { type StudioProjectEdit, studioEditMutation } from "./projectStore/prepareEdit.ts";
import { projectHeadToken, type ProjectHead } from "./projectStore/records.ts";
import type { AgentAuthority, OperationContext } from "./agentOperations.ts";
import type { BuildContext } from "./buildContext.ts";
import { prepareColdHistoryMove, preparedHistoryDraft } from "./historyMove.ts";
import { getNativeBridge } from "./nativeBridge.ts";
import type { ProjectResizeCommit, ProjectResizeRequest } from "./projectResizeStorage.ts";
import { readProjectSize } from "./projectSize.ts";
import { matchesSavedHead, type ConfirmedProjectScene, type ConfirmedSceneWrite } from "./projectWriteSet.ts";
import { newProjectSize } from "./scene.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { listProjects, removeProject } from "./storage.ts";

export const projectToolNames = ["project.list", "project.create", "project.select", "project.rename",
  "project.resize", "project.delete", "history.list", "history.checkout", "project.export", "scene_viewport"] as const;
export type ProjectTool = typeof projectToolNames[number];
export const isProjectTool = (name: string): name is ProjectTool => projectToolNames.some(item => item === name);

export function checkProjectGuards(build: BuildContext, args: Record<string, unknown>) {
  if (args.expectedProjectId !== build.projectId) throw new Error("Project changed. Read scene_state.");
  if (args.expectedRevision !== build.revision) throw new Error("Build changed. Read scene_state.");
  if (args.expectedContextRevision !== build.contextRevision) throw new Error("User context changed. Read scene_context.");
}

export type ProjectHost = {
  sessionId: string;
  scope: () => ProjectLiveScope;
  current: () => BuildContext & { projectScene: ConfirmedProjectScene; selectionRevision?: number };
  activeProject: () => ConfirmedProjectScene | undefined;
  activate: (id: string, verifyCurrent?: () => void) => Promise<ConfirmedProjectScene>;
  refresh: (change?: ConfirmedSceneWrite) => Promise<void>;
  retainSuccessor?: () => ProjectLiveScope | undefined;
  resize: (request: Pick<ProjectResizeRequest, "target" | "readScope" | "verifyCurrent" | "origin">) => Promise<ProjectResizeCommit>;
  deleted: (id: string) => Promise<void>;
  confirmDelete: (name: string) => boolean;
  export: (name: "project.export" | "scene_viewport", args: Record<string, unknown>) => Promise<unknown>;
};

async function readTarget(id: string, scope: ProjectLiveScope) {
  await refreshProjectDocumentVisibility(scope, id);
  return (await getProjectStorageOperations()).readHead(id, scope);
}

function projectReply(head: ProjectHead, length: number, switched = false) {
  return { projectId: head.id, name: head.summary.title, revision: head.generation, switched,
    history: { cursor: head.cursor, length } };
}

async function verifySavedProject(host: ProjectHost, head: ProjectHead, scope: ProjectLiveScope) {
  const saved = await (await getProjectStorageOperations()).readHead(head.id, scope);
  const latest = host.current();
  if (!matchesSavedHead(saved, head) || latest.projectScene.head !== head) throw editError("stale_guards", "Build changed. Read scene_state.");
  return latest;
}

export async function creationState(host: ProjectHost, targetId: string) {
  const row = await readTarget(targetId, host.scope());
  if (!row) return { targetId, status: "deleted" as const, switched: false };
  if (row.summary.archived) return { targetId, status: "archived" as const, switched: false };
  const active = host.activeProject();
  if (active?.head.id === targetId) {
    return { targetId, status: "active" as const, ...projectReply(active.head, active.history.latestVersion) };
  }
  return { targetId, status: "committed" as const, switched: false };
}

function projectTitle(name: unknown) {
  const title = typeof name === "string" ? name.trim() : "";
  if (!title || title.length > 80) throw new Error("Supply a build name up to 80 characters.");
  return title;
}

async function availableProjects(scope: ProjectLiveScope) {
  return (await listProjects(scope)).filter(row => !row.archived).sort((a, b) => b.updated - a.updated);
}

type ProjectOperation = { authority: AgentAuthority; request: OperationContext; guards: EditGuards };

async function runProjectCreation(args: Record<string, unknown>, host: ProjectHost, { authority, request, guards }: ProjectOperation) {
  const title = projectTitle(args.name);
  const size = Object.hasOwn(args, "size") ? readProjectSize(args.size) : newProjectSize();
  const start = host.current();
  const route = agentReadScope(authority, host.scope());
  const verify = () => { checkProjectLiveScope(route); checkEditGuards(guards, host.current()); verifyAgentWriterScene(start, host.current()); };
  verify();
  const { head } = start.projectScene;
  await verifySavedProject(host, head, route);
  const { agentCreationKey } = await import("./agentOperations.ts");
  const key = Object.freeze({ opId: await agentCreationKey(authority, request.receipt.opId), requestDigest: request.digest });
  const query = agentRequestQuery(authority, request.receipt.opId, key.opId);
  const write = bindAgentWrite(authority, route, attempt => {
    verify();
    const { facts, operation } = attempt;
    if (operation.kind !== "blank" || facts.creation?.opId !== key.opId || facts.agent?.requestDigest !== key.requestDigest) {
      throw editError("stale_guards", "The project creation no longer matches its initiating key.");
    }
    return {};
  });
  const creation: AgentProjectCreationAuthority = { ...write, key, withTarget: withProjectDocumentTarget,
    async withCreationLookup(key, route, action) {
      const lookup = await agentLookupScope(authority, query, route);
      return withProjectDocumentCreationLookup(key, lookup, action);
    } };
  const operation: AgentOperationResult = { digest: request.digest,
    receipt: { ...request.receipt, scope: "durable", status: "committed" } };
  const { projectId: targetId, after } = await commitAgentProjectCreation(title, size, creation, key, operation);
  const saved = { ...operation, result: targetId, receipt: { ...operation.receipt, after: after?.generation, resultRef: targetId } };
  const result = await activateCreated(host, targetId, async () => { verify(); await verifySavedProject(host, head, route); verify(); }, verify);
  await rememberCreatedProject(host, authority, saved, result);
  return result;
}

async function activateCreated(host: ProjectHost, targetId: string, before: () => Promise<void>, verify: () => void) {
  const state = await creationState(host, targetId);
  if (state.status !== "committed") return state;
  let activation = "context_changed";
  try {
    await before();
    activation = "failed";
    await host.activate(targetId, verify);
  } catch (error) {
    const latest = await creationState(host, targetId);
    if (latest.status !== "committed") return latest;
    try { verify(); } catch { activation = "context_changed"; }
    return { ...latest, activation, ...(activation === "failed" && { activationError: error instanceof Error ? error.message : String(error) }) };
  }
  const latest = await creationState(host, targetId);
  return latest.status === "active" ? { ...latest, switched: true }
    : latest.status === "committed" ? { ...latest, activation: "context_changed" } : latest;
}

async function rememberCreatedProject(host: ProjectHost, authority: AgentAuthority, saved: AgentOperationResult,
  result: Awaited<ReturnType<typeof activateCreated>>) {
  const { targetId, status, switched } = result;
  if (status !== "active" || !switched || saved.receipt.resultRef !== targetId) return;
  const { rememberProjectHandoff } = await import("./agentOperations.ts");
  checkProjectLiveScope(host.scope());
  if (host.activeProject()?.head.id === targetId) rememberProjectHandoff(authority, targetId, saved);
}

/** A verified creation receipt may resume activation from its original initiating context. */
export async function replayProjectCreation(host: ProjectHost, targetId: string, authority: AgentAuthority, guards: EditGuards,
  saved: AgentOperationResult) {
  let start: ReturnType<ProjectHost["current"]> | undefined;
  const verify = () => {
    authority.verify();
    checkProjectLiveScope(host.scope());
    if (!start || guards.projectId !== authority.projectId) throw editError("owner_mismatch", "The creation belongs to a different project.");
    const current = host.current();
    checkEditGuards(guards, current);
    verifyAgentWriterScene(start, current);
  };
  const result = await activateCreated(host, targetId, async () => {
    start = host.current();
    verify();
    await verifySavedProject(host, start.projectScene.head, agentReadScope(authority, host.scope()));
    verify();
  }, verify);
  await rememberCreatedProject(host, authority, saved, result);
  return result;
}

async function resizeAgentProject(args: Record<string, unknown>, host: ProjectHost, { authority, request, guards }: ProjectOperation) {
  const start = host.current();
  const target = readProjectSize(args.size, start.projectScene.head.summary.size);
  const verify = () => {
    authority.verify();
    const current = host.current();
    if (current.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    checkEditGuards(guards, current);
    verifyAgentWriterScene(start, current);
  };
  verify();
  const saved = await host.resize({ target, readScope: host.current, verifyCurrent: verify, origin: {
    kind: "agent", key: request.key,
    policy: { capture(input) {
      if (!("target" in input) || input.origin.kind !== "agent" || input.origin.key !== request.key || input.head !== start.projectScene.head) {
        throw editError("stale_guards", "The resize no longer matches the selected project and request.");
      }
      const write = bindAgentWrite(authority, input.scope, () => ({
        edit: agentEditorGrant(host.sessionId, start, input.scope, undefined, target),
      }));
      return { ...write, authorize: ({ head, activeWorkflow, opId, operation }) => authorizeAgentProjectWrite(write, {
        head, operation, logicalOpId: request.receipt.opId, facts: { projectId: head.id, opId, origin: "agent",
          expected: projectHeadToken(head), refsDigest: head.refsDigest, mutation: studioEditMutation(operation), activeWorkflow,
          agent: { windowSessionId: authority.owner, operationId: request.key, initiatingProjectId: authority.projectId, requestDigest: request.digest } },
      }, input.scope) };
    } },
    buildOperation: ({ head, generation, historyLength, previousSize, size, changed }) => ({
      digest: request.digest, receipt: { ...request.receipt, scope: "durable", status: "committed" },
      result: { ...projectReply(head, historyLength), revision: generation, switched: false, previousSize, size, changed },
    }),
  } });
  if (!saved.agentResult) throw editError("result_unknown", "The resize result could not be verified.");
  authority.signal?.throwIfAborted();
  authority.verify();
  return saved.agentResult;
}

async function deleteAgentProject(host: ProjectHost, head: ProjectHead, target: ProjectHead,
  verify: () => void, activate: (id: string) => Promise<ReturnType<typeof projectReply>>, { authority, request }: ProjectOperation) {
  if (!host.confirmDelete(target.summary.title)) return { deleted: false, projectId: head.id };
  verify();
  const route = agentReadScope(authority, host.scope());
  const active = await (await getProjectStorageOperations()).readFacts(target.id, route);
  if (!matchesSavedHead(active.head, target)) throw editError("stale_guards", "The target changed before deletion.");
  const base = { projectId: target.id, opId: request.key, origin: "agent" as const };
  const libraryAction = { ...base, kind: "delete" as const, before: target };
  const outcome = { ...projectReply(head, head.latestVersion), deleted: true };
  const operation = { kind: "delete" as const };
  const write = bindAgentWrite(authority, route, () => { verify(); return {}; });
  const scope = await authorizeAgentProjectWrite(write, { head: target, logicalOpId: request.receipt.opId, operation,
    facts: { ...base, expected: projectHeadToken(target), refsDigest: target.refsDigest, mutation: operation, activeWorkflow: active.activeWorkflow,
      libraryAction, agent: { windowSessionId: authority.owner, operationId: request.key, initiatingProjectId: authority.projectId,
        requestDigest: request.digest }, result: { operation: { digest: request.digest, result: outcome,
        receipt: { ...request.receipt, scope: "durable", status: "committed", resultRef: target.id } } } },
  }, route);
  await removeProject(target.id, target.generation, { ...scope, recoveryScope: write.recoveryScope });
  await host.deleted(target.id);
  if (target.id !== head.id) return outcome;
  const [next] = await availableProjects(route);
  const id = next?.id ?? (await createSessionProject({ kind: "blank", title: "未命名建筑", size: newProjectSize(), expandable: true }, route)).id;
  return { ...await activate(id), deleted: true };
}

async function stageAgentHistory(host: ProjectHost, build: ReturnType<ProjectHost["current"]>, position: number, scope: ProjectLiveScope) {
  const { head, history } = build.projectScene;
  const reader = await (await getProjectStorageOperations()).openReader(head, scope);
  try {
    await verifyAgentHistoryDomain(reader, position, build.writeRange, build.writeMask, scope.signal);
    if (position === head.cursor) return;
    const move = await prepareColdHistoryMove(history, position, reader, scope.signal);
    if (move?.patch.kind !== "move") throw editError("stale_guards", "The selected history move is no longer retained.");
    const overlay = preparedHistoryDraft(move.patch, history)?.overlay;
    if (!overlay) throw editError("stale_guards", "The original history overlay is unavailable.");
    await verifySavedProject(host, head, scope);
    return { overlay, patch: move.patch, title: move.title,
      operation: { kind: "move", cursor: position, updated: Date.now(), patch: move.patch } satisfies StudioProjectEdit };
  } finally { await reader.release(); }
}

export async function runProjectTool(name: ProjectTool, args: Record<string, unknown>, host: ProjectHost, operation?: ProjectOperation) {
  const scope = host.scope();
  if (name === "project.list") {
    const projects = await availableProjects(scope);
    return { projects: projects.map(row => ({ id: row.id, name: row.title, revision: row.generation, updated: row.updated, own: true })) };
  }
  if (name === "project.export" || name === "scene_viewport") return host.export(name, args);
  if (name === "project.create" || name === "project.resize") {
    if (!operation) throw editError("invalid_op_id", "This command requires a keyed project operation.");
    return name === "project.create" ? runProjectCreation(args, host, operation) : resizeAgentProject(args, host, operation);
  }
  const build = host.current();
  const { head, history } = build.projectScene;
  await verifySavedProject(host, head, scope);
  if (name === "history.list") {
    const reader = await (await getProjectStorageOperations()).openReader(head, scope);
    try { return await readAgentHistoryLive(reader, args, scope.signal); }
    finally { await reader.release(); }
  }
  const verify = () => {
    checkProjectLiveScope(scope);
    operation?.authority.verify();
    const live = host.current();
    checkProjectGuards(live, args);
    if (operation) checkEditGuards(operation.guards, live);
    verifyAgentWriterScene(build, live, name === "project.select");
  };
  verify();
  const activate = async (id: string) => {
    verify();
    const selected = await host.activate(id, verify);
    return projectReply(selected.head, selected.history.latestVersion, true);
  };
  const target = name === "project.select" || name === "project.delete" ?
    args.id === head.id ? head : await readTarget(String(args.id), scope) : undefined;
  if ((name === "project.select" || name === "project.delete") && !target) throw new Error("Build is unavailable. Read project.list.");
  if (name === "project.select") {
    if (target?.id === head.id) return projectReply(head, history.latestVersion);
    if (!target || target.summary.archived) throw new Error("Restore the archived project before opening it.");
    return activate(target.id);
  }
  if (!operation) throw editError("invalid_op_id", "This command requires a keyed project operation.");
  if (name === "project.delete") {
    if (!target || target.summary.title !== args.name) throw new Error("Repeat the saved project name exactly.");
    return deleteAgentProject(host, head, target, verify, activate, operation);
  }
  const { request, authority } = operation;
  const original = name === "project.rename" ? stageAgentRename(head, history, projectTitle(args.name)) :
    await stageAgentHistory(host, build, Number(args.position), { ...scope, verifyCurrent: verify });
  const patch = original?.patch;
  const reply = (before: ProjectHead) => projectReply({ ...before, generation: before.generation + Number(!!patch),
    cursor: patch?.to.cursor ?? before.cursor, summary: { ...before.summary, title: original?.title ?? before.summary.title } },
  patch?.to.latestVersion ?? before.latestVersion);
  const result = reply(head);
  const route = { ...scope, verifyCurrent: verify };
  const write = bindAgentSceneWrite(authority, route, host.sessionId, build, host.current);
  // Native approval stays bound to the event's registered predecessor.
  const retain = name === "project.rename" && patch && !getNativeBridge() ? host.retainSuccessor?.() : undefined;
  const prepared: PreparedAgentScene = { ...original, diff: emptyAgentDiff(head, request.key),
    renameRebase: retain && { retain, result: reply, authorize(before) {
      verify();
      const rebased = { ...build, projectScene: { head: before, history } };
      return bindAgentSceneWrite(authority, route, host.sessionId, rebased, () => { verify(); return rebased; });
    } } };
  const saved = await commitAgentOperation(head, authority.owner, request.key, build, prepared,
    { digest: request.digest, receipt: { ...request.receipt, scope: "durable", status: "committed" }, result }, write);
  if (saved.change) await host.refresh(saved.change);
  return saved.operation?.result ?? result;
}

function stageAgentRename(head: ProjectHead, history: ConfirmedProjectScene["history"], title: string) {
  const overlay = new SceneOverlay(history);
  const patch = overlay.stageRetitle(head.summary.title, title, { label: "Rename build", author: "agent", time: Date.now() });
  return { overlay, patch, title, operation: undefined };
}
