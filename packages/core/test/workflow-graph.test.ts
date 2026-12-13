import assert from "node:assert/strict";
import test from "node:test";
import { compileWorkflowGraph, readWorkflowGraph, workflowInstanceFor, workflowUsesPlot } from "../src/workflowGraph.ts";

test("named instances select plot guidance, a catalog and a terminal review from their own configs", () => {
  const graph = readWorkflowGraph({
    instances: [
      { id: "parcel", typeId: "layout", config: { scope: "exterior", guides: "plot" } },
      { id: "house", typeId: "build", config: { phase: "whole", materials: "catalog" } },
      { id: "finish", typeId: "review", config: { lock: "none", shellDiff: "off", inspection: {} } },
    ],
    edges: [{ from: "parcel", to: "house", type: "MACRO_GUIDES" }, { from: "house", to: "finish", type: "CANDIDATE_SCENE" }],
  });
  assert.ok(workflowUsesPlot(graph));
  assert.deepEqual(workflowInstanceFor(graph, "house").config, { phase: "whole", materials: "catalog" });
  assert.equal(compileWorkflowGraph(graph).inputs.finish?.CANDIDATE_SCENE, "house");
  assert.throws(() => workflowInstanceFor(graph, "N4"), /Unknown workflow instance/);
  assert.equal(workflowUsesPlot({ instances: [], edges: [] }), false);
});

test("graph readers require a module graph and reject stage membership and implicit templates", () => {
  assert.throws(() => readWorkflowGraph(undefined), /object/);
  assert.throws(() => readWorkflowGraph({ edges: [] }), /graph.instances/);
  assert.throws(() => readWorkflowGraph({ edges: [], nodes: [] }), /unknown field/);
  assert.throws(() => readWorkflowGraph({ edges: [], template: "baseline" }), /unknown field/);
  assert.deepEqual(readWorkflowGraph({ instances: [], edges: [] }), { instances: [], edges: [] });
});
