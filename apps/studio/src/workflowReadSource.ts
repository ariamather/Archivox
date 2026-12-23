import type { BuildContext } from "./buildContext.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import { verifyWorkflowHost, workflowConflict } from "./workflowExecutionStorage.ts";
import { libraryStorage } from "./libraryStorage.ts";
import { confirmedProjectHistory, projectConflict, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { projectDocumentScope } from "./projectStore/scope.ts";
import { confirmedSummaryHistory } from "./project/confirmedHistory.ts";
import { verifyPublishedRun } from "./workflowReadRows.ts";
import { readReferencePayload } from "./projectStore/assets.ts";
import { readReplicationAuthority } from "./workflowReferenceStorage.ts";
import { workflowHistoryRead, type WorkflowHistoryRead } from "./workflowHistoryRead.ts";

export async function workflowReadSource(host: WorkflowHost, context: BuildContext & ProjectSceneBinding, signal?: AbortSignal) {
  const pin = host.pin;
  const verifyHost = () => verifyWorkflowHost(host, context, signal);
  if (pin) {
    const { snapshot } = pin;
    const readScope = pin.candidates.scope(pin.verify, signal);
    const row = await pin.candidates.row(snapshot, readScope);
    pin.verifyRow(row);
    pin.beforeDelivery(async () => {
      readScope.signal.throwIfAborted();
      pin.verifyRow(row);
    });
    const scope = { ...readScope, verifyCurrent: () => pin.verifyRow(row) };
    const readPinnedHistory = workflowHistoryRead(snapshot.head, scope);
    const readHistory: WorkflowHistoryRead = async read => {
      const result = await readPinnedHistory(read);
      const verify = () => verifyPublishedRun(snapshot.head, row?.run.runVersion, scope, workflowConflict);
      await verify();
      pin.beforeDelivery(verify);
      return result;
    };
    const authority = async (row: ExecutionRow) => {
      const scope = { ...readScope, verifyCurrent: () => pin.verifyRow(row) };
      const verify = () => verifyPublishedRun(snapshot.head, row.run.runVersion, scope, workflowConflict);
      const assets = await readReferencePayload(snapshot.head, scope);
      await verify();
      pin.beforeDelivery(verify);
      return { run: row.run, size: snapshot.size, mode: snapshot.head.summary.workflowMode ?? "free", assets };
    };
    return { project: snapshot.head, row, history: confirmedSummaryHistory(snapshot), geometry: snapshot.pageScene.query,
      readHistory, verifyReview: pin.verify, authority };
  }
  const scope = projectDocumentScope({ signal: signal ?? new AbortController().signal, verifyCurrent: verifyHost });
  verifyHost();
  const saved = await libraryStorage().workflowProjectState(context.projectId, scope);
  const project = saved.project;
  if (!project || project.id !== context.projectId || project.summary.archived || project.generation !== context.revision ||
      project.cursor !== context.timeline.position) throw projectConflict(project, workflowConflict().message);
  verifyHost();
  const history = await confirmedProjectHistory(project, context.projectScene, scope);
  return { project, row: saved.run, history, geometry: history, readHistory: workflowHistoryRead(project, scope),
    verifyReview: () => verifyPublishedRun(project, saved.run?.run.runVersion, scope, workflowConflict),
    authority: (row: ExecutionRow) => readReplicationAuthority(project, row, scope) };
}
