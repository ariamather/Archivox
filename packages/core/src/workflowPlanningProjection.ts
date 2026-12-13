import { workflowConnectedSource,
  type WorkflowGraphEdge, type WorkflowPortType } from "./workflowGraph.ts";
export { currentWorkflowTemplate } from "./workflowTemplates.ts";

/** The ports used by construction and candidate inspection, including a connected shell or macro basis. */
export function workflowPlanningInputs(edges: readonly WorkflowGraphEdge[], nodeId: string) {
  return workflowPlanningInputsFrom(nodeId, (id, port) => workflowConnectedSource(edges, id, port));
}

export function workflowPlanningInputsFrom(nodeId: string, inputSource: (id: string, port: WorkflowPortType) => string | undefined) {
  const source = (id: string | undefined, port: WorkflowPortType) => id === undefined ? undefined : inputSource(id, port);
  const candidate = source(nodeId, "CANDIDATE_SCENE");
  const consumer = candidate ?? nodeId;
  const interior = source(consumer, "INTERIOR_GUIDES");
  const shell = source(consumer, "SHELL_LOCK") ?? source(interior, "SHELL_LOCK");
  const exterior = source(shell, "CANDIDATE_SCENE");
  const macro = source(consumer, "MACRO_GUIDES") ?? source(interior, "MACRO_GUIDES") ?? source(exterior, "MACRO_GUIDES");
  const palette = source(consumer, "ROLE_PALETTE");
  const brief = source(consumer, "SEMANTIC_PLAN") ?? source(palette, "SEMANTIC_PLAN");
  const reference = (id: string | undefined) => source(id, "REFERENCE_PACK") ?? source(id, "STYLE_REFERENCE");
  // A direct reference input takes precedence. Otherwise trace the relevant planning inputs only.
  const references = [...new Set([reference(brief), reference(macro)].filter(id => id !== undefined))];
  return { candidate, brief, palette, macro, interior, shell, exterior,
    reference: planningReferenceSource(reference(nodeId), reference(candidate), references) };
}

function planningReferenceSource(direct: string | undefined, construction: string | undefined, planning: readonly string[]) {
  return direct ?? construction ?? (planning.length === 1 ? planning[0] : undefined);
}
