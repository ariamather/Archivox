import { workflowArtifactWith } from "../../../../packages/core/src/workflowRunArtifacts.ts";
import { createWorkflowPlot, validateInteriorLayoutSpec } from "../../../../packages/core/src/workflowPlanning.ts";
import { buildProjectBounds } from "../../../../packages/agent-tools/src/build-edit.ts";
import { validateWorkflowDelivery, workflowRunScope, type WorkflowLayoutDraft,
  type WorkflowLayoutNode, type WorkflowRun, type WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import { sameWorkflowValue, workflowScopeMatchesShell } from "../../../../packages/core/src/workflowScene.ts";
import { withBuildContext, type BuildContext } from "../buildContext.ts";
import { fields, planGuideState, record, verifyGuideScope } from "../workflowArtifacts.ts";
import { importedInterior, importedPlanningScene, interiorExecutionScene } from "../workflowExecutionInterior.ts";
import { approvedInteriorMacro, importedLayoutMarker, planReplicationLayout, workflowMacroDigest } from "../workflowRunState.ts";
import { workflowRunConfig, workflowStyleContext } from "../workflowRunGraph.ts";
import { starterInterior, starterMacro } from "../workflowStarter.ts";
import { verifyInteriorRerunScope } from "./interior.ts";
import { activePalette } from "./palette.ts";
import type { WorkflowRunner, WorkflowRunnerContext } from "./types.ts";

function macroDraft(input: Record<string, unknown>, run: WorkflowRun, node: WorkflowLayoutNode, context: BuildContext, plot: boolean) {
  const previous = workflowArtifactWith(run, node, "macro");
  const { delivery: declared = previous?.delivery } = input;
  const retainPlan = plot || run.nodes[node].staleGuideIds || declared !== undefined;
  const { macro = retainPlan ? previous?.macro : undefined } = input;
  const draft = plot
    ? { macro: createWorkflowPlot(context.size, macro), requiredBounds: context.size }
    : planReplicationLayout(macro === undefined ? starterMacro(context.size, context.unitScope?.inputs?.layout) : macro, context.size);
  return declared === undefined ? draft : { ...draft, delivery: validateWorkflowDelivery(declared, draft.requiredBounds) };
}

function bindLayoutMarker<T extends object>(layout: T, marker?: string) {
  return marker ? { baseMarker: marker, ...layout } : layout;
}

function checkWorkflowLayout(draft: WorkflowLayoutDraft, context: BuildContext, scene: WorkflowSceneState) {
  const { macro, requiredBounds: size } = planReplicationLayout(draft.macro, context.size);
  if (!sameWorkflowValue(size, draft.requiredBounds)) throw new Error("The draft's requiredBounds no longer match this project.");
  const bounds = withBuildContext(context, { size, projectBounds: buildProjectBounds(size), expandable: false });
  const { state } = planGuideState(draft.nodeId, macro, bounds, scene);
  return { size, state, artifact: { ...draft, macro } };
}

/** A human can apply the checked layout and explicitly authorize any required plot expansion. */
export function prepareWorkflowLayoutApproval(draft: WorkflowLayoutDraft, context: BuildContext, scene: WorkflowSceneState,
  confirmExpansion = false) {
  const approved = checkWorkflowLayout(draft, context, scene);
  if (!confirmExpansion && !sameWorkflowValue(approved.size, context.size)) {
    throw new Error("Confirm the required expansion to approve the layout.");
  }
  return approved;
}

export const prepareReplicationLayoutApproval = prepareWorkflowLayoutApproval;
async function interiorBasis(run: WorkflowRun, node: WorkflowLayoutNode) {
  const macro = approvedInteriorMacro(run, node);
  if (macro) return { macroMarker: await workflowMacroDigest(macro), macro };
  return { importedMarker: await importedLayoutMarker(run, node) };
}

async function prepareInterior({ context, history, input, node, run }: WorkflowRunnerContext<WorkflowLayoutNode>) {
  fields(input, ["interior"]);
  if (!Object.keys(input).length) return;
  const layout = record(input.interior, "input.interior");
  const scene = importedPlanningScene(history, run);
  const { importedMarker, macroMarker } = await interiorBasis(run, node);
  const defaultMarker = importedMarker ?? macroMarker;
  if (scene.macro && (defaultMarker || scene.shellLock)) {
    return validateInteriorLayoutSpec(bindLayoutMarker(layout, defaultMarker),
      { macro: scene.macro, shellLock: defaultMarker ? undefined : scene.shellLock, macroMarker: defaultMarker,
        ownership: scene.ownership, size: context.size });
  }
  return layout;
}

function draftExterior({ context, history, input, node, run }: WorkflowRunnerContext<WorkflowLayoutNode>, plot: boolean,
  prepared: ReturnType<typeof macroDraft> | undefined) {
  const scene = history.workflowState();
  const styleContext = input.macro === undefined ? workflowStyleContext(run, node) : undefined;
  const draft = prepared ?? macroDraft(input, run, node, context, plot);
  if (plot || run.preset === "replication" || run.nodes[node].staleGuideIds || "delivery" in draft ||
      !sameWorkflowValue(draft.requiredBounds, context.size)) {
    const { artifact } = checkWorkflowLayout({ nodeId: node, ...draft,
      ...(run.preset === "replication" && { scopeId: workflowRunScope(run) }) }, context, scene);
    return { artifact: { ...artifact, ...(styleContext && { styleContext }) } };
  }
  const planned = planGuideState(node, draft.macro, context, scene);
  return "macro" in planned.artifact && styleContext
    ? { ...planned, artifact: { ...planned.artifact, styleContext } } : planned;
}

async function draftInterior({ context, history, node, run }: WorkflowRunnerContext<WorkflowLayoutNode>, authored: object | undefined) {
  const scene = importedPlanningScene(history, run);
  const { importedMarker, macroMarker, macro } = await interiorBasis(run, node);
  if (macroMarker && !sameWorkflowValue(macro, scene.macro)) throw new Error("The approved macro layout has changed.");
  if (!macroMarker && run.preset === "replication" && !workflowScopeMatchesShell(scene, workflowRunScope(run))) {
    throw new Error("Strict shell planning requires the approved G2 shell.");
  }
  const previous = workflowArtifactWith(run, node, "interior");
  const retired = !scene.interior ? previous?.interior.guides : undefined;
  const defaultMarker = macroMarker ?? importedMarker;
  // A fresh fitout may reuse room geometry, but new openings require approval against its own baseline.
  const fitoutLock = workflowRunConfig(run, node, "layout")?.basis === "imported" ? scene.shellLock : undefined;
  const baseline = importedMarker ?? fitoutLock?.baseMarker;
  const rooms = fitoutLock && scene.interior ? { ...scene.interior, permits: [] } : undefined;
  const layout = authored ?? rooms ??
    (baseline ? importedInterior(scene, baseline) : starterInterior(scene, run.preset, macroMarker));
  const planned = planGuideState(node, bindLayoutMarker(layout, defaultMarker), context, scene, retired, defaultMarker, "interior");
  if (importedMarker) verifyGuideScope(context, history.workflowState(), planned.state);
  const scope = run.nodes[node].stalePartIds;
  if (scope) verifyInteriorRerunScope(interiorExecutionScene(run, scene), interiorExecutionScene(run, planned.state), scope);
  return planned;
}

export const layoutRunner: WorkflowRunner<"layout", WorkflowLayoutNode> = {
  async prepare(request, config) {
    const { context, input, node, run } = request;
    if (config.scope === "interior") {
      const layout = await prepareInterior(request);
      return async ({ run }) => {
        await activePalette(run, context, node);
        return draftInterior({ ...request, run }, layout);
      };
    }
    fields(input, ["macro", "delivery"]);
    const plot = config.guides === "plot";
    const macro = plot || Object.keys(input).length ? macroDraft(input, run, node, context, plot) : undefined;
    return async ({ run }) => {
      await activePalette(run, context, node);
      return draftExterior({ ...request, run }, plot, macro);
    };
  },
};
