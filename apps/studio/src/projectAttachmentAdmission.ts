import { sessionUserWrite } from "./projectStore/session.ts";
import {
  projectDocumentScope, refreshProjectDocumentVisibility, type ProjectLiveScope, checkProjectLiveScope,
} from "./projectStore/scope.ts";
import { projectHeadToken } from "./projectStore/records.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { ProjectConflictError } from "./projectWriteSet.ts";

/** Scope a direct read to the current document and the UI action that selected it. */
export async function projectAssetReadScope(projectId: string, route: ProjectLiveScope) {
  const scope = projectDocumentScope(route);
  await refreshProjectDocumentVisibility(scope, projectId);
  checkProjectLiveScope(scope);
  return scope;
}

/** The caller retains its real session mutation lock through settlement and UI adoption. */
export async function projectAssetWriteScope(id: string, generation: number, route: ProjectLiveScope, sourceId?: string) {
  const scope = await projectAssetReadScope(id, route);
  if (sourceId && sourceId !== id) await refreshProjectDocumentVisibility(scope, sourceId);
  const { head, activeWorkflow } = await (await getProjectStorageOperations()).readFacts(id, scope);
  checkProjectLiveScope(scope);
  if (!head || head.generation !== generation) throw new ProjectConflictError(head && projectHeadToken(head));
  return sessionUserWrite(scope, { projectId: id, opId: crypto.randomUUID(), origin: "user",
    expected: projectHeadToken(head), refsDigest: head.refsDigest, activeWorkflow, mutation: { kind: "update" } });
}
