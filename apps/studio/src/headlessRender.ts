import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { clipBoundsFromBox, normalizeFilterSpec } from "../../../packages/core/src/renderProtocol.ts";
import { readResourceLayer, resolveResourceLayers, type BlockPreviewResource, type ResourceLayer } from "../../../packages/mod-resources/src/index.ts";
import { buildAxes, captureRequirements, renderStateToken, wholeBuild } from "@voxel/workflow-kernel/buildInspection";
import { BuildRenderer } from "./buildRenderer.ts";
import { renderPageSource, type RenderSceneHeader } from "@voxel/workflow-kernel/headlessScene";
import { createPageScene } from "./projectSceneProjection.ts";
import { prepareQueryTemplates } from "./templateAppearanceResolver.ts";
import { checkWorkflowPanelSize } from "./workflowViewImages.ts";
import { orthographicFraming } from "@voxel/workflow-kernel/workflowViews";

const directions = {
  "iso-ne": { x: 1, y: 1, z: -1 },
  "iso-se": { x: 1, y: 1, z: 1 },
  "iso-sw": { x: -1, y: 1, z: 1 },
  "iso-nw": { x: -1, y: 1, z: -1 },
  underside: { x: 1, y: -1, z: 1 },
};
type ViewName = keyof typeof directions | "clip_y";
type RenderOptions = { views?: ViewName[]; clipY?: number | number[]; width?: number; height?: number };
const defaultViews: ViewName[] = ["iso-ne", "iso-se", "iso-sw", "iso-nw", "clip_y", "underside"];
let previews = new Map<string, BlockPreviewResource>();

async function get(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`Could not load ${path} (HTTP ${response.status}).`);
  return response;
}

async function loadResources(archives: { url: string; name: string; allowEmpty: boolean }[]) {
  const layers: ResourceLayer[] = [];
  for (const { url, name, allowEmpty } of archives) {
    try {
      layers.push(await readResourceLayer(new Uint8Array(await (await get(url)).arrayBuffer()), { allowEmpty }));
    } catch (error) {
      throw new Error(`Could not read resource archive ${name}: ${error}`);
    }
  }
  previews = new Map(resolveResourceLayers(layers).flatMap(block => block.preview ? [[block.id, block.preview]] : []));
}

async function render({ views = defaultViews, clipY, width = 768, height = 768 }: RenderOptions) {
  checkWorkflowPanelSize({ width, height });
  if (!Array.isArray(views) || !views.length || !views.every(name => name === "clip_y" || Object.hasOwn(directions, name))) {
    throw new Error("Unknown or empty render views.");
  }
  const [header, buffer]: [RenderSceneHeader, ArrayBuffer] = await Promise.all([
    get("/scene.json").then(response => response.json()), get("/scene.bin").then(response => response.arrayBuffer()),
  ]);
  const source = createPageScene(renderPageSource(header, buffer));
  const { query } = source;
  if (!query.blockCount) throw new Error("Cannot frame an empty scene.");
  const bounds = wholeBuild(header.size);
  for (const axis of buildAxes) { bounds.min[axis] = Infinity; bounds.max[axis] = -Infinity; }
  query.forEachBlock(block => {
    for (const axis of buildAxes) {
      bounds.min[axis] = Math.min(bounds.min[axis], block[axis]);
      bounds.max[axis] = Math.max(bounds.max[axis], block[axis]);
    }
  });
  const layers = clipY === undefined ? [] : [clipY].flat();
  if (clipY === undefined) query.forEachLayer(y => layers.push(y));
  if (views.includes("clip_y") && (!layers.length || layers.some(y => !integerInRange(y, 0, header.size.height - 1)))) {
    throw new Error("clipY must contain valid scene layer indices.");
  }
  const templates = await prepareQueryTemplates(source, header.dataVersion);
  const baseFilter = normalizeFilterSpec({ display: { showGrid: false, showGround: false } });
  const renderer = new BuildRenderer(document.createElement("canvas"), document.createElement("canvas"), () => {}, () => {}, { width, height });
  try {
    renderer.setSceneQuery(query, renderStateToken(query, baseFilter, 1), {
      ...templates, previews, size: header.size, sceneBounds: clipBoundsFromBox(bounds), filter: baseFilter,
      templateDataVersion: header.dataVersion, materialReady: true,
    });
    let previousLayer: number | undefined;
    async function draw(view: keyof typeof directions, name: string, layer?: number) {
      if (layer !== previousLayer) {
        const clipBounds = layer === undefined ? null : { ...clipBoundsFromBox(wholeBuild(header.size)), maxY: layer };
        renderer.setClipBounds(clipBounds, renderStateToken(query, { ...baseFilter, clipBounds }, 1));
        previousLayer = layer;
      }
      renderer.showPose(orthographicFraming(bounds, directions[view], width / height));
      await renderer.awaitReady(captureRequirements, AbortSignal.timeout(120_000));
      const response = await fetch(`/capture/${name}.png`, { method: "POST", body: await renderer.snapshot() });
      if (!response.ok) throw new Error(`Could not return ${name}.png (HTTP ${response.status}).`);
    }
    for (const view of new Set(views)) {
      if (view === "clip_y") {
        for (const y of new Set(layers.sort((a, b) => a - b))) await draw("iso-se", `clip_y_${y}`, y);
      } else await draw(view, view);
    }
  } finally {
    renderer.dispose();
  }
}

Object.assign(window, { __voxelLoadResources: loadResources, __voxelRender: render });
