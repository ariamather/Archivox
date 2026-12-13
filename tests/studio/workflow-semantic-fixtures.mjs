import { readWorkflowGraph } from "../../packages/core/src/workflowGraph.ts";
import { createTemplateGraph } from "../../packages/core/src/workflowTemplates.ts";
import { plannedShellGraph, strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { starterInterior, starterMacro, starterSemanticPlan } from "../../apps/studio/src/workflowStarter.ts";
import { starterJobs, starterJobSource } from "../../apps/studio/src/workflowStarterProgram.ts";

export { createTemplateGraph };
export { plannedWholeGraph, plannedShellGraph, plannedImportedGraph, strictPhotoGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";

// An authored shell uses the same construction and review modules as the
// built-in template, with guides supplied by the test instead of a full plot.
export function authoredShellGraph({ interior = true, roles = false, style = false, layoutFeedback = false } = {}) {
  const graph = structuredClone(plannedShellGraph());
  const layout = graph.instances.find(node => node.id === "plan.shell");
  layout.config.guides = "authored";
  if (!interior) {
    const ids = new Set(["plan.shell", "build.shell", "review.shell"]);
    graph.instances = graph.instances.filter(node => ids.has(node.id));
    graph.edges = graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to));
  }
  if (roles || style) graph.instances.unshift({ id: "plan.brief", typeId: "brief", config: {} });
  if (roles) {
    graph.instances.push({ id: "palette.roles", typeId: "palette", config: {} });
    graph.edges.push({ from: "plan.brief", to: "palette.roles", type: "SEMANTIC_PLAN" });
    for (const node of graph.instances) {
      if (node.typeId === "build") node.config.materials = "roles";
      if (node.typeId === "layout" || node.typeId === "build") {
        graph.edges.push({ from: "palette.roles", to: node.id, type: "ROLE_PALETTE" });
      }
    }
  }
  if (style) {
    graph.instances.unshift({ id: "ref.style", typeId: "reference", config: { mode: "style" } });
    graph.edges.push({ from: "ref.style", to: "plan.brief", type: "STYLE_REFERENCE" });
  }
  if (layoutFeedback) graph.edges.push({ from: "review.shell", to: "plan.shell", type: "INSPECTION_REPORT" });
  return readWorkflowGraph(graph);
}

export function preplannedShellGraph() {
  const graph = structuredClone(authoredShellGraph({ roles: true }));
  graph.instances.find(node => node.id === "plan.rooms").config.basis = "macro";
  graph.edges = graph.edges.filter(edge => edge.to !== "plan.rooms" || edge.type !== "SHELL_LOCK");
  graph.edges.push({ from: "plan.shell", to: "plan.rooms", type: "MACRO_GUIDES" },
    { from: "plan.rooms", to: "build.shell", type: "INTERIOR_GUIDES" });
  return readWorkflowGraph(graph);
}

export function replicaFitoutGraph({ preplan = false } = {}) {
  const graph = structuredClone(strictPhotoGraph());
  const rooms = structuredClone(plannedShellGraph());
  const ids = new Set(["plan.rooms", "build.interior", "review.interior"]);
  graph.instances.push(...rooms.instances.filter(node => ids.has(node.id)));
  graph.edges.push(...rooms.edges.filter(edge => ids.has(edge.to)).map(edge =>
    edge.from === "review.shell" ? { ...edge, from: "review.g2" } : edge));
  graph.instances.find(node => node.id === "build.interior").config.materials = "roles";
  graph.edges.push({ from: "palette.roles", to: "build.interior", type: "ROLE_PALETTE" });
  if (preplan) {
    graph.instances.find(node => node.id === "plan.rooms").config.basis = "macro";
    graph.edges = graph.edges.filter(edge => edge.to !== "plan.rooms" || edge.type !== "SHELL_LOCK");
    graph.edges.push({ from: "plan.macro", to: "plan.rooms", type: "MACRO_GUIDES" },
      { from: "plan.rooms", to: "build.shell", type: "INTERIOR_GUIDES" });
  }
  return readWorkflowGraph(graph);
}

// Author a build from the public run projection. The browser provider and MCP
// clients exercise the same input contract as an external caller.
export function houseExecutionInput(run, nodeId, size, workshop = false) {
  if (nodeId === "plan.brief") {
    const plan = starterSemanticPlan("standard");
    if (workshop) {
      plan.components.push("Drive shaft");
      plan.roles.push("@shaft");
    }
    return { plan };
  }
  if (nodeId === "palette.roles") return { useExample: true };
  if (nodeId === "plan.shell") {
    const dimensions = size.width === undefined ? { width: size.x, height: size.y, length: size.z } : size;
    return { macro: starterMacro(dimensions) };
  }
  const interior = run.artifacts["plan.rooms"]?.interior;
  const macro = run.artifacts["plan.shell"]?.macro;
  if (nodeId === "plan.rooms") {
    const interior = starterInterior({ macro, shellLock: { ...run.shellLock, partIds: run.shellLock.parts.map(part => part.partId) },
      ownership: run.shellLock.parts }, "standard");
    if (workshop) {
      const room = interior.guides.find(({ guideId }) => guideId === "ground-room").boxes[0];
      const from = { x: room.min.x + 1, y: room.min.y + 1, z: room.min.z + 1 };
      const to = { ...from, x: from.x + 2 };
      interior.guides.push({ guideId: "drive", parentId: "ground-room", name: "Drive shaft", kind: "mechanical", boxes: [{ min: from, max: to }] });
      interior.mechanicalAxes.push({ guideId: "drive", from, to });
    }
    return { interior };
  }
  if (nodeId === "build.shell" || nodeId === "build.interior") {
    const palette = run.artifacts["palette.roles"].palette;
    const scene = { macro, interior, guides: [...macro.guides, ...(interior?.guides ?? [])] };
    const selected = run.nodes[nodeId].stalePartIds;
    const jobs = starterJobs(nodeId === "build.shell" ? "exterior" : "interior", scene, palette)
      .filter(job => !selected || selected.includes(job.partId));
    return { jobs: jobs.map(job => ({ partId: job.partId, guideId: job.guideId, ...starterJobSource(job, scene),
      ...(nodeId === "build.interior" && { replacePart: true }) })) };
  }
}
