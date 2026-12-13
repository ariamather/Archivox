import { approvedArtifact } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { currentWorkflowTemplate } from "../../../packages/core/src/workflowPlanningProjection.ts";
import { defaultWorkflowMaxRetries, type InteriorLayoutSpec, type MacroSpatialSpec, type WorkflowArtifact, type WorkflowNodeId, type WorkflowNodeState,
  type WorkflowPreset, type WorkflowRun, type WorkflowSceneState, type WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { compileWorkflowGraph, workflowInstanceFor, workflowGraphMembers,
  type WorkflowGraph } from "../../../packages/core/src/workflowGraph.ts";
import { createTemplateGraph, defaultWorkflowTemplateFor, isFirstClassWorkflowTemplate,
  type FirstClassWorkflowTemplate } from "../../../packages/core/src/workflowTemplates.ts";
import { workflowModuleRegistry, type NodeInstance, type WorkflowTypeId } from "../../../packages/core/src/workflowModules/index.ts";
import { workflowInstanceLabel as instanceTitle } from "../../../packages/core/src/workflowModules/registry.ts";
import type { Position } from "../../../packages/core/src/parts.ts";
import type { WorkflowOverlayItem } from "./workflowGuideOverlay.ts";
import { workflowUsesFreePlot } from "./workflowBuildScope.ts";
import { compiledRunGraph, workflowCandidateGate } from "./workflowRunGraph.ts";
import { workflowInitialBreakpoint } from "./workflowHumanGate.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";

export { workflowStatusLabels } from "../../../packages/core/src/workflowModules/registry.ts";
export type WorkflowSceneChoice = FirstClassWorkflowTemplate | "blank";
export type WorkflowSeed = { preset: WorkflowPreset; graph: WorkflowGraph; choice?: WorkflowSceneChoice; humanApproval?: boolean };
const templateScenarios = {
  whole_build: ["整栋自由建", "从空地完成内外、可达动线或大型多区建筑，一次施工和验收"],
  shell_then_interior: ["外壳再室内", "明确要求先验收锁壳再装修时选择。需要人工批准时勾选下方选项"],
  imported_fitout: ["导入建筑精装", "在现有建筑外壳内装修，待决外壳改动由工作台用户处理"],
  photo_replica: ["照片复刻", "自由工程用真实照片指导外壳施工。严格工程遵循 G0/G1/G2 与现有策略"],
} as const satisfies Record<FirstClassWorkflowTemplate, readonly [string, string]>;
export const workflowScenarios = Object.entries(templateScenarios) as [FirstClassWorkflowTemplate, typeof templateScenarios[FirstClassWorkflowTemplate]][];
const templateGraphs = new Map(workflowScenarios.map(([choice]) => [choice, createTemplateGraph(choice)]));
export function workflowTemplateChoice(graph: WorkflowGraph) {
  const template = currentWorkflowTemplate(graph);
  return isFirstClassWorkflowTemplate(template) ? template : undefined;
}

export function workflowSceneLabel(choice?: WorkflowSceneChoice) {
  return choice ? scenarioLabels[choice] : "自定义工作流";
}
const scenarioLabels = { ...Object.fromEntries(workflowScenarios.map(([id, [label]]) => [id, label])),
  blank: "空白画布" } as Record<WorkflowSceneChoice, string>;

const strictPhoto = createTemplateGraph("photo_replica", { strict: true });

export function workflowSeedFor(choice: WorkflowSceneChoice, humanApproval = false, strict = false): WorkflowSeed {
  if (choice === "blank") return { choice, humanApproval, preset: "standard", graph: { instances: [], edges: [] } };
  return templateSeed(choice, humanApproval, strict);
}

function templateSeed(choice: FirstClassWorkflowTemplate, humanApproval: boolean, strict: boolean): WorkflowSeed {
  if (strict && choice === "photo_replica") return { choice, humanApproval, preset: "replication", graph: strictPhoto };
  return { choice, humanApproval, preset: "standard", graph: templateGraphs.get(choice)! };
}

export function workflowCreationGraph({ graph, choice }: WorkflowSeed) {
  return isFirstClassWorkflowTemplate(choice) && isNamedSeed(choice, graph) ? { template: choice } : graph;
}

function isNamedSeed(choice: FirstClassWorkflowTemplate, graph: WorkflowGraph) {
  return graph === templateGraphs.get(choice) || choice === "photo_replica" && graph === strictPhoto;
}

export const defaultWorkflowSeed = (nonempty: boolean, strict: boolean) => workflowSeedFor(defaultWorkflowTemplateFor(nonempty, strict), false, strict);

export function loneConstruction(graph: WorkflowGraph) {
  const members = workflowGraphMembers(graph);
  if (members.length !== 1) return;
  const instance = workflowInstanceFor(graph, members[0]);
  if (instance.typeId === "build") return instance;
}

export function constructionTemplate(build: NodeInstance<"build">, nonempty: boolean): FirstClassWorkflowTemplate {
  const { phase } = build.config;
  if (phase === "whole") return "whole_build";
  if (phase === "interior" && nonempty) return "imported_fitout";
  return "shell_then_interior";
}
export const loneConstructionHint = "单独的施工模块缺少验收连接。";
export function compileWorkflowDraft(graph: WorkflowGraph, plotIssue?: string) {
  const loneBuild = loneConstruction(graph);
  if (loneBuild) return { loneBuild, issue: loneConstructionHint };
  if (!graph.instances.length) return { issue: "请先加入工作流模块。" };
  try {
    return { compiled: compileWorkflowGraph(graph), issue: workflowUsesFreePlot(graph) ? plotIssue : undefined };
  } catch (error) {
    return { issue: errorText(error) };
  }
}

export function seedCreationIssue(graph: WorkflowGraph, plotIssue?: string) {
  return compileWorkflowDraft(graph, plotIssue).issue;
}

export type WorkflowStageConfig = Partial<Pick<WorkflowNodeState, "breakpoint" | "maxRetries" | "inspection">>;
export type WorkflowBoardStage = ReturnType<typeof workflowInstanceFor>;

export { instanceTitle };

export const instanceCommands = <K extends WorkflowTypeId>(instance: NodeInstance<K>) =>
  workflowModuleRegistry[instance.typeId].commands(instance.config).commands;

export const stageTitle = (graph: WorkflowGraph, id: string) => instanceTitle(workflowInstanceFor(graph, id));

export function workflowPreviewNode(instance: WorkflowBoardStage, preset: WorkflowPreset, config?: WorkflowStageConfig,
  humanApproval = false): WorkflowNodeState {
  return { nodeId: instance.id, enabled: true, status: "ready", attempt: 0,
    engine: "scoped_v2", maxRetries: defaultWorkflowMaxRetries, ...config,
    breakpoint: humanApproval && (config?.breakpoint ?? workflowInitialBreakpoint(instance, preset, humanApproval)) };
}

export const workflowGuideKey = (id: string) => `guide:${id}`;
export const workflowPermitKey = (id: string) => `permit:${id}`;
export const coordinates = ({ x, y, z }: Position) => `${x}, ${y}, ${z}`;
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
export const needsPlotExpansion = (required: WorkflowSize, current: WorkflowSize) =>
  (["width", "height", "length"] as const).some(axis => required[axis] > current[axis]);
export type WorkflowBoardDraft = { nodeId: string; macro: MacroSpatialSpec } | { nodeId: string; interior: InteriorLayoutSpec };

export const boardLayout = (draft: { macro: MacroSpatialSpec } | { interior: InteriorLayoutSpec }) =>
  "macro" in draft ? draft.macro : draft.interior;
export const layoutPermits = (layout: MacroSpatialSpec | InteriorLayoutSpec) => "permits" in layout ? layout.permits : [];

export function workflowLayoutArtifact(artifact?: WorkflowArtifact): WorkflowBoardDraft | undefined {
  if (artifact && ("macro" in artifact || "interior" in artifact)) return artifact;
}

export function workflowLayoutItems(layout: MacroSpatialSpec | InteriorLayoutSpec) {
  return [
    ...layout.guides.map(item => ({ kind: "guide" as const, item, id: workflowGuideKey(item.guideId), label: item.name })),
    ...layoutPermits(layout).map(item => ({ kind: "permit" as const, item, id: workflowPermitKey(item.apertureId), label: `开洞许可 · ${item.apertureId}` })),
  ];
}

export function pendingWorkflowDraft(run: WorkflowRun | null) {
  if (!run) return;
  const id = run.currentInstance;
  if (id !== null && run.nodes[id]?.status === "awaiting_review") return workflowLayoutArtifact(run.artifacts[id]);
}

export function candidateAwaitingReview(run: WorkflowRun, producer: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  const review = workflowCandidateGate(run, producer, analysis);
  return review === undefined || run.nodes[review]?.status !== "succeeded";
}

export function workflowBoardCandidate(run: WorkflowRun | null, revision: number, analysis?: WorkflowGraphAnalysis) {
  if (!run) return;
  for (const producer of [...compiledRunGraph(run, analysis).order].reverse()) {
    const artifact = approvedArtifact(run, producer);
    const candidate = artifact && "candidate" in artifact ? artifact.candidate : undefined;
    if (candidate?.baseGeneration === revision && candidateAwaitingReview(run, producer, analysis)) return candidate;
  }
}

export function workflowBoardOverlays(scene: WorkflowSceneState, pending: WorkflowBoardDraft | undefined,
  candidateGuides?: ReadonlySet<string>) {
  const items = new Map<string, WorkflowOverlayItem>();
  for (const guide of scene.guides) {
    const id = workflowGuideKey(guide.guideId);
    items.set(id, { id, label: guide.name, boxes: guide.boxes, kind: candidateGuides?.has(guide.guideId) ? "candidate" : "guide" });
  }
  const published = pending && ("macro" in pending ? scene.macro : scene.interior ?? scene.interiorPlan);
  for (const guide of published?.guides ?? []) items.delete(workflowGuideKey(guide.guideId));
  const layout = pending && boardLayout(pending);
  for (const guide of layout?.guides ?? []) {
    const id = workflowGuideKey(guide.guideId);
    items.set(id, { id, label: guide.name, boxes: guide.boxes, kind: "pending" });
  }
  const permits = pending && "interior" in pending ? pending.interior.permits : scene.interior?.permits;
  for (const permit of permits ?? []) {
    const id = workflowPermitKey(permit.apertureId);
    items.set(id, { id, label: permit.apertureId, boxes: permit.boxes, kind: "permit" });
  }
  return [...items.values()];
}
