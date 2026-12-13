import { readWorkflowGraph, workflowEdgeKey, type WorkflowGraph, type WorkflowGraphEdge } from "./workflowGraph.ts";
import { invalid, sameWorkflowValue } from "./workflowGeometry.ts";
import { workflowModuleRegistry } from "./workflowModules/registry.ts";
import type { NodeConfigMap, NodeInstance, WorkflowTypeId } from "./workflowModules/types.ts";

export const firstClassWorkflowTemplates = ["whole_build", "shell_then_interior", "imported_fitout", "photo_replica"] as const;
export type FirstClassWorkflowTemplate = typeof firstClassWorkflowTemplates[number];
export type WorkflowTemplate = FirstClassWorkflowTemplate;

export function defaultWorkflowTemplateFor(nonempty: boolean, strict: boolean): FirstClassWorkflowTemplate {
  return strict ? "photo_replica" : nonempty ? "imported_fitout" : "whole_build";
}

export function isFirstClassWorkflowTemplate(value: unknown): value is FirstClassWorkflowTemplate {
  return (firstClassWorkflowTemplates as readonly unknown[]).includes(value);
}

function node<K extends WorkflowTypeId>(id: string, typeId: K, config: NodeConfigMap[K]): NodeInstance<K> {
  return { id, typeId, config };
}

function buildWiring(build: string, review: string): WorkflowGraphEdge[] {
  return [
    { from: build, to: review, type: "CANDIDATE_SCENE" },
    { from: review, to: build, type: "INSPECTION_REPORT" },
  ];
}

function wholeBuild(): WorkflowGraph {
  const build = node("build.whole", "build", { phase: "whole", materials: "catalog" });
  const review = node("review.finish", "review", { lock: "none", shellDiff: "off", inspection: {} });
  return { instances: [build, review], edges: buildWiring(build.id, review.id) };
}

function interiorStages(shell: string): WorkflowGraph {
  const build = node("build.interior", "build", { phase: "interior", materials: "catalog" });
  const review = node("review.interior", "review", { lock: "none", shellDiff: "review", inspection: {} });
  return { instances: [build, review], edges: [
    { from: shell, to: build.id, type: "SHELL_LOCK" },
    ...buildWiring(build.id, review.id),
  ] };
}

function exteriorStages() {
  const build = node("build.shell", "build", { phase: "exterior", materials: "catalog" });
  const review = node("review.shell", "review", { lock: "shell", shellDiff: "off", inspection: {} });
  return { instances: [build, review] as const, edges: buildWiring(build.id, review.id) };
}

function shellThenInterior(): WorkflowGraph {
  const exterior = exteriorStages();
  const [, review] = exterior.instances;
  const interior = interiorStages(review.id);
  return { instances: [...exterior.instances, ...interior.instances], edges: [...exterior.edges, ...interior.edges] };
}

function importedFitout(): WorkflowGraph {
  const base = node("base.shell", "base", { source: "imported_shell" });
  const interior = interiorStages(base.id);
  return { instances: [base, ...interior.instances], edges: interior.edges };
}

function photoReplica(): WorkflowGraph {
  const reference = node("ref.photo", "reference", { mode: "style" });
  const exterior = exteriorStages();
  const [build] = exterior.instances;
  return { instances: [reference, ...exterior.instances], edges: [
    { from: reference.id, to: build.id, type: "STYLE_REFERENCE" }, ...exterior.edges,
  ] };
}

function strictPhotoReplica(): WorkflowGraph {
  const reference = node("ref.photo", "reference", { mode: "strict" });
  const brief = node("plan.brief", "brief", {});
  const palette = node("palette.roles", "palette", {});
  const macro = node("plan.macro", "layout", { scope: "exterior", guides: "authored", gate: "human" });
  const build = node("build.shell", "build", { phase: "exterior", materials: "roles" });
  const review = node("review.g2", "review", { lock: "shell", shellDiff: "off", inspection: {} });
  return { instances: [reference, brief, palette, macro, build, review], edges: [
    ...[brief, macro, review].map(target => ({ from: reference.id, to: target.id, type: "REFERENCE_PACK" as const })),
    { from: brief.id, to: palette.id, type: "SEMANTIC_PLAN" },
    { from: palette.id, to: macro.id, type: "ROLE_PALETTE" },
    { from: palette.id, to: build.id, type: "ROLE_PALETTE" },
    { from: macro.id, to: build.id, type: "MACRO_GUIDES" },
    ...buildWiring(build.id, review.id),
    { from: review.id, to: macro.id, type: "INSPECTION_REPORT" },
  ] };
}

const templateFactories = { whole_build: wholeBuild, shell_then_interior: shellThenInterior,
  imported_fitout: importedFitout, photo_replica: photoReplica };

function workflowTemplateFactory(template: FirstClassWorkflowTemplate | undefined, nonempty: boolean, strict: boolean) {
  const selected = template === undefined ? defaultWorkflowTemplateFor(nonempty, strict) : template;
  if (!isFirstClassWorkflowTemplate(selected)) invalid("graph.template", "Unknown workflow template.");
  if (!strict) return templateFactories[selected];
  if (selected === "photo_replica") return strictPhotoReplica;
  return invalid("graph.template", "Switch the project to free mode before opening a free workflow.");
}

/** Expand a new run's named template under the project's existing workflow policy. */
export function createTemplateGraph(template?: FirstClassWorkflowTemplate, { nonempty = false, strict = false } = {}): WorkflowGraph {
  return readWorkflowGraph(workflowTemplateFactory(template, nonempty, strict)());
}

const templateGraphs = [
  ...firstClassWorkflowTemplates.map(template => [template, createTemplateGraph(template)] as const),
  ["photo_replica", createTemplateGraph("photo_replica", { strict: true })] as const,
];

/** Identify a saved graph by instance identity, configuration and wiring, ignoring display labels and ordering. */
export function currentWorkflowTemplate(graph: WorkflowGraph): FirstClassWorkflowTemplate | "custom" {
  for (const [template, model] of templateGraphs) {
    if (graph.instances.length !== model.instances.length || graph.edges.length !== model.edges.length) continue;
    const instances = new Map(graph.instances.map(instance => [instance.id, instance]));
    if (!model.instances.every(({ id, typeId, config }) => {
      const instance = instances.get(id);
      return instance?.typeId === typeId && sameWorkflowValue(workflowModuleRegistry[typeId].readConfig(instance.config), config);
    })) continue;
    const edges = new Set(graph.edges.map(workflowEdgeKey));
    if (model.edges.every(edge => edges.has(workflowEdgeKey(edge)))) return template;
  }
  return "custom";
}
