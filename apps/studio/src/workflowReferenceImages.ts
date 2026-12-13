import {
  decodeReferenceBase64, maxReferenceBytes, maxReferenceDimension, maxReferenceSourceBytes, normalizedReferencePng,
  readReferenceMetadata, readReferenceRaster, referenceSha256, type ReferenceAsset, type ReferenceImageMetadata,
} from "../../../packages/project-file/src/referenceAssets.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { toBase64 } from "./nativeBridge.ts";

export type WorkflowReferenceInput = ReferenceImageMetadata & { base64: string };
type ReferenceRasterIdentity = Pick<ReferenceAsset, "refId" | "sha256" | "width" | "height" | "crop">;

export function sameReferenceRaster(left: ReferenceRasterIdentity, right: ReferenceRasterIdentity) {
  return (["refId", "sha256", "width", "height", "crop"] as const)
    .every(key => sameWorkflowValue(left[key], right[key]));
}

export function readWorkflowReferenceInput(input: WorkflowReferenceInput) {
  return {
    metadata: readReferenceMetadata(input),
    bytes: decodeReferenceBase64(input.base64, maxReferenceSourceBytes),
  };
}

async function decodeImage(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

function encodePng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob(blob => {
    if (blob?.type === "image/png") resolve(blob);
    else reject(new Error("The browser could not encode the reference image."));
  }, "image/png"));
}

/** Reads the raster itself, normalizes orientation and downsamples without changing aspect ratio. */
export async function prepareWorkflowReferenceImage(
  bytes: Uint8Array, metadata: ReferenceImageMetadata, nodeId: string, refId: string,
): Promise<ReferenceAsset> {
  const raster = readReferenceRaster(bytes);
  const image = await decodeImage(new Blob([Uint8Array.from(raster.bytes).buffer], { type: raster.mimeType }))
    .catch(error => { throw new Error("The reference raster could not be decoded.", { cause: error }); });
  try {
    const { width, height } = image;
    if (!(width === raster.width && height === raster.height || width === raster.height && height === raster.width)) {
      throw new Error("The decoded reference image dimensions differ from its header.");
    }
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("The browser could not process the reference image.");
    let scale = Math.min(1, maxReferenceDimension / Math.max(width, height));
    let blob: Blob;
    do {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      context.imageSmoothingQuality = "high";
      context.drawImage(image.source, 0, 0, canvas.width, canvas.height);
      blob = await encodePng(canvas);
      scale *= 0.75;
    } while (blob.size > maxReferenceBytes);
    const png = normalizedReferencePng(new Uint8Array(await blob.arrayBuffer()));
    return { nodeId, refId, mimeType: "image/png", width: canvas.width, height: canvas.height,
      byteLength: png.length, sha256: referenceSha256(png), base64: toBase64(png), ...metadata };
  } finally {
    image.close();
  }
}
