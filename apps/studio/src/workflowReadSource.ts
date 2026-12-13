import type { BuildContext } from "./buildContext.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import { loadWorkflowProject, readWorkflowExecutionState, verifyWorkflowHost, workflowConflict } from "./workflowExecutionStorage.ts";
import { confirmedProjectHistory, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { confirmedSummaryHistory } from "./project/confirmedHistory.ts";
import { verifyPublishedRun } from "./workflowReadRows.ts";
import { readReferencePayload } from "./workflowReferenceStorage.ts";
import { readReplicationAuthority } from "./workflowReplicationServiceStorage.ts";

export async function workflowReadSource(host: WorkflowHost, context: BuildContext & ProjectSceneBinding, signal?: AbortSignal) {
  const pin = host.pin;
  const verifyHost = () => verifyWorkflowHost(host, context, signal);
  if (pin) {
    const { snapshot } = pin;
    const row = await pin.candidates.row(snapshot);
    pin.verifyRow(row);
    pin.beforeDelivery(async () => pin.verifyRow(row));
    const authority = async (row: ExecutionRow) => {
      const verify = () => verifyPublishedRun(snapshot.head, row.run.runVersion, pin.verify, workflowConflict);
      const assets = await readReferencePayload(snapshot.head);
      await verify();
      pin.beforeDelivery(verify);
      return { run: row.run, size: snapshot.size, mode: snapshot.head.summary.workflowMode ?? "free", assets };
    };
    return { project: snapshot.head, row, history: confirmedSummaryHistory(snapshot), geometry: snapshot.pageScene.query, verifyReview: pin.verify, authority };
  }
  const saved = await readWorkflowExecutionState(context.projectId);
  const project = loadWorkflowProject(saved, context.projectId);
  if (project.generation !== context.revision || project.cursor !== context.timeline.position) throw workflowConflict(project);
  verifyHost();
  const history = await confirmedProjectHistory(project, context.projectScene);
  return { project, row: saved.run as ExecutionRow | undefined, history, geometry: history,
    verifyReview: () => verifyPublishedRun(project, saved.run?.run.runVersion, verifyHost, workflowConflict),
    authority: (row: ExecutionRow) => readReplicationAuthority(project, row, verifyHost) };
}
