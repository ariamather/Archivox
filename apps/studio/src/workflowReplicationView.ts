import { readId, record, validateReplicationCamera } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { frontFrame, sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import type { MacroSpatialSpec, WorkflowFront } from "../../../packages/core/src/workflow.ts";
import { workflowLayoutLines } from "../../../packages/core/src/workflowPlanning.ts";
import { loftFacePoint, type EvaluatedLoftSlice } from "../../../packages/core/src/workflowGuideProfiles.ts";
import type { WorkflowGuideLine, WorkflowLowModelLayout } from "./workflowLowModel.ts";
import { replicationReferenceCamera, type ReplicationReferencePose as Camera } from "./workflowReferenceCamera.ts";
import { workflowReferenceFacing } from "./workflowReferenceFacing.ts";
import { sameReferenceRaster } from "./workflowReferenceImages.ts";
import type { WorkflowRenderScene } from "./workflowRender.ts";
import { projectPanelBox, referencePanelPlacement, renderWorkflowReview, type WorkflowReviewRequest } from "./workflowReviewRender.ts";
import type { WorkflowImageSize, WorkflowPngImage } from "./workflowSavedViews.ts";
import { composeWorkflowPairCrop, workflowPixelBox, type WorkflowImageBox } from "./workflowViewImages.ts";
import { workflowSubtreeGuideIds, type WorkflowIsolationCandidate, type WorkflowIsolationScene } from "./workflowViewIsolation.ts";

type ReferenceIdentity = {
  refId: string;
  sha256: string;
  width: number;
  height: number;
  crop?: WorkflowImageBox;
};

export type ReplicationToolViewContext = {
  runId: string;
  asset: ReferenceIdentity & { mimeType: "image/png"; base64: string; facing?: "front" | "back" | "left" | "right" };
  /** The G0 pack entry and G1 approved camera are both required for Check-2. */
  lockedReference?: ReferenceIdentity & { facing?: WorkflowFront };
  lockedCamera?: Camera;
  draftCamera?: Camera;
  calibratedCamera?: Camera;
  macro: MacroSpatialSpec;
  scene?: Pick<WorkflowIsolationScene, "ownership" | "blocks">;
  candidate?: WorkflowIsolationCandidate;
  resources: WorkflowRenderScene;
  evidence?: {
    checkId: string;
    refId: string;
    /** Normalized in the full stored source image, before its reference crop. */
    refBox: WorkflowImageBox;
    /** Normalized in the candidate half of the padded pair, including any baseline padding. */
    candBox?: WorkflowImageBox;
    /** G1 can derive a candidate crop from these guides' visible model pixels. */
    guideIds?: readonly string[];
  };
};

export type ReplicationToolViewResult = {
  stage: "G1" | "Check-2";
  kind: "pair" | "crop";
  refId: string;
  guideId?: string;
  checkId?: string;
  image: WorkflowPngImage;
  /** Each half of image has this extent. The right half starts at panel.width. */
  panel: WorkflowImageSize;
  /** Ground row in the returned image, if the cropped excerpt includes it. */
  baseline?: number;
};

type ReplicationViewRequest = Omit<ReplicationToolViewResult, "image" | "panel" | "baseline"> & { camera: Camera };

export function replicationViewMode({ stage, kind }: Record<string, unknown>) {
  if ((stage !== "G1" && stage !== "Check-2") || (kind !== "pair" && kind !== "crop")) {
    throw new TypeError("Invalid replication view stage or kind.");
  }
  return { stage, kind } as const;
}

function readRequest(input: unknown, context: ReplicationToolViewContext): ReplicationViewRequest {
  const args = record(input, "replication view", ["runId", "stage", "kind", "refId", "guideId", "checkId", "camera"]);
  const { stage, kind } = replicationViewMode(args);
  if (readId(args.runId, "runId") !== context.runId) throw new Error("Replication view is for a different run.");
  const refId = readId(args.refId, "refId");
  if (refId !== context.asset.refId) throw new Error("Replication view is for a different reference attachment.");
  const guideId = Object.hasOwn(args, "guideId") ? readId(args.guideId, "guideId") : undefined;
  if (kind === "pair" && Object.hasOwn(args, "checkId")) throw new TypeError("checkId is only supported for a crop.");
  const checkId = kind === "crop" ? readId(args.checkId, "checkId") : undefined;
  if (stage === "Check-2") {
    if (Object.hasOwn(args, "camera")) throw new TypeError("Check-2 requires the locked camera.");
    const { lockedCamera, lockedReference, asset } = context;
    if (!lockedCamera || !lockedReference || !sameReferenceRaster(lockedReference, asset)) {
      throw new Error("Check-2 requires the locked reference and camera.");
    }
  }
  const suppliedCamera = Object.hasOwn(args, "camera") ? args.camera :
    stage === "G1" ? context.draftCamera ?? context.lockedCamera : context.lockedCamera;
  if (suppliedCamera === undefined) throw new Error("A replication camera is required.");
  const camera = validateReplicationCamera(suppliedCamera);
  if (context.calibratedCamera && !sameWorkflowValue(context.calibratedCamera, camera)) throw new Error("View differs from the calibrated G0 pose.");
  if (camera.refId !== refId) throw new Error("Replication camera is locked to a different reference.");
  return { stage, kind, refId, camera, guideId, checkId };
}

function modelLines(macro: MacroSpatialSpec, samples: ReadonlyMap<string, readonly EvaluatedLoftSlice[]>) {
  const roofRidges: NonNullable<WorkflowLowModelLayout["roofRidges"]>[number][] = [];
  const columnAxes: NonNullable<WorkflowLowModelLayout["columnAxes"]>[number][] = [];
  const stepEdges: NonNullable<WorkflowLowModelLayout["stepEdges"]>[number][] = [];
  const loftWires: WorkflowGuideLine[] = [];
  const byId = new Map(macro.guides.map(guide => [guide.guideId, guide]));
  for (const { kind, guideId, from, to } of workflowLayoutLines(macro, samples)) {
    const guide = byId.get(guideId)!;
    switch (kind) {
      case "roof_ridge": {
        const axis = guide.roofProfile!.ridgeAxis!;
        const across = axis === "x" ? "z" : "x";
        roofRidges.push({ guideId, fromGuide: true, from: { ...from, y: from.y + 1, [across]: from[across] + 0.5 },
          to: { ...to, y: to.y + 1, [across]: to[across] + 0.5, [axis]: to[axis] + 1 } });
        break;
      }
      case "column_axis":
        columnAxes.push({ guideId, from: { x: from.x + 0.5, y: from.y, z: from.z + 0.5 },
          to: { x: to.x + 0.5, y: to.y + 1, z: to.z + 0.5 } });
        break;
      case "stair_edge": {
        const { normal: axis, lateral: across, sign } = frontFrame(guide.front ?? macro.front);
        const boundary = from[axis] + (sign + 1) / 2;
        stepEdges.push({ guideId, from: { ...from, y: from.y + 1, [axis]: boundary },
          to: { ...to, y: to.y + 1, [axis]: boundary, [across]: to[across] + 1 } });
        break;
      }
      case "loft_meridian":
        loftWires.push({ guideId, from: loftFacePoint(from), to: loftFacePoint(to) });
        break;
      default:
        kind satisfies never;
    }
  }
  return { roofRidges, columnAxes, stepEdges, loftWires };
}

function lowModelLayout(macro: MacroSpatialSpec): WorkflowLowModelLayout {
  const { roofRidges, columnAxes, stepEdges } = modelLines(macro, new Map());
  const loftGuides = macro.guides.filter(guide => guide.loftProfile);
  const loftMeridians: WorkflowLowModelLayout["loftMeridians"] = samples =>
    modelLines({ ...macro, guides: loftGuides }, samples).loftWires;
  return { ...macro, roofRidges, columnAxes, stepEdges, ...(loftGuides.length && { loftMeridians }) };
}

function sourceBoxInCrop(size: WorkflowImageSize, box: WorkflowImageBox, crop: WorkflowImageBox) {
  workflowPixelBox(size, box);
  const x = Math.max(0, box.x * size.width - crop.x);
  const y = Math.max(0, box.y * size.height - crop.y);
  const right = Math.min(crop.width, (box.x + box.width) * size.width - crop.x);
  const bottom = Math.min(crop.height, (box.y + box.height) * size.height - crop.y);
  if (right <= x || bottom <= y) throw new RangeError("Reference evidence is outside the reference crop.");
  return { x: x / crop.width, y: y / crop.height, width: (right - x) / crop.width, height: (bottom - y) / crop.height };
}

/** Active-run checks and asset verification belong to the caller. This adapter binds rendering to its trusted snapshots. */
export async function renderReplicationToolView(args: unknown, context: ReplicationToolViewContext,
  signal?: AbortSignal): Promise<ReplicationToolViewResult> {
  signal?.throwIfAborted();
  const { stage, kind, refId, camera, guideId, checkId } = readRequest(args, context);
  const { asset, macro, scene, candidate, evidence, resources } = context;
  const reference = { width: asset.width, height: asset.height, mimeType: asset.mimeType, data: asset.base64 };
  const referenceCrop = asset.crop && { ...asset.crop };
  const crop = workflowPixelBox(reference, referenceCrop);
  let evidenceBoxes: { refBox: WorkflowImageBox; candBox?: WorkflowImageBox } | undefined;
  if (kind === "crop") {
    if (!evidence || evidence.checkId !== checkId || evidence.refId !== refId || (stage === "Check-2" && !evidence.candBox)) {
      throw new Error("Replication crop requires paired evidence for this check and reference.");
    }
    if (evidence.candBox) workflowPixelBox({ width: 1, height: 1 }, evidence.candBox);
    evidenceBoxes = { refBox: sourceBoxInCrop(reference, evidence.refBox, crop), candBox: evidence.candBox && { ...evidence.candBox } };
  }
  const facing = workflowReferenceFacing(macro.front, asset.facing);
  if (stage === "Check-2" && asset.facing && context.lockedReference?.facing && facing !== context.lockedReference.facing) {
    throw new Error("Reference attachment facing differs from the locked reference.");
  }
  const selected = guideId === undefined ? undefined : workflowSubtreeGuideIds(macro.guides, guideId);
  let reviewStage: WorkflowReviewRequest["stage"];
  if (stage === "G1") {
    const guides = selected ? macro.guides.filter(guide => selected.has(guide.guideId)) : macro.guides;
    let measuredGuideIds: Set<string> | undefined;
    if (evidenceBoxes && !evidenceBoxes.candBox) {
      const requested = new Set(evidence?.guideIds);
      measuredGuideIds = new Set(guides.filter(guide => requested.has(guide.guideId)).map(guide => guide.guideId));
      if (!measuredGuideIds.size) throw new Error("G1 crop requires a measured guide in the requested layout subtree.");
    }
    reviewStage = { kind: "G1", layout: lowModelLayout({ ...macro, guides }), measuredGuideIds };
  } else {
    if (!scene && !candidate) throw new Error("Check-2 requires a candidate or approved scene.");
    reviewStage = { kind: "G2", scene: { ownership: scene?.ownership ?? [], blocks: scene?.blocks, guides: macro.guides },
      candidate, subtreeGuideId: guideId, resources };
  }
  const review = await renderWorkflowReview({ reference, referenceCrop, camera: replicationReferenceCamera(camera, reference, crop, macro,
    stage === "Check-2" ? context.lockedReference?.facing ?? facing : facing), stage: reviewStage }, signal);
  const candBox = evidenceBoxes?.candBox ?? review.measuredBox;
  const { pair } = review;
  let result: Pick<ReplicationToolViewResult, "image" | "panel" | "baseline"> = pair;
  if (evidenceBoxes) {
    if (!candBox) throw new Error("Replication crop requires a candidate evidence box.");
    const placement = referencePanelPlacement(review.placement, pair.contentTop.reference);
    const refBox = projectPanelBox(evidenceBoxes.refBox, placement, pair.panel);
    result = await composeWorkflowPairCrop(pair, { candBox, refBox }, signal);
  }
  const { image, panel, baseline } = result;
  return { stage, kind, refId, ...(guideId !== undefined && { guideId }), ...(checkId !== undefined && { checkId }), image, panel,
    ...(baseline !== undefined && { baseline }) };
}
