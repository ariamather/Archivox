import type { BuildContext } from "./buildContext.ts";
import { ReadPublicationChanged, type ReadPin } from "./confirmedReadPin.ts";
import { readWorkflowReadStamp } from "./libraryStorage.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import type { WorkflowServiceRoute } from "./projectStore/workflowWrites.ts";
import type { ProjectHead } from "./projectStore/records.ts";
import { matchesSavedHead, matchingProjectHistory } from "./projectWriteSet.ts";
import type { WorkflowHost } from "./workflowEndpoint.ts";
import { workflowMarker } from "./workflowExecutionStorage.ts";
import { captureToolScene } from "./sceneToolRead.ts";

function selectedHead(head: ProjectHead | undefined, expected: ProjectHead, context: BuildContext) {
  return !!head && head.id === context.projectId && head.generation === context.revision &&
    head.cursor === context.timeline.position && !head.summary.archived && matchesSavedHead(head, expected);
}

async function assessmentStamp(head: ProjectHead, scope: ProjectLiveScope) {
  const stamp = await readWorkflowReadStamp(head.id, scope);
  scope.signal.throwIfAborted();
  return stamp;
}

function pinnedAssessment(pin: ReadPin, signal: AbortSignal, current: () => Promise<boolean>) {
  const { snapshot } = pin;
  return { size: snapshot.size, marker: snapshot.marker, state: snapshot.workflowState,
    query: snapshot.pageScene.query, current, signal, beforeDelivery() {
      pin.beforeDelivery(async () => {
        if (!await current()) throw new ReadPublicationChanged("工程或工作流已改变，请重新检查。");
      });
    } };
}

export async function assessmentSource(host: WorkflowHost, context: BuildContext, route?: WorkflowServiceRoute, signal?: AbortSignal) {
  const pin = host.pin;
  if (!pin && !route) throw new Error("Scene assessment requires a selected project reader.");
  const scope = pin ? pin.candidates.scope(pin.verify, signal) : readScope(route!.scope, signal);
  const head = pin ? pin.snapshot.head : route!.scene.head;
  const changed = () => new ReadPublicationChanged("工程或工作流已改变，请重新检查。");
  // A save can hold the transaction open or advance the durable head before React presents it.
  // Assess the admitted publication and keep checking that same scene and workflow row through delivery.
  if (pin?.snapshot.saveState === "saving") {
    const row = pin.snapshot.runRead?.row;
    return pinnedAssessment(pin, scope.signal, async () => {
      checkProjectLiveScope(scope);
      pin.verifyRow(row, changed);
      return true;
    });
  }
  const stamp = await assessmentStamp(head, scope);
  if (!selectedHead(stamp?.head, head, context)) return;
  const row = pin && await pin.candidates.row(pin.snapshot, scope);
  if (pin) {
    if (row && row.run.runVersion !== stamp?.runVersion) return;
    if (!row && stamp?.runVersion !== undefined) {
      const observed = await pin.candidates.refresh(head.id, scope);
      if (observed.row || observed.version !== stamp.runVersion || !selectedHead(observed.project, head, context)) return;
    }
    pin.verifyRow(row, changed);
  }
  const current = async () => {
    const live = await assessmentStamp(head, scope);
    pin?.verifyRow(row, changed);
    return selectedHead(live?.head, head, context) && live?.runVersion === stamp?.runVersion;
  };
  if (pin) return pinnedAssessment(pin, scope.signal, current);
  const history = matchingProjectHistory(head, route!.scene);
  return { size: head.summary.size, marker: workflowMarker(history), state: history.workflowState(),
    query: captureToolScene(history, head.id, head.generation), current, signal: scope.signal, beforeDelivery() {} };
}

function readScope(scope: ProjectLiveScope, signal?: AbortSignal): ProjectLiveScope {
  return signal ? { signal: AbortSignal.any([signal, scope.signal]), verifyCurrent: () => checkProjectLiveScope(scope) } : scope;
}
