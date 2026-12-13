import assert from "node:assert/strict";
import { test } from "node:test";
import { compileWorkflowGraph, isWorkflowGraphEdge, readWorkflowGraph, workflowShellSource, workflowShellSourceFor } from "../src/workflowGraph.ts";
import { analyzeWorkflowGraphSnapshot } from "../src/workflowGraphAnalysis.ts";
import type { WorkflowGraph } from "../src/workflowGraph.ts";
import { createTemplateGraph } from "../src/workflowTemplates.ts";
import { workflowPlanningInputs } from "../src/workflowPlanningProjection.ts";
import { plannedImportedGraph, plannedShellGraph } from "./fixtures/workflow-graphs.ts";

const macroGraph = {
  instances: [
    { id: "plan.custom", typeId: "layout", config: { scope: "exterior", guides: "authored" } },
    { id: "plan.rooms", typeId: "layout", config: { scope: "interior", guides: "authored", basis: "macro" } },
  ],
  edges: [{ from: "plan.custom", to: "plan.rooms", type: "MACRO_GUIDES" }],
} as const;

test("explicit graph compilation binds the actual producer of each interior basis", () => {
  const cases = [
    [macroGraph, "macro", "plan.custom"],
    [plannedShellGraph(), "shell", "review.shell"],
    [plannedImportedGraph(), "imported", "base.shell"],
  ] as const;
  for (const [graph, basis, producerId] of cases) {
    assert.deepEqual(compileWorkflowGraph(graph).interiorBasis["plan.rooms"], { basis, producerId });
    assert.equal(isWorkflowGraphEdge(graph.edges.find(edge => edge.to === "plan.rooms")!, graph), true);
  }
});

test("new graphs and proposals require an interior basis and reject either SHELL_LOCK cross-wire", () => {
  function changeBasis<T extends { instances: readonly { id: string; config: object }[] }>(
    graph: T, id: string, basis: unknown,
  ) {
    return { ...graph, instances: graph.instances.map(node =>
      node.id === id ? { ...node, config: { ...node.config, basis } } : node) };
  }
  const imported = plannedImportedGraph();
  const shell = plannedShellGraph();
  for (const read of [readWorkflowGraph, (graph: unknown) => analyzeWorkflowGraphSnapshot(graph as WorkflowGraph)]) {
    assert.throws(() => read(changeBasis(imported, "plan.rooms", undefined)), /layout\.config\.basis/);
    assert.throws(() => read(changeBasis(macroGraph, "plan.custom", "macro")), /basis.*interior layout/);
    assert.throws(() => read(changeBasis(imported, "plan.rooms", "shell")), /base\.shell → plan\.rooms.*declared shell/);
    assert.throws(() => read(changeBasis(shell, "plan.rooms", "imported")), /review\.shell → plan\.rooms.*declared imported/);
  }
});

test("shell source discovery follows the paired build without requiring a layout", () => {
  for (const [template, source] of [["shell_then_interior", "review.shell"], ["imported_fitout", "base.shell"]] as const) {
    const graph = createTemplateGraph(template);
    assert.equal(workflowShellSource(graph), source);
    assert.equal(workflowShellSourceFor(graph, "build.interior"), source);
    assert.equal(workflowShellSourceFor(graph, "review.interior"), source);
    assert.equal(workflowShellSourceFor(graph, "review.shell"), undefined);
  }
  assert.equal(workflowShellSource(createTemplateGraph("photo_replica", { strict: true })), undefined);
  assert.equal(workflowShellSourceFor(plannedShellGraph(), "plan.rooms"), "review.shell");
  assert.equal(workflowShellSourceFor(macroGraph, "plan.rooms"), undefined);
});

test("a room layout and its build must use the same lock producer even when their bases have the same kind", () => {
  const graph = plannedImportedGraph();
  const instances = [...graph.instances, { id: "alternate", typeId: "base", config: { source: "imported_shell" } } as const];
  const edges = graph.edges.map(edge => edge.type === "SHELL_LOCK" && edge.to === "build.interior" ? { ...edge, from: "alternate" } : edge);
  assert.throws(() => readWorkflowGraph({ instances, edges }), /build\.interior\.SHELL_LOCK.*alternate.*conflicts.*base\.shell/);
});

test("exterior construction can consume an early room plan and later interior construction still needs the accepted shell", () => {
  const exterior = createTemplateGraph("shell_then_interior");
  const { instances: plans, edges: basis } = macroGraph;
  const graph = {
    instances: [...exterior.instances, ...plans],
    edges: [...exterior.edges, ...basis,
      { from: "plan.custom", to: "build.shell", type: "MACRO_GUIDES" },
      { from: "plan.rooms", to: "build.shell", type: "INTERIOR_GUIDES" },
      { from: "plan.rooms", to: "build.interior", type: "INTERIOR_GUIDES" },
    ],
  } satisfies WorkflowGraph;
  const compiled = compileWorkflowGraph(graph);
  assert.deepEqual(compiled.order, ["plan.custom", "plan.rooms", "build.shell", "review.shell", "build.interior", "review.interior"]);
  assert.deepEqual(compiled.inputs["build.shell"], { MACRO_GUIDES: "plan.custom", INTERIOR_GUIDES: "plan.rooms" });
  assert.deepEqual(compiled.inputs["build.interior"], { SHELL_LOCK: "review.shell", INTERIOR_GUIDES: "plan.rooms" });
  assert.equal(workflowPlanningInputs(graph.edges, "review.interior").macro, "plan.custom");
  assert.throws(() => compileWorkflowGraph({ ...graph, edges: graph.edges.filter(edge => edge.type !== "SHELL_LOCK") }), /build\.interior\.SHELL_LOCK.*required/);
});
