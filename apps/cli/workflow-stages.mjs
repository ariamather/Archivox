import { isDeepStrictEqual } from "node:util";
import { appendIndexed } from "../../packages/core/src/workflowGeometry.ts";
import { compileWorkflowGraph } from "../../packages/core/src/workflowGraph.ts";
import { createTemplateGraph, firstClassWorkflowTemplates } from "../../packages/core/src/workflowTemplates.ts";

const defaultTemplate = "whole_build";
const defaultBuildIds = {
  whole_build: "build.whole",
  shell_then_interior: "build.shell",
  imported_fitout: "build.interior",
  photo_replica: "build.shell",
};

function templateStages(template) {
  const graph = createTemplateGraph(template);
  const { order, inputs } = compileWorkflowGraph(graph);
  const reviews = order.filter(id => inputs[id]?.CANDIDATE_SCENE);
  return reviews.map(reviewId => {
    const nodeId = inputs[reviewId].CANDIDATE_SCENE;
    const { config: { phase } } = graph.instances.find(instance => instance.id === nodeId);
    const { INTERIOR_GUIDES: layout, SHELL_LOCK: shell } = inputs[nodeId] ?? {};
    const exterior = inputs[shell]?.CANDIDATE_SCENE;
    return { template, nodeId, phase, reviewId, repair: { build: nodeId, ...(layout && { layout }), ...(exterior && { exterior }) } };
  });
}

const semanticStages = new Map(firstClassWorkflowTemplates.map(template => [template, templateStages(template)]));
const sceneInspectionStage = { template: null, nodeId: null, phase: "whole", reviewId: "review.scene", repair: null };
const reviewStages = new Map();
appendIndexed(reviewStages, sceneInspectionStage.reviewId, sceneInspectionStage);
for (const stages of semanticStages.values()) {
  for (const stage of stages) appendIndexed(reviewStages, stage.reviewId, stage);
}

export function readWorkflowStage(nodeId, template = defaultTemplate) {
  const choices = semanticStages.get(template);
  if (!choices) throw new Error("Unknown workflow template " + template);
  const buildId = nodeId === undefined ? defaultBuildIds[template] : nodeId;
  const stage = choices.find(choice => choice.nodeId === buildId);
  if (!stage) throw new Error(`Unknown build stage ${buildId} for template ${template}. Check recipe.template and nodeId.`);
  return stage;
}

export function inspectionStageContext({ template, nodeId, phase, reviewId, repair }) {
  return { version: 1, template, buildId: nodeId, phase, reviewId, repair };
}

export function readInspectionStage(previous = { nodeId: sceneInspectionStage.reviewId }) {
  const matches = reviewStages.get(previous.nodeId) ?? [];
  if (previous.stage !== undefined) {
    const stage = matches.find(stage => isDeepStrictEqual(inspectionStageContext(stage), previous.stage));
    if (!stage) throw new Error("Invalid inspection stage context in report.json");
    return stage;
  }
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new Error("Unknown review stage in report.json: " + previous.nodeId);
  throw new Error(`Ambiguous review stage ${previous.nodeId} in report.json. Generate a new report with an explicit recipe.template.`);
}
