import { SceneOverlay } from "../../../packages/core/src/index.ts";
import { checkEditGuards, editError, type EditGuards } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { checkHistoryMove, readAgentHistory } from "./agentHistory.ts";
import type { BuildContext } from "./buildContext.ts";
import {
  createAgentProject, listProjects, readAgentProjectCreation, readProjectHead, removeProject, saveProjectPatch,
  type ConfirmedProjectScene, type ConfirmedSceneWrite,
} from "./storage.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { isProjectCreationOpId, projectCommitDigest, projectSummary, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { sameProjectScene } from "./projectWriteSet.ts";
import { demoSize } from "./scene.ts";
import { readProjectSize } from "./projectSize.ts";
import type { AgentAuthority, OperationContext } from "./agentOperations.ts";
import type { AgentOperationResult } from "./storage.ts";
import type { ProjectResizeCommit, ProjectResizeReply, ProjectResizeRequest } from "./projectResizeStorage.ts";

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
  current: () => BuildContext & { projectScene: ConfirmedProjectScene };
  activeProject: () => ConfirmedProjectScene | undefined;
  activate: (id: string, verifyCurrent?: () => void) => Promise<ConfirmedProjectScene>;
  refresh: (change: ConfirmedSceneWrite) => Promise<void>;
  resize: (request: Pick<ProjectResizeRequest, "target" | "readScope" | "verifyCurrent" | "origin">) => Promise<ProjectResizeCommit>;
  deleted: (id: string) => Promise<void>;
  confirmDelete: (name: string) => boolean;
  export: (name: "project.export" | "scene_viewport", args: Record<string, unknown>) => Promise<unknown>;
};

async function readTarget(id: string) {
  const row = await libraryStorage().projectHead(id);
  if (!row) throw new Error("Build is unavailable. Read project.list.");
  return projectSummary(row);
}

function projectReply(head: ProjectHead, length: number, switched = false) {
  return { projectId: head.id, name: head.summary.title, revision: head.generation, switched,
    history: { cursor: head.cursor, length } };
}

async function verifySavedProject(host: ProjectHost, head: ProjectHead) {
  const saved = await readProjectHead(head.id);
  const latest = host.current();
  if (!saved || saved.generation !== head.generation || !sameProjectScene(saved, head) || latest.projectScene.head !== head) {
    throw new Error("Build changed. Read scene_state.");
  }
  return latest;
}

export async function creationState(host: ProjectHost, targetId: string) {
  const row = await libraryStorage().projectHead(targetId);
  const target = row?.summary;
  if (!target) return { targetId, status: "deleted" as const, switched: false };
  if (target.archived) return { targetId, status: "archived" as const, switched: false };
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

async function availableProjects() {
  return (await listProjects()).filter(row => !row.archived).sort((a, b) => b.updated - a.updated);
}

async function runProjectCreation(args: Record<string, unknown>, host: ProjectHost, operation?: ProjectOperation) {
  const title = projectTitle(args.name);
  const { opId, expectedProjectId, expectedRevision, expectedContextRevision } = args;
  if (opId !== undefined && !isProjectCreationOpId(opId)) throw new Error("Invalid project creation opId.");
  const size = Object.hasOwn(args, "size") ? readProjectSize(args.size) : undefined;
  // Keep the original tuple for omitted size so saved creation receipts still replay.
  const legacyArgs = [title, expectedProjectId, expectedRevision, expectedContextRevision];
  const request = operation?.request;
  const key = request && operation ? {
    opId: await (await import("./agentOperations.ts")).agentCreationKey(operation.authority, request.receipt.opId),
    requestDigest: request.digest,
  } : opId === undefined ? undefined : {
    opId, requestDigest: await projectCommitDigest(JSON.stringify(size ? [...legacyArgs, size] : legacyArgs)),
  };
  const verify = () => checkProjectGuards(host.current(), args);
  const readReceipt = () => key && readAgentProjectCreation(key);
  let targetId = await readReceipt();
  if (!targetId) {
    try {
      await verifySavedProject(host, host.current().projectScene.head);
      targetId = await createAgentProject(title, size ?? demoSize, verify, key, request && { digest: request.digest,
        receipt: { ...request.receipt, scope: "durable", status: "committed" },
      });
    } catch (error) {
      // A concurrent call may win while this window is validating its guards,
      // or the store may commit before its response is lost.
      targetId = await readReceipt();
      if (!targetId) throw error;
    }
  }
  const state = await creationState(host, targetId);
  if (state.status !== "committed") return state;
  let activation = "context_changed";
  try {
    verify();
    await verifySavedProject(host, host.current().projectScene.head);
    verify();
    activation = "failed";
    await host.activate(targetId, verify);
  } catch (error) {
    const latest = await creationState(host, targetId);
    if (latest.status !== "committed") return latest;
    try { verify(); } catch { activation = "context_changed"; }
    return { ...latest, activation, ...(activation === "failed" && {
      activationError: error instanceof Error ? error.message : String(error),
    }) };
  }
  const latest = await creationState(host, targetId);
  return latest.status === "active" ? { ...latest, switched: true }
    : latest.status === "committed" ? { ...latest, activation: "context_changed" } : latest;
}

type ProjectOperation = { authority: AgentAuthority; request: OperationContext; guards: EditGuards };

async function resizeAgentProject(args: Record<string, unknown>, host: ProjectHost, operation?: ProjectOperation) {
  if (!operation) throw editError("invalid_op_id", "Resize requires a keyed project operation.");
  const { authority, request, guards } = operation;
  function verify() {
    authority.verify();
    const current = host.current();
    if (current.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    checkEditGuards(guards, current);
    return current;
  }
  verify();
  const { receipt } = await host.resize({
    target: readProjectSize(args.size),
    readScope: host.current,
    verifyCurrent: verify,
    origin: {
      kind: "agent",
      key: request.key,
      buildOperation: ({ head, generation, historyLength, previousSize, size, changed }) => ({
        digest: request.digest,
        receipt: { ...request.receipt, scope: "durable", status: "committed" },
        result: { ...projectReply(head, historyLength), revision: generation, switched: false, previousSize, size, changed },
      }),
    },
  });
  // The resize writer verifies the receipt and its embedded reply before returning it.
  return (receipt.result as { operation: { result: ProjectResizeReply } }).operation.result;
}

async function deleteAgentProject(host: ProjectHost, head: ProjectHead, historyLength: number, target: Awaited<ReturnType<typeof readTarget>>,
  verify: () => void, activate: (id: string) => ReturnType<typeof projectReply> | Promise<ReturnType<typeof projectReply>>,
  operation?: ProjectOperation) {
  if (!host.confirmDelete(target.title)) return { deleted: false, projectId: head.id };
  verify();
  const request = operation?.request;
  const result = { ...projectReply(head, historyLength), deleted: true };
  if (operation && request) await (await import("./agentOperations.ts")).claimUncertainOperation(operation.authority, request, target.id);
  await removeProject(target.id, target.generation, request && { key: request.key, result: {
    digest: request.digest, result, receipt: { ...request.receipt, scope: "durable", status: "committed", resultRef: target.id },
  } });
  await host.deleted(target.id);
  if (target.id !== head.id) return result;
  const [next] = await availableProjects();
  return { ...await activate(next?.id ?? await createAgentProject("未命名建筑", demoSize)), deleted: true };
}

async function selectAgentProject(id: unknown, head: ProjectHead, historyLength: number,
  activate: (id: string) => Promise<ReturnType<typeof projectReply>>) {
  if (id === head.id) return projectReply(head, historyLength);
  const other = await readTarget(String(id));
  if (other.archived) throw new Error("Restore the archived project before opening it.");
  return activate(other.id);
}

export async function runProjectTool(name: ProjectTool, args: Record<string, unknown>, host: ProjectHost, operation?: ProjectOperation) {
  if (name === "project.create") return runProjectCreation(args, host, operation);
  if (name === "project.resize") return resizeAgentProject(args, host, operation);
  const build = host.current();
  if (name === "project.list") {
    const projects = await availableProjects();
    return { projects: projects.map(row => ({ id: row.id, name: row.title, revision: row.generation, updated: row.updated, own: true })) };
  }
  if (name === "project.export" || name === "scene_viewport") return host.export(name, args);
  const { head, history } = build.projectScene;
  const latest = await verifySavedProject(host, head);
  if (name === "history.list") return readAgentHistory(history, head.summary.title, args);
  const verify = () => checkProjectGuards(host.current(), args);
  verify();
  const activate = async (id: string) => {
    verify();
    const { head, history } = await host.activate(id);
    return projectReply(head, history.latestVersion, true);
  };
  if (name === "project.select") return selectAgentProject(args.id, head, history.latestVersion, activate);
  const overlay = new SceneOverlay(history);
  let patch;
  let moveTitle;
  if (name === "project.rename") {
    const title = projectTitle(args.name);
    patch = overlay.stageRetitle(head.summary.title, title, { label: "Rename build", author: "agent", time: Date.now() });
  } else if (name === "project.delete") {
    const target = args.id === head.id ? projectSummary(head) : await readTarget(String(args.id));
    if (target.title !== args.name) throw new Error("Repeat the saved project name exactly.");
    return deleteAgentProject(host, head, history.latestVersion, target, verify, activate, operation);
  } else {
    const position = Number(args.position);
    checkHistoryMove(history, position, latest.writeRange, latest.writeMask);
    moveTitle = history.titleAtVersion(head.summary.title, position);
    patch = overlay.stageMove(position);
  }
  const request = operation?.request;
  if (!patch && !request) return projectReply(head, history.latestVersion);
  const after = { ...head, generation: head.generation + Number(Boolean(patch)), cursor: patch?.to.cursor ?? head.cursor,
    summary: { ...head.summary, title: moveTitle ?? (name === "project.rename" ? projectTitle(args.name) : head.summary.title) } };
  const receipt: AgentOperationResult | undefined = request && { digest: request.digest,
    receipt: { ...request.receipt, status: "committed", scope: "durable" }, result: projectReply(after, patch?.to.latestVersion ?? history.latestVersion) };
  const result = await saveProjectPatch({ head, patch, moveTitle, projectScene: build.projectScene, opId: request?.key ?? crypto.randomUUID(),
    verifyCurrent: verify, writeOrigin: patch ? "agent" : undefined, agentOperation: receipt });
  if (!patch) return projectReply(head, history.latestVersion);
  await host.refresh({ head: result.head, patch, receipt: result.receipt });
  return projectReply(result.head, patch.to.latestVersion);
}
