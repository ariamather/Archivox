import { replicationCropPixels } from "../../../packages/core/src/workflowReplicationProjection.ts";
import { finiteInRange, integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { fromBase64, toBase64 } from "./nativeBridge.ts";
import { maxWorkflowPngBytes, type WorkflowImageSize, type WorkflowPngImage } from "./workflowSavedViews.ts";

export type WorkflowImagePoint = { x: number; y: number };
export type WorkflowImageBox = WorkflowImagePoint & WorkflowImageSize;
export type WorkflowImageSource = WorkflowImageSize & { mimeType: string; data: string };
export type WorkflowViewPair = {
  image: WorkflowPngImage;
  panel: WorkflowImageSize;
  /** Pixel offsets within each panel. A normalized evidence box uses the full padded panel. */
  contentTop: { reference: number; candidate: number };
  baseline: number;
};

export const maxWorkflowPanelSide = 2048;
const maxOutputSide = 2 * maxWorkflowPanelSide;
const maxOutputPixels = 2 * maxWorkflowPanelSide ** 2;
const maxSourceSide = 8192;
const maxSourcePixels = 16_777_216;
const maxSourceBytes = 8 * 1024 * 1024;
const sourceMimes = new Set(["image/png", "image/jpeg", "image/webp"]);
const unitBox: WorkflowImageBox = { x: 0, y: 0, width: 1, height: 1 };

function checkSize({ width, height }: WorkflowImageSize, side: number, pixels: number) {
  if (!integerInRange(width, 1, side) || !integerInRange(height, 1, side) || width * height > pixels) {
    throw new RangeError("Workflow image dimensions exceed the allowed size.");
  }
}

export function checkWorkflowPanelSize(size: WorkflowImageSize): void {
  checkSize(size, maxWorkflowPanelSide, maxWorkflowPanelSide ** 2);
}

export function checkWorkflowImagePoint({ x, y }: WorkflowImagePoint): void {
  if (![x, y].every(value => finiteInRange(value, 0, 1))) {
    throw new RangeError("Workflow image coordinates must be normalized to the image.");
  }
}

/** Snap the rectangle outward so every source pixel touched by the evidence box is kept. */
export function workflowPixelBox(size: WorkflowImageSize, box: WorkflowImageBox = unitBox): WorkflowImageBox {
  checkSize(size, maxSourceSide, maxSourcePixels);
  const { x, y, width, height } = box;
  checkWorkflowImagePoint(box);
  if (![[x, width], [y, height]].every(([origin, length]) => origin < 1 && length > 0 && origin + length <= 1 && Number.isFinite(length))) {
    throw new RangeError("Workflow evidence boxes must have positive area within one image panel.");
  }
  return replicationCropPixels({ ...size, crop: box });
}

export function workflowImageCanvas(size: WorkflowImageSize) {
  checkSize(size, maxOutputSide, maxOutputPixels);
  const canvas = document.createElement("canvas");
  canvas.width = size.width;
  canvas.height = size.height;
  return canvas;
}

export async function encodeWorkflowPng(blob: Blob, size: WorkflowImageSize, signal?: AbortSignal): Promise<WorkflowPngImage> {
  signal?.throwIfAborted();
  checkSize(size, maxOutputSide, maxOutputPixels);
  if (blob.type !== "image/png" || blob.size === 0 || blob.size > maxWorkflowPngBytes) {
    throw new RangeError("Workflow PNG is invalid or exceeds 3 MiB.");
  }
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal?.throwIfAborted();
  return { mimeType: "image/png", data: toBase64(bytes), width: size.width, height: size.height };
}

function canvasPng(canvas: HTMLCanvasElement, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
    if (blob) resolve(blob);
    else reject(new Error("Could not encode workflow PNG."));
  }, "image/png")).then(blob => encodeWorkflowPng(blob, canvas, signal));
}

async function decodeImage(source: WorkflowImageSource, signal?: AbortSignal) {
  checkSize(source, maxSourceSide, maxSourcePixels);
  signal?.throwIfAborted();
  if (!sourceMimes.has(source.mimeType) || typeof source.data !== "string" || !source.data.length ||
      source.data.length > Math.ceil(maxSourceBytes / 3) * 4) {
    throw new TypeError("Workflow image must contain bounded PNG, JPEG, or WebP data.");
  }
  const bytes = new Uint8Array(fromBase64(source.data));
  if (bytes.length > maxSourceBytes) throw new RangeError("Workflow source image exceeds 8 MiB.");
  const bitmap = await createImageBitmap(new Blob([bytes], { type: source.mimeType }));
  if (bitmap.width !== source.width || bitmap.height !== source.height || signal?.aborted) {
    bitmap.close();
    signal?.throwIfAborted();
    throw new RangeError("Decoded workflow image dimensions differ from the reference dimensions.");
  }
  return bitmap;
}

function imageContext(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create a workflow image canvas.");
  return context;
}

export function workflowReferencePlacement(source: WorkflowImageBox, frame: WorkflowImageSize) {
  const scale = Math.min(frame.width / source.width, frame.height / source.height);
  const width = source.width * scale, height = source.height * scale;
  if (frame.width - width > 1 || frame.height - height > 1) {
    throw new RangeError("Workflow candidate canvas must match the reference crop aspect.");
  }
  return { x: (frame.width - width) / 2, y: (frame.height - height) / 2, width, height };
}

/** Compose from the supplied rasters, with camera scale preserved and both ground anchors on the same pixel row. */
export async function composeWorkflowPair(input: {
  reference: WorkflowImageSource;
  candidate: WorkflowPngImage;
  referenceCrop?: WorkflowImageBox;
  /** Y coordinates normalized within the cropped reference and the unpadded candidate frame. */
  ground?: { reference: number; candidate: number };
}, signal?: AbortSignal): Promise<WorkflowViewPair> {
  signal?.throwIfAborted();
  const { reference, candidate, referenceCrop, ground } = input;
  checkWorkflowPanelSize(candidate);
  const crop = workflowPixelBox(reference, referenceCrop);
  const frame = { width: candidate.width, height: candidate.height };
  const placement = workflowReferencePlacement(crop, frame);
  if (ground) {
    checkWorkflowImagePoint({ x: 0, y: ground.reference });
    checkWorkflowImagePoint({ x: 0, y: ground.candidate });
  }
  const refGround = ground ? Math.round(placement.y + placement.height * ground.reference) : frame.height;
  const candGround = ground ? Math.round(frame.height * ground.candidate) : frame.height;
  const baseline = Math.max(refGround, candGround);
  const contentTop = { reference: baseline - refGround, candidate: baseline - candGround };
  const panel = { width: frame.width, height: frame.height + Math.abs(refGround - candGround) };
  const canvas = workflowImageCanvas({ width: 2 * panel.width, height: panel.height });
  let refBitmap: ImageBitmap | undefined;
  let candBitmap: ImageBitmap | undefined;
  try {
    refBitmap = await decodeImage(reference, signal);
    candBitmap = await decodeImage(candidate, signal);
    const context = imageContext(canvas);
    context.fillStyle = "#eff1f4";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(refBitmap, crop.x, crop.y, crop.width, crop.height,
      placement.x, placement.y + contentTop.reference, placement.width, placement.height);
    context.drawImage(candBitmap, panel.width, contentTop.candidate);
    return { image: await canvasPng(canvas, signal), panel, contentTop, baseline };
  } finally {
    refBitmap?.close();
    candBitmap?.close();
    canvas.width = canvas.height = 0;
  }
}

async function cropRaster(bitmap: ImageBitmap, box: WorkflowImageBox, signal?: AbortSignal) {
  const canvas = workflowImageCanvas(box);
  try {
    imageContext(canvas).drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
    return await canvasPng(canvas, signal);
  } finally {
    canvas.width = canvas.height = 0;
  }
}

export async function cropWorkflowImage(source: WorkflowImageSource, box: WorkflowImageBox, signal?: AbortSignal) {
  const pixels = workflowPixelBox(source, box);
  checkSize(pixels, maxOutputSide, maxOutputPixels);
  const bitmap = await decodeImage(source, signal);
  try {
    return await cropRaster(bitmap, pixels, signal);
  } finally {
    bitmap.close();
  }
}

function workflowPairBoxes({ image, panel }: Pick<WorkflowViewPair, "image" | "panel">,
  { refBox, candBox }: { refBox: WorkflowImageBox; candBox: WorkflowImageBox }) {
  checkSize(image, maxOutputSide, maxOutputPixels);
  if (panel.width * 2 !== image.width || panel.height !== image.height) throw new RangeError("Invalid workflow pair dimensions.");
  return { ref: workflowPixelBox(panel, refBox), cand: workflowPixelBox(panel, candBox) };
}

/** Reference and candidate evidence boxes are independently normalized within their respective panels. */
export async function cropWorkflowPair(pair: Pick<WorkflowViewPair, "image" | "panel">,
  boxes: { refBox: WorkflowImageBox; candBox: WorkflowImageBox }, signal?: AbortSignal) {
  const { image, panel } = pair;
  const { ref, cand } = workflowPairBoxes(pair, boxes);
  const bitmap = await decodeImage(image, signal);
  try {
    const reference = await cropRaster(bitmap, ref, signal);
    const candidate = await cropRaster(bitmap, { ...cand, x: cand.x + panel.width }, signal);
    return { reference, candidate };
  } finally {
    bitmap.close();
  }
}

/** Crop both sides in their shared pixel coordinates, padding to the union so an overlay preserves alignment. */
export async function composeWorkflowPairCrop(pair: WorkflowViewPair,
  boxes: { refBox: WorkflowImageBox; candBox: WorkflowImageBox }, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { image, panel, baseline } = pair;
  const { ref, cand } = workflowPairBoxes(pair, boxes);
  const x = Math.min(ref.x, cand.x), y = Math.min(ref.y, cand.y);
  const width = Math.max(ref.x + ref.width, cand.x + cand.width) - x;
  const height = Math.max(ref.y + ref.height, cand.y + cand.height) - y;
  const canvas = workflowImageCanvas({ width: 2 * width, height });
  let bitmap: ImageBitmap | undefined;
  try {
    bitmap = await decodeImage(image, signal);
    const context = imageContext(canvas);
    context.fillStyle = "#eff1f4";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, ref.x, ref.y, ref.width, ref.height, ref.x - x, ref.y - y, ref.width, ref.height);
    context.drawImage(bitmap, panel.width + cand.x, cand.y, cand.width, cand.height,
      width + cand.x - x, cand.y - y, cand.width, cand.height);
    return { image: await canvasPng(canvas, signal), panel: { width, height },
      ...(baseline >= y && baseline <= y + height && { baseline: baseline - y }) };
  } finally {
    bitmap?.close();
    canvas.width = canvas.height = 0;
  }
}
