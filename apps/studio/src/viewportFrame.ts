import { filterKey, sameSceneRevision, type FilterSpec, type PresentedToken } from "../../../packages/core/src/index.ts";
import type { RefObject } from "react";
import type { AgentViewportCapture, AgentViewportMemory, ViewportFraming, ViewportMaterials, ViewportSnapshot } from "./BuildViewport.tsx";
import { encodeCanvasPng, type BuildRenderer, type BuildSceneOptions } from "./buildRenderer.ts";
import { awaitCapture, captureSignal, checkCapture } from "./agentCapture.ts";
import type { ReadPin } from "./confirmedReadPin.ts";
import type { PageScene } from "./projectSceneProjection.ts";
import { projectViewportKey } from "./projectSize.ts";
import type { Size } from "./scene.ts";

export function bindViewportFrame(memory: AgentViewportMemory | undefined, current: () => string | undefined,
  frame: (filter: FilterSpec, size: Size) => ViewportFraming) {
  if (!memory) return;
  memory.frame = (session, filter, size) => session === current() ? frame(filter, size) : undefined;
  return () => { delete memory.frame; };
}

type CaptureSource = {
  renderer: RefObject<BuildRenderer | null>;
  reset: RefObject<string | undefined>;
  sceneLifetime: RefObject<AbortController | null>;
  viewportFilter: (base: FilterSpec, size: Size) => FilterSpec;
  previousSubmission: RefObject<{ scene: PageScene; options: BuildSceneOptions; materialVersion: number } | undefined>;
};

function publishedSubmission(pin: ReadPin | undefined, source: CaptureSource, token?: PresentedToken) {
  if (!pin) return true;
  const submission = source.previousSubmission.current;
  if (source.reset.current !== projectViewportKey(pin.snapshot.sessionEpoch, pin.snapshot.size) || submission?.scene.query !== pin.project.history.query ||
      submission.options.previews !== pin.resources.previews || submission.options.templateDataVersion !== pin.scope.templateDataVersion) return false;
  return !token || (sameSceneRevision(pin.snapshot.pageScene.query.token, token) &&
    token.filterKey === filterKey(source.viewportFilter(pin.view.filter, pin.snapshot.size)) && submission.materialVersion === token.materialVersion);
}

export async function encodeViewportFrame(view: BuildRenderer, canvas: HTMLCanvasElement, signal?: AbortSignal) {
  checkCapture(signal);
  const frame = view.captureFrame();
  const blob = await encodeCanvasPng(canvas);
  return { frame, blob, signal };
}

export function bindViewportCapture(capture: AgentViewportCapture | undefined, source: CaptureSource, settle: ViewportMaterials["settle"]) {
  if (!capture) return;
  capture.current = async (signal, pin) => {
    const view = source.renderer.current;
    const key = source.reset.current;
    if (!view?.captureFrame().width || !publishedSubmission(pin, source)) return;
    const bound = captureSignal(signal, source.sceneLifetime.current?.signal);
    await awaitCapture(Promise.resolve(settle?.(bound)), bound);
    if (source.renderer.current !== view || source.reset.current !== key) throw new Error("三维视图已改变，请重新导出。");
    return view.captureReadback<ViewportSnapshot | undefined>((canvas, token) => {
      pin?.verify();
      if (!publishedSubmission(pin, source, token)) return;
      return encodeViewportFrame(view, canvas, bound);
    }, bound);
  };
  return () => { capture.current = null; };
}
