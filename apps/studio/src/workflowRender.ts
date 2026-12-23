import { normalizeFilterSpec, type SceneBlock } from "../../../packages/core/src/index.ts";
import type { WorkflowView } from "../../../packages/core/src/workflow.ts";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models.ts";
import type { Object3D } from "three";
import { applyViewClip, wholeBuild } from "@voxel/workflow-kernel/buildInspection";
import { encodeCanvasPng, withCaptureRenderer } from "./buildRenderer.ts";
import type { Size } from "./scene.ts";
import { arrayPageScene } from "./projectSceneProjection.ts";
import { prepareQueryTemplates } from "./templateAppearances.ts";
import type { WorkflowImageSize } from "./workflowSavedViews.ts";
import { checkWorkflowPanelSize, encodeWorkflowPng, type WorkflowImageBox } from "./workflowViewImages.ts";
import { preflightToolRows, sceneToolBudget } from "./sceneToolRead.ts";

export type WorkflowRenderScene = { size: Size; dataVersion?: number; previews: ReadonlyMap<string, BlockPreviewResource> };
export type WorkflowRenderOptions = { dimensions?: WorkflowImageSize; showGround?: boolean; strictEvidence?: boolean; perspectiveZoom?: number };
const defaultResolution = { width: 768, height: 768 };
let queue: Promise<unknown> = Promise.resolve();

function untilAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

async function prepareScene(view: WorkflowView, blocks: readonly SceneBlock[], scene: WorkflowRenderScene,
  showGround: boolean | undefined, signal?: AbortSignal) {
  const { section, retainedHalfSpace: half } = view;
  const cuts = [section];
  if (half) {
    const plot = wholeBuild(scene.size);
    const edge = half.keep === "min" ? "max" : "min";
    plot[edge][half.axis] = half.coordinate;
    cuts.push(plot);
  }
  const ground = showGround ?? (!cuts.some(Boolean) && view.kind !== "interior");
  const baseFilter = normalizeFilterSpec({ display: { showGrid: false, showGround: ground } });
  const filter = cuts.reduce<ReturnType<typeof normalizeFilterSpec>>((current, cut) => applyViewClip(current, cut), baseFilter);
  preflightToolRows(blocks, sceneToolBudget("workflow view render", { signal }));
  const source = arrayPageScene(blocks);
  const templates = await untilAbort(prepareQueryTemplates(source, scene.dataVersion, signal), signal);
  return { source, templates, filter };
}

function enqueue<T>(work: () => Promise<T>, signal?: AbortSignal) {
  const job = queue.then(() => { signal?.throwIfAborted(); return work(); });
  queue = job.then(() => undefined, () => undefined);
  return untilAbort(job, signal);
}

export async function renderWorkflowView(view: WorkflowView, blocks: readonly SceneBlock[], scene: WorkflowRenderScene, signal?: AbortSignal,
  { dimensions = defaultResolution, showGround, strictEvidence, perspectiveZoom }: WorkflowRenderOptions = {}) {
  const resolution = { ...dimensions };
  checkWorkflowPanelSize(resolution);
  return enqueue(async () => {
    const { source, templates, filter } = await prepareScene(view, blocks, scene, showGround, signal);
    return withCaptureRenderer(resolution, signal, async renderer => {
      if (strictEvidence && renderer.backend !== "webgl") throw new Error("审批截图需要 WebGL 2。");
      renderer.setCaptureScene(source.query, filter, {
        // Approval PNGs depend on per-cell triangle edges and UV interpolation.
        greedy: !strictEvidence,
        ...templates, size: scene.size, previews: scene.previews, materialReady: true, templateDataVersion: scene.dataVersion,
      });
      renderer.showPose({ ...view, perspectiveZoom });
      const blob = await renderer.captureReadback(canvas => encodeCanvasPng(canvas), signal);
      signal?.throwIfAborted();
      return encodeWorkflowPng(blob, resolution, signal);
    });
  }, signal);
}

function visibleMaskBounds({ data, width, height }: ImageData): WorkflowImageBox | undefined {
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0, index = 0; y < height; y++) for (let x = 0; x < width; x++, index += 4) {
    if (!data[index]) continue;
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = y;
  }
  if (right >= left) return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

export async function renderWorkflowModel(view: WorkflowView, { dimensions = defaultResolution, perspectiveZoom }: WorkflowRenderOptions,
  build: () => { object: Object3D; markMeasuredGuides?(): void; dispose(): void }, signal?: AbortSignal) {
  const resolution = { ...dimensions };
  checkWorkflowPanelSize(resolution);
  return enqueue(async () => {
    const model = build();
    try {
      return await withCaptureRenderer(resolution, signal, async renderer => {
        renderer.showPose({ ...view, perspectiveZoom });
        const blob = await renderer.snapshotModel(model.object);
        signal?.throwIfAborted();
        let measuredBounds: WorkflowImageBox | undefined;
        if (model.markMeasuredGuides) {
          model.markMeasuredGuides();
          measuredBounds = visibleMaskBounds(renderer.readModelMask(model.object));
          if (!measuredBounds) throw new RangeError("No measured G1 guides are visible in the camera viewport.");
        }
        return { image: await encodeWorkflowPng(blob, resolution, signal), measuredBounds };
      });
    } finally {
      model.dispose();
    }
  }, signal);
}
