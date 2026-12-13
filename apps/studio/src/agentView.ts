import { finiteInRange, integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { FilterSpec } from "../../../packages/core/src/index";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models";
import { wholeBuild, type CameraPose } from "@voxel/workflow-kernel/buildInspection";
import { encodeCanvasPng, viewAxes, withCaptureRenderer, type ViewFace } from "./buildRenderer";
import { buildWireBox } from "./buildContext";
import { awaitCapture, checkCapture } from "./agentCapture";
import { fitSceneCamera, prepareSceneFraming, type SceneFramingInput } from "./agentSceneFraming";
import type { StructureLighting } from "./agentStructure";
import type { Size } from "./scene";
import type { PageScene } from "./projectSceneProjection.ts";
import { prepareQueryTemplates } from "./templateAppearances";

export type ViewScene = {
  binding?: { revision: number; candidateId?: string; runId?: string };
  projectId: string;
  generation: number;
  scene: PageScene;
  size: Size;
  dataVersion?: number;
  baseMaterials?: string;
  previews: ReadonlyMap<string, BlockPreviewResource>;
  filter: FilterSpec;
};

// A 72 KiB image fits in the relay JSON body even after base64 encoding.
const maxJpegBytes = 72 * 1024;
const captureSize = { width: 640, height: 480 };

function jpeg(canvas: HTMLCanvasElement, quality: number) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob?.type === "image/jpeg") resolve(blob);
    else reject(new Error("当前浏览器无法编码建筑视图。"));
  }, "image/jpeg", quality));
}

type SceneView = SceneFramingInput & {
  maxLayer?: number; width?: number; height?: number;
  fov?: number; lighting?: StructureLighting; haze?: number;
};

type SceneRequest = { expectedRevision: number; previewId?: string; view?: SceneView };

function sceneSettings(request: SceneRequest, scene: ViewScene) {
  if (request.expectedRevision !== scene.generation) throw new Error("工程修订已改变，请重新读取。");
  const spec = request.view;
  const width = spec?.width ?? 1600;
  const height = spec?.height ?? Math.round(width * 0.75);
  if (!integerInRange(width, 640, 2400) || !integerInRange(height, 360, 2400)) {
    throw new Error("图片尺寸范围为宽 640–2400、高 360–2400。");
  }
  const layer = spec?.maxLayer;
  if (layer !== undefined && !integerInRange(layer, 0, scene.size.height - 1)) throw new Error("剖切层超出工程高度。");
  const fov = spec?.fov ?? 36;
  const lighting = spec?.lighting ?? "studio";
  const haze = spec?.haze ?? 0;
  if (!finiteInRange(fov, 25, 90)) throw new Error("相机视野须为 25–90 度。");
  if (!["studio", "sunset", "night"].includes(lighting)) throw new Error("请选择有效的照明。");
  if (!finiteInRange(haze, 0, 1)) throw new Error("雾化强度须在 0–1 之间。");
  const framing = prepareSceneFraming(spec ?? {}, wholeBuild(scene.size), layer, fov);
  return { framing, width, height, lighting, haze };
}

async function sceneOptions(scene: ViewScene, signal?: AbortSignal) {
  const templates = await awaitCapture(prepareQueryTemplates(scene.scene, scene.dataVersion, signal), signal);
  return { ...templates, size: scene.size, previews: scene.previews, materialReady: true, templateDataVersion: scene.dataVersion };
}

export async function captureAgentScene(input: unknown, scene: ViewScene, signal?: AbortSignal) {
  checkCapture(signal);
  const request = input as SceneRequest;
  const settings = sceneSettings(request, scene);
  const options = await sceneOptions(scene, signal);
  return withCaptureRenderer(settings, signal, async renderer => {
    const { framing, width, height, lighting, haze } = settings;
    const { query } = scene.scene;
    renderer.setCaptureScene(query, framing.filter, options);
    const pose = fitSceneCamera(framing, { query, aspect: width / height, signal, visibleBounds: () => renderer.visibleBounds() });
    renderer.setLighting(lighting);
    renderer.showPose(pose);
    renderer.setHaze(haze);
    const blob = await renderer.captureReadback(canvas => {
      checkCapture(signal);
      return encodeCanvasPng(canvas, "PNG 编码失败。");
    }, signal);
    return { blob, metadata: pngMetadata(request, settings, renderer.cameraPose(), scene) };
  });
}

function pngMetadata(request: SceneRequest, { framing, haze, lighting, width, height }: ReturnType<typeof sceneSettings>,
  pose: CameraPose, scene: ViewScene) {
  const { camera, section, focus, fov, maxLayer } = framing;
  const spec = { camera, fov, lighting, pose: { position: pose.eye, target: pose.target },
    maxLayer, section, focus: buildWireBox(focus), width, height };
  return { projectId: scene.projectId, revision: scene.generation, ...scene.binding, baseMaterials: scene.baseMaterials, previewId: request.previewId ?? null,
    ...spec, ...(haze ? { haze } : {}), view: { ...spec, haze }, cameraPose: pose };
}

function copyPixels(source: HTMLCanvasElement, width: number, height: number) {
  const frame = document.createElement("canvas");
  frame.width = width;
  frame.height = height;
  const ctx = frame.getContext("2d", { alpha: false });
  if (!ctx) throw new Error("无法创建建筑视图画布。");
  ctx.drawImage(source, 0, 0, width, height);
  return frame;
}

function releasePixels(canvas?: HTMLCanvasElement) {
  if (canvas) canvas.width = canvas.height = 0;
}

async function captureJpeg(frame: HTMLCanvasElement, signal?: AbortSignal) {
  let reduced: HTMLCanvasElement | undefined;
  try {
    let blob = await awaitCapture(jpeg(frame, 0.82), signal);
    if (blob.size > maxJpegBytes) {
      reduced = copyPixels(frame, frame.width / 2, frame.height / 2);
      blob = await awaitCapture(jpeg(reduced, 0.68), signal);
    }
    if (blob.size > maxJpegBytes) throw new Error("当前建筑视图超过传输上限。");
    const { width, height } = reduced ?? frame;
    return { blob, width, height };
  } finally {
    releasePixels(reduced);
    releasePixels(frame);
  }
}

export async function captureAgentDirection(view: unknown, scene: ViewScene, signal?: AbortSignal) {
  checkCapture(signal);
  if (typeof view !== "string" || (view !== "isometric" && !Object.hasOwn(viewAxes, view))) throw new Error("请选择有效的建筑视角。");
  const options = await sceneOptions(scene, signal);
  return withCaptureRenderer(captureSize, signal, async renderer => {
    renderer.setCaptureScene(scene.scene.query, scene.filter, options);
    renderer.fit(view === "isometric" ? undefined : view as ViewFace);
    const { blob, width, height } = await renderer.captureReadback(canvas => {
      checkCapture(signal);
      return captureJpeg(copyPixels(canvas, captureSize.width, captureSize.height), signal);
    }, signal);
    return { blob, metadata: { projectId: scene.projectId, generation: scene.generation, baseMaterials: scene.baseMaterials, view, width, height } };
  });
}
