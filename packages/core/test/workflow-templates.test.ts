import assert from "node:assert/strict";
import test from "node:test";
import { compileWorkflowGraph, createTemplateGraph, currentWorkflowTemplate, defaultWorkflowTemplateFor, firstClassWorkflowTemplates,
  readWorkflowGraph, workflowPolicyPreset, workflowArtifactForNode, workflowCurrentInstance, moduleApproval, workflowModuleGate,
  workflowInstanceFor, workflowReferenceFor, type WorkflowGraph, type WorkflowGraphEdge, type WorkflowNodeState, type WorkflowRun } from "../src/index.ts";
import { analyzeWorkflowRunGraph } from "../src/workflowRunProjection.ts";
import { plannedWholeGraph, plannedShellGraph, plannedImportedGraph, strictPhotoGraph } from "./fixtures/workflow-graphs.ts";

const whole = { id: "build.whole", typeId: "build", config: { phase: "whole", materials: "catalog" } } as const;
const shell = { id: "build.shell", typeId: "build", config: { phase: "exterior", materials: "catalog" } } as const;
const interior = { id: "build.interior", typeId: "build", config: { phase: "interior", materials: "catalog" } } as const;
const finish = { id: "review.finish", typeId: "review", config: { lock: "none", shellDiff: "off", inspection: {} } } as const;
const lock = { id: "review.shell", typeId: "review", config: { lock: "shell", shellDiff: "off", inspection: {} } } as const;
const inside = { id: "review.interior", typeId: "review", config: { lock: "none", shellDiff: "review", inspection: {} } } as const;
const base = { id: "base.shell", typeId: "base", config: { source: "imported_shell" } } as const;
const photo = { id: "ref.photo", typeId: "reference", config: { mode: "style" } } as const;
const pair = (build: string, review: string): WorkflowGraphEdge[] => [
  { from: build, to: review, type: "CANDIDATE_SCENE" }, { from: review, to: build, type: "INSPECTION_REPORT" },
];
const graphs = {
  whole_build: { instances: [whole, finish], edges: pair(whole.id, finish.id) },
  shell_then_interior: { instances: [shell, lock, interior, inside], edges: [
    ...pair(shell.id, lock.id), { from: lock.id, to: interior.id, type: "SHELL_LOCK" }, ...pair(interior.id, inside.id),
  ] },
  imported_fitout: { instances: [base, interior, inside], edges: [
    { from: base.id, to: interior.id, type: "SHELL_LOCK" }, ...pair(interior.id, inside.id),
  ] },
  photo_replica: { instances: [photo, shell, lock], edges: [
    { from: photo.id, to: shell.id, type: "STYLE_REFERENCE" }, ...pair(shell.id, lock.id),
  ] },
} satisfies Record<typeof firstClassWorkflowTemplates[number], WorkflowGraph>;

function rename(graph: WorkflowGraph) {
  const ids = new Map(graph.instances.map(({ id }, index) => [id, `instance_${index}.new`]));
  return {
    graph: { instances: graph.instances.map(instance => ({ ...instance, id: ids.get(instance.id)! })).reverse(),
      edges: graph.edges.map(edge => ({ ...edge, from: ids.get(edge.from)!, to: ids.get(edge.to)! })) },
    ids,
  };
}

test("free template expansion has exactly the four approved graphs, including feedback and lock settings", () => {
  assert.deepEqual(firstClassWorkflowTemplates, Object.keys(graphs));
  assert.deepEqual(firstClassWorkflowTemplates.map(template => createTemplateGraph(template).instances.length), [2, 4, 3, 3]);
  assert.equal(defaultWorkflowTemplateFor(false, false), "whole_build");
  assert.equal(defaultWorkflowTemplateFor(true, false), "imported_fitout");
  assert.equal(defaultWorkflowTemplateFor(false, true), "photo_replica");
  assert.equal(defaultWorkflowTemplateFor(true, true), "photo_replica");
  assert.deepEqual(createTemplateGraph(), createTemplateGraph("whole_build"));
  assert.deepEqual(createTemplateGraph(undefined, { nonempty: true }), createTemplateGraph("imported_fitout"));
  for (const template of firstClassWorkflowTemplates) {
    const expected = graphs[template];
    const graph = createTemplateGraph(template);
    const compiled = compileWorkflowGraph(graph);
    assert.deepEqual(graph, readWorkflowGraph(expected));
    assert.deepEqual(compileWorkflowGraph(JSON.parse(JSON.stringify(graph))), compiled);
    assert.deepEqual(compiled.order, expected.instances.map(({ id }) => id));
    assert.equal(currentWorkflowTemplate(graph), template);
    assert.equal(workflowPolicyPreset(graph, "standard"), "standard");
    for (const { from, to, type } of graph.edges) {
      if (type === "CANDIDATE_SCENE") assert.deepEqual(compiled.reviewFeedback[to], { build: from });
    }
    const renamed = rename(graph);
    assert.deepEqual(compileWorkflowGraph(renamed.graph).order, compiled.order.map(id => renamed.ids.get(id)));
    assert.equal(currentWorkflowTemplate(renamed.graph), "custom");
  }
  for (const unknown of ["legacy", "lean", "constructor", null]) {
    assert.throws(() => createTemplateGraph(unknown as never), /Unknown workflow template/);
  }
});

test("strict project resolution preserves the full photo graph and strict policy survives missing edges", () => {
  const strict = createTemplateGraph("photo_replica", { strict: true });
  assert.deepEqual(strict, strictPhotoGraph());
  assert.deepEqual(createTemplateGraph(undefined, { strict: true, nonempty: true }), strict);
  assert.equal(currentWorkflowTemplate(strict), "photo_replica");
  for (const template of ["whole_build", "shell_then_interior", "imported_fitout"] as const) {
    assert.throws(() => createTemplateGraph(template, { strict: true }), /Switch the project to free mode/);
  }
  const { inputs } = compileWorkflowGraph(strict);
  for (const id of ["plan.brief", "plan.macro", "review.g2"]) assert.equal(inputs[id]?.REFERENCE_PACK, "ref.photo");
  assert.equal(inputs["build.shell"]?.ROLE_PALETTE, "palette.roles");
  for (const [nodeId, approval] of [["ref.photo", "G0"], ["plan.macro", "G1"], ["review.g2", "G2"]]) {
    const gate = workflowModuleGate(workflowInstanceFor(strict, nodeId));
    assert.equal(moduleApproval(gate, { strict: true, breakpoint: false }), approval);
  }
  assert.equal(workflowPolicyPreset(strict, "standard"), "replication");
  const renamed = rename(strict);
  assert.deepEqual(compileWorkflowGraph(renamed.graph).order, compileWorkflowGraph(strict).order.map(id => renamed.ids.get(id)));
  assert.equal(workflowPolicyPreset(renamed.graph, "standard"), "replication");
  const incomplete = { ...strict, edges: strict.edges.filter(edge => edge.type !== "REFERENCE_PACK") };
  assert.equal(workflowPolicyPreset(incomplete, "standard"), "replication");
  assert.equal(currentWorkflowTemplate(incomplete), "custom");
  const style = createTemplateGraph("photo_replica");
  assert.equal(workflowPolicyPreset({ ...style, instances: [...style.instances,
    { id: "ref.strict", typeId: "reference", config: { mode: "strict" } }] }, "standard"), "replication");
  assert.equal(workflowPolicyPreset(style, "replication"), "replication");
});

function state(id: string, status: WorkflowNodeState["status"]): WorkflowNodeState {
  return { nodeId: id, enabled: true, status, attempt: 0, breakpoint: false, engine: "scoped_v2", maxRetries: 2 };
}

test("saved planned graphs retain their graph and origin, and cursors continue through their explicit planning", () => {
  for (const [originTemplate, graph, order] of [
    ["whole_build", plannedWholeGraph(), ["plan.plot", "build.whole", "review.finish"]],
    ["shell_then_interior", plannedShellGraph(), ["plan.shell", "build.shell", "review.shell", "plan.rooms", "build.interior", "review.interior"]],
    ["imported_fitout", plannedImportedGraph(), ["base.shell", "plan.rooms", "build.interior", "review.interior"]],
  ] as const) {
    const nodes = Object.fromEntries(order.map(id => [id, state(id, "ready")]));
    const saved = JSON.stringify({ graph, originTemplate, nodes });
    const loaded: WorkflowRun = JSON.parse(saved);
    const analysis = analyzeWorkflowRunGraph(loaded);
    assert.ok(Object.isFrozen(analysis.graph.instances));
    assert.ok(Object.isFrozen(analysis.graph.edges));
    assert.deepEqual(analysis.graph, graph);
    assert.equal(JSON.stringify(loaded), saved);
    assert.equal(loaded.originTemplate, originTemplate);
    assert.equal(currentWorkflowTemplate(loaded.graph), "custom");
    assert.deepEqual(analysis.compiled.order, order);
    for (const id of order) {
      assert.equal(workflowCurrentInstance(loaded, analysis), id);
      loaded.nodes[id].status = "succeeded";
    }
    assert.equal(workflowCurrentInstance(loaded, analysis), null);
    assert.deepEqual(loaded.graph, graph);
  }
});

test("saved strict instance and reference state remains bound to its graph and scope", () => {
  const graph = strictPhotoGraph();
  const nodes = Object.fromEntries(graph.instances.map(({ id }) => [id, state(id, id === "ref.photo" ? "succeeded" : "ready")]));
  const pack = { mode: "strict" as const, datum: { front: "+z" as const, origin: { x: 0, y: 0, z: 0 }, blocksPerMeter: 1 },
    references: [], overrides: [], checklist: [] };
  const run: WorkflowRun = { schemaVersion: 2,
    runId: "photo", projectId: "project", runVersion: 1, baseMarker: "original", preset: "replication", originTemplate: "photo_replica",
    graph, nodes, currentInstance: "plan.brief",
    artifacts: { "ref.photo": { nodeId: "ref.photo", scopeId: "root", approved: true, reference: pack } },
  };
  const saved = JSON.stringify(run);
  const loaded: WorkflowRun = JSON.parse(saved);
  assert.deepEqual(readWorkflowGraph(loaded.graph), graph);
  assert.equal(workflowCurrentInstance(loaded), "plan.brief");
  assert.deepEqual(workflowReferenceFor(loaded)?.reference, pack);
  assert.equal(workflowReferenceFor(loaded, "another-scope"), undefined);
  assert.equal(workflowArtifactForNode(loaded, "ref.photo")?.nodeId, "ref.photo");
  assert.equal(JSON.stringify(loaded), saved);
});
