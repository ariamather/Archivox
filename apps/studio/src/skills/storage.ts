import { isBuiltinSkillId } from "../../../../packages/core/src/skills/builtins.ts";
import { skillContentHash, validateGuidanceLibrary, type GuidanceNodeDraft, type GuidanceSkill } from "../../../../packages/core/src/skills/guidance.ts";
import { isWorkflowInstance, type WorkflowInstanceId } from "../../../../packages/core/src/workflowGraph.ts";
import { readWorkflowReadStamp } from "../libraryStorage.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { projectDocumentScope, type ProjectLiveScope, checkProjectLiveScope } from "../projectStore/scope.ts";
import { readWebGuidance, saveWebNode, saveWebSkill, deleteWebSkill } from "../projectStore/session.ts";
import {
  checkGuidanceState, embeddedSkills, readOnlySkill, validateNodeDraft, type GuidanceState, type SkillInput,
} from "../projectStore/idb.ts";

export type { GuidanceState, SkillInput } from "../projectStore/idb.ts";

async function scopedGuidance(projectId: string, route: ProjectLiveScope) {
  checkProjectLiveScope(route);
  const scope = projectDocumentScope(route);
  const stamp = await readWorkflowReadStamp(projectId, scope);
  scope.signal.throwIfAborted();
  if (!stamp || stamp.head.id !== projectId || stamp.head.summary.archived) throw new Error("工程不存在或已归档。");
  return { scope, stamp, host: getNativeBridge() };
}

function userOnly(caller: string) {
  if (caller !== "user") throw new Error("仅工作台用户可以编辑节点配置。");
}

export async function readGuidanceState(projectId: string, includeLibrary: boolean, route: ProjectLiveScope): Promise<GuidanceState> {
  const { scope, stamp, host } = await scopedGuidance(projectId, route);
  const embedded = await embeddedSkills();
  scope.signal.throwIfAborted();
  const state = host ? await host.invoke<GuidanceState>("library_records", {
    request: { version: 3, op: "guidance", projectId, stamp, action: { kind: "read", includeLibrary } },
  }) : await readWebGuidance(stamp, includeLibrary, embedded, scope);
  scope.signal.throwIfAborted();
  return checkGuidanceState(state, embedded);
}

export async function saveNodeGuidance(projectId: string, nodeId: WorkflowInstanceId, input: GuidanceNodeDraft,
  expectedGuidanceRevision: number, caller: "user", route: ProjectLiveScope): Promise<number> {
  userOnly(caller);
  if (!isWorkflowInstance(nodeId) || !Number.isSafeInteger(expectedGuidanceRevision) ||
      expectedGuidanceRevision < 0 || expectedGuidanceRevision >= Number.MAX_SAFE_INTEGER) throw new Error("节点或配置版本无效。");
  validateNodeDraft(input);
  const draft = structuredClone(input);
  const { scope, stamp, host } = await scopedGuidance(projectId, route);
  const next = host ? await host.invoke<number>("library_records", {
    request: { version: 3, op: "guidance", projectId, stamp, action: { kind: "saveNode", caller, nodeId, draft, expectedGuidanceRevision } },
  }) : await saveWebNode(stamp, nodeId, draft, expectedGuidanceRevision, await embeddedSkills(), scope);
  checkProjectLiveScope(scope);
  return next;
}

export async function saveLibrarySkill(input: SkillInput, caller: "user", projectId: string, route: ProjectLiveScope): Promise<GuidanceSkill> {
  userOnly(caller);
  const { name, description, content, skillId = crypto.randomUUID() } = input;
  if (isBuiltinSkillId(skillId)) throw new Error(readOnlySkill);
  const { scope, stamp, host } = await scopedGuidance(projectId, route);
  const skill = { skillId, name, description, content, contentHash: await skillContentHash({ name, description, content }) };
  scope.signal.throwIfAborted();
  validateGuidanceLibrary([skill]);
  const result = host ? await host.invoke<GuidanceSkill>("library_records", {
    request: { version: 3, op: "guidance", projectId, stamp, action: { kind: "saveSkill", caller, skill } },
  }) : await saveWebSkill(stamp, skill, await embeddedSkills(), scope);
  checkProjectLiveScope(scope);
  return result;
}

export async function deleteLibrarySkill(skillId: string, caller: "user", projectId: string, route: ProjectLiveScope): Promise<void> {
  userOnly(caller);
  if (isBuiltinSkillId(skillId)) throw new Error(readOnlySkill);
  const { scope, stamp, host } = await scopedGuidance(projectId, route);
  if (host) await host.invoke("library_records", {
    request: { version: 3, op: "guidance", projectId, stamp, action: { kind: "deleteSkill", caller, skillId } },
  });
  else await deleteWebSkill(stamp, skillId, scope);
  scope.signal.throwIfAborted();
}
