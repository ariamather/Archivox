import assert from "node:assert/strict";
import { test } from "node:test";
import { readWorkflowGraph } from "../src/workflowGraph.ts";
import { layoutModule } from "../src/workflowModules/layout.ts";
import { createWorkflowPlot, requiredMacroBounds } from "../src/workflowPlanning.ts";
import { plannedWholeGraph, plannedShellGraph } from "./fixtures/workflow-graphs.ts";

test("explicit plot nodes describe and validate the full project dimensions", () => {
  const size = { width: 44, height: 24, length: 36 };
  const custom = readWorkflowGraph({ instances: [
    { id: "pier.plot", typeId: "layout", config: { scope: "exterior", guides: "plot" } },
  ], edges: [] });
  for (const graph of [plannedWholeGraph(), plannedShellGraph(), custom]) {
    const plot = graph.instances.find(node => node.typeId === "layout" && node.config.guides === "plot");
    assert.ok(plot?.typeId === "layout");
    const context = { instanceId: plot.id, size };
    const contract = layoutModule.contract({ instanceId: plot.id, config: plot.config });
    assert.match(contract.hint ?? "", /single mass guide covers the full current project/);
    assert.match(contract.hint ?? "", /from 0 to size−1 on each axis/);
    assert.match(contract.hint ?? "", /orientation, storeys and delivery.*authored layout/);

    const macro = createWorkflowPlot(size, { front: "-x" });
    assert.deepEqual(macro.guides, [{ guideId: "plot", kind: "mass", name: "Plot", boxes: [
      { min: { x: 0, y: 0, z: 0 }, max: { x: 43, y: 23, z: 35 } },
    ] }]);
    const artifact = { nodeId: plot.id, macro, requiredBounds: requiredMacroBounds(macro, size) };
    assert.deepEqual(artifact.requiredBounds, size);
    assert.deepEqual(layoutModule.validateArtifact(artifact, plot.config, context), artifact);
    assert.throws(() => layoutModule.validateArtifact(artifact, plot.config, { ...context, size: { ...size, width: 45 } }), /full plot/);
  }
});
