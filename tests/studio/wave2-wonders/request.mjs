import { validateWorkflowSceneState } from "../../../packages/core/src/index.ts";
import { bindWorkflowPalette } from "../../../packages/workflow-kernel/src/workflowPalette.ts";
import { bounds, box, catalog, isIsland, overlay, point, recipe, size, toWorld } from "./fixtures.mjs";
import { domain, roofDesign } from "./oracles.mjs";

const masonry = "minecraft:stone_bricks";

export async function makeJob(fixture, frame, mode) {
  const id = `${fixture.id}-${frame.id}-${mode}`;
  const world = (x, y, z) => toWorld(frame, point(x, y, z));
  const guide = { guideId: "wonder", name: fixture.title, kind: "mass", boxes: [bounds] };
  const guides = [guide];
  if (fixture.stair) {
    const a = world(...fixture.stair.from), b = world(...fixture.stair.exit);
    const min = point(Math.min(a.x, b.x), 0, Math.min(a.z, b.z));
    const max = point(Math.max(a.x, b.x), 6, Math.max(a.z, b.z));
    guides.push({ guideId: "stair", name: "Himeji inner flight", kind: "stair", layoutFeature: "stair_edge", boxes: [box(min, max)] });
  }
  const baseBlocks = [{ ...overlay, state: "minecraft:smooth_stone" }];
  if (!isIsland(fixture)) {
    const design = roofDesign(fixture);
    for (const { x, z } of domain(fixture.rect)) {
      const stair = fixture.stair;
      if (stair && z === stair.from[2] && x >= stair.from[0] && x <= stair.exit[0]) continue;
      baseBlocks.push({ ...world(x, 0, z), state: masonry });
    }
    for (const [x, z] of fixture.pillars) {
      const { minimumBacking } = design.get(`${x},${z}`);
      for (let y = 1; y < minimumBacking; y++) baseBlocks.push({ ...world(x, y, z), state: masonry });
    }
    const [x, z] = fixture.openings.find(({ kind }) => kind === "upper").xz;
    for (let y = 1; y < 13; y++) baseBlocks.push({ ...world(x, y, z), state: "minecraft:quartz_block" });
    baseBlocks.push({ ...world(x, 13, z), state: "minecraft:chest", entity: Uint8Array.of(10, 0, 0, 0) });
  }
  const scene = validateWorkflowSceneState({
    guides, macro: { front: "+z", guides, storeys: [] },
    ownership: [{
      partId: "base-detail", guideId: guide.guideId, engineVersion: "scoped_v2", seed: 0, inputHash: "base-detail",
      historyMarker: "foundation", spans: [{ start: overlay, length: 1, state: baseBlocks[0].state, priority: 0,
        under: [{ state: "minecraft:air" }] }],
    }],
  }, size);
  const palette = await bindWorkflowPalette({ roles: Object.keys(fixture.materials) }, fixture.materials, catalog);
  const request = {
    projectId: `wave2-${fixture.id}-${frame.id}`, baseMarker: "wonder-baseline", baseGeneration: 1,
    engine: "scoped_v2", phase: "whole", nodeId: "build.whole", seed: 20267, guideId: guide.guideId, partId: "wonder-build",
    scene, code: recipe(fixture, frame, mode), autoConnect: true, palette,
    scope: { size, projectBounds: bounds, writeRange: null, blocks: baseBlocks, blockCatalog: catalog },
  };
  // Seed both retained revisions with physical changes so undo/redo verifies the marker used for compilation.
  const baseEdit = { ...point(1, 0, 1), state: "minecraft:bedrock" };
  return { id, title: `${fixture.title} ${frame.id} ${mode}`, request, baseEdit };
}
