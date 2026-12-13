import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { workflowRootScope, workflowRunScope, type WorkflowGuide, type WorkflowNodeId, type WorkflowRun, type WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import type { WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { assertGuideBox, type BuildContext } from "./buildContext.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import { analyzeWorkflowRunGraph } from "../../../packages/core/src/workflowRunProjection.ts";
import { workflowHasRunningStage, workflowInstanceInRun, workflowIsInterior, workflowMissingInput, workflowRequireAttempt, workflowRunConfig } from "./workflowRunGraph.ts";
import { workflowAffectedNodes } from "./workflowRunInvalidation.ts";
import { pendingInspection } from "./workflowRunReview.ts";
import { requireLayoutRepairSource } from "./workflowServiceRouting.ts";

type RepairRow = Pick<ExecutionRow, "run" | "execution" | "sceneNodes" | "shellMarker">;
type RepairHistory = Pick<SceneHistory, "version" | "workflowState">;
type GuideScope = Pick<BuildContext, "projectBounds" | "writeRange" | "writeMask">;
export type WorkflowRepairAuthority = {
  scene: WorkflowSceneState;
  marker: string;
  cursor: number;
  generation: number;
  scope?: GuideScope;
};

export function workflowRepairAuthority(history: RepairHistory, marker: string, generation: number, scope?: GuideScope): WorkflowRepairAuthority {
  return { scene: history.workflowState(), marker, cursor: history.version, generation, scope };
}

const committedMessage = "Planning rerun would cross committed construction. Use partIds on the paired build, or explicitly roll back the affected output first.";
const constructionTypes = new Set<WorkflowTypeId>(["build", "review"]);

function protectsExteriorLayout(run: WorkflowRun, target: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  const layout = workflowRunConfig(run, target, "layout", analysis);
  return layout?.scope === "exterior" && layout.guides === "authored";
}

function physicalConstructionCrossed(scene: WorkflowSceneState, knownMarkers: string[], upstreamShell: boolean, exclusiveMacro: boolean) {
  const { shellLock, scopeLock, ownership } = scene;
  const locks = [shellLock, scopeLock].filter(lock => lock !== undefined);
  if (exclusiveMacro) return locks.length + ownership.length > 0;
  // Interior construction cannot author a shell lock. Its host can predate the current run.
  const inheritedMarker = upstreamShell ? shellLock?.baseMarker : undefined;
  const outsideMarkers = new Set([inheritedMarker, ...knownMarkers]);
  if (locks.some(lock => !outsideMarkers.has(lock.baseMarker))) return true;
  const lockedParts = new Set(locks.flatMap(lock => lock.partIds));
  const owners = new Set<string | undefined>([undefined, ...ownership.map(part => part.partId)]);
  // Include hidden owners whose spans are empty and owners referenced only by buried layers.
  return ownership.some(({ partId, historyMarker, spans }) =>
    !outsideMarkers.has(historyMarker) && !lockedParts.has(partId) ||
    spans.some(span => span.under.some(layer => !owners.has(layer.partId))));
}

export function workflowPlanningRestartIssue({ run, sceneNodes, execution, shellMarker }: RepairRow, target: WorkflowNodeId,
  authority?: WorkflowRepairAuthority, analysis?: WorkflowGraphAnalysis) {
  const type = (id: WorkflowNodeId) => workflowInstanceInRun(run, id, analysis).typeId;
  const targetType = type(target);
  if (constructionTypes.has(targetType)) return;
  const affected = workflowAffectedNodes(run, target, analysis);
  if (targetType === "reference" && sceneNodes?.some(id => affected.has(id))) {
    return "Roll back the applied workflow output before changing its reference, or use partIds for targeted replacement on the paired build.";
  }
  const authored = [...affected].filter(id => protectsExteriorLayout(run, id, analysis));
  if (authored.length && (run.shellSource === "imported_shell" || workflowRunScope(run) !== workflowRootScope)) {
    return "Layout repair requires an authored exterior in the root scope. Use partIds on the paired build, or explicitly roll back the affected output first.";
  }
  const construction = [...affected].filter(id => constructionTypes.has(type(id)));
  if (construction.length + authored.length === 0) return;
  const retained = [
    ...(execution?.history ?? []).filter(entry => !("reverted" in entry && entry.reverted) &&
      entry.position <= (authority?.cursor ?? Infinity)),
    ...Object.entries(execution?.accepted ?? {}).flatMap(([nodeId, entry]) => entry ? [{ nodeId, marker: entry.marker }] : []),
  ];
  const applied = new Set([...sceneNodes ?? [], ...retained.map(entry => entry.nodeId)]);
  if (construction.some(id => {
    const review = workflowRunConfig(run, id, "review", analysis);
    return applied.has(id) || review && (run.nodes[id]?.status === "succeeded" || shellMarker && review.lock === "shell");
  })) return committedMessage;
  if (!authority) return "Planning rerun requires the current scene and history.";
  const { scene } = authority;
  const outsideMarkers = retained.filter(entry => run.nodes[entry.nodeId] && constructionTypes.has(type(entry.nodeId))).map(entry => entry.marker);
  if (physicalConstructionCrossed(scene, outsideMarkers, construction.every(id => workflowIsInterior(run, id, analysis)), authored.length > 0)) {
    return committedMessage;
  }
  const mismatched = authored.find(id => run.nodes[id]?.status === "succeeded" &&
    !sameWorkflowValue(workflowArtifactWith(run, id, "macro")?.macro, scene.macro));
  if (mismatched) return `The current scene layout differs from ${mismatched}. Restore its approved layout before rerunning it.`;
}

export function assertWorkflowPlanningRestart(row: RepairRow, target: WorkflowNodeId, authority?: WorkflowRepairAuthority,
  analysis?: WorkflowGraphAnalysis) {
  const issue = workflowPlanningRestartIssue(row, target, authority, analysis);
  if (issue) throw new Error(issue);
}

function guideInScope(guide: WorkflowGuide, scope: GuideScope | undefined) {
  if (!scope) return true;
  try {
    guide.boxes.forEach(box => assertGuideBox(scope, box));
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

export function requireWorkflowLayoutRepair(row: RepairRow, review: WorkflowNodeId, generation: number,
  authority?: WorkflowRepairAuthority, analysis = analyzeWorkflowRunGraph(row.run)) {
  const { run, execution } = row;
  const target = requireLayoutRepairSource(run, review, analysis);
  const layout = workflowArtifactWith(run, target, "macro")?.macro;
  if (!protectsExteriorLayout(run, target, analysis) || !layout || !run.nodes[target]?.enabled || run.nodes[target].status !== "succeeded") {
    throw new Error(`Layout repair requires the approved authored layout at ${target}.`);
  }
  assertWorkflowPlanningRestart(row, target, authority, analysis);
  if (execution?.attempt || workflowHasRunningStage(run)) throw new Error("Settle the current workflow attempt first.");
  if (authority && (run.baseMarker !== authority.marker || (execution?.generation ?? generation) !== authority.generation)) {
    throw new Error("The workflow layout or history has changed. Read the current run before repairing its guides.");
  }
  pendingInspection(run, review, generation, analysis);
  if (workflowMissingInput(run, target, analysis)) throw new Error(`${target} requires its current workflow inputs before layout repair.`);
  for (const id of workflowAffectedNodes(run, target, analysis)) {
    const node = run.nodes[id];
    if (node?.enabled) workflowRequireAttempt(run, node, analysis);
  }
  const guides = layout.guides.filter(guide => guideInScope(guide, authority?.scope));
  if (!guides.length) throw new Error(`${target} has no current guideIds in the active write scope.`);
  return { target, guides };
}

export function workflowLayoutRepairOptions(row: RepairRow, review: WorkflowNodeId, authority: WorkflowRepairAuthority, analysis?: WorkflowGraphAnalysis):
  { target: WorkflowNodeId; guides: WorkflowGuide[]; issue?: never } | { target?: never; guides?: never; issue: string } {
  try {
    return requireWorkflowLayoutRepair(row, review, authority.generation, authority, analysis);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { issue: error.message };
  }
}

export function workflowPlanningRestartAllowed(row: RepairRow, target: WorkflowNodeId, authority: WorkflowRepairAuthority,
  analysis?: WorkflowGraphAnalysis) {
  return workflowPlanningRestartIssue(row, target, authority, analysis) === undefined;
}
