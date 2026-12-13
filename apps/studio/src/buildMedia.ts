import { BufferTarget, CanvasSource, canEncodeVideo, Mp4OutputFormat, Output, QUALITY_HIGH } from "mediabunny";
import { captureRequirements, type TourWaypoint } from "@voxel/workflow-kernel/buildInspection";
import { secondsPerStop, tourPose } from "./buildNavigation";
import type { BuildRenderer } from "./buildRenderer";
import type { TourGeometry, TourMotion } from "./agentNavigation";

export const tourVideoSize = { width: 1920, height: 1080 };
const frameRate = 30;

export async function captureTourMP4(view: BuildRenderer, waypoints: readonly TourWaypoint[], signal: AbortSignal,
  onProgress: (fraction: number) => void, motion?: TourMotion, applyGeometry?: (geometry: TourGeometry) => void) {
  const supported = await canEncodeVideo("avc", { ...tourVideoSize, frameRate, quality: QUALITY_HIGH });
  signal.throwIfAborted();
  if (!supported) throw new Error("此浏览器无法用 H.264 编码 1080p MP4。");

  const canvas = document.createElement("canvas");
  canvas.width = tourVideoSize.width;
  canvas.height = tourVideoSize.height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error("无法初始化视频画布。");

  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const source = new CanvasSource(canvas, { codec: "avc", quality: QUALITY_HIGH, keyFrameInterval: 1 });
  output.addVideoTrack(source, { frameRate });
  const duration = motion?.seconds ?? (waypoints.length - 1) * secondsPerStop;
  const count = Math.max(1, Math.ceil((duration + 0.5) * frameRate));
  try {
    await output.start();
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted();
      const timestamp = index / frameRate;
      if (motion?.geometryAt) applyGeometry?.(motion.geometryAt(timestamp));
      view.showPose(motion ? motion.poseAt(timestamp) : tourPose(waypoints, timestamp));
      await view.awaitReady(captureRequirements, signal);
      const frame = view.renderNow(false);
      if (!frame) throw new Error("无法渲染当前导览画面。");
      context.drawImage(frame, 0, 0);
      await source.add(timestamp, 1 / frameRate);
      if (index % 6 === 0) {
        onProgress((index + 1) / count);
        // Give the controls a chance to paint and receive cancellation.
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
    signal.throwIfAborted();
    await output.finalize();
    signal.throwIfAborted();
    if (!target.buffer) throw new Error("编码器未生成 MP4 文件。");
    return new Blob([target.buffer], { type: "video/mp4" });
  } finally {
    if (output.state !== "finalized") await output.cancel();
  }
}
