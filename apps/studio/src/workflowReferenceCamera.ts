import { finiteInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { frontFrame } from "../../../packages/core/src/workflowGeometry.ts";
import { replicationProjection } from "../../../packages/core/src/workflowReplicationProjection.ts";
import type { PartBox, Position } from "../../../packages/core/src/parts.ts";
import type { MacroSpatialSpec, WorkflowFront, WorkflowView } from "../../../packages/core/src/workflow.ts";
import type { ReplicationCamera } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { WorkflowImageSize } from "./workflowSavedViews.ts";
import {
  checkWorkflowImagePoint, checkWorkflowPanelSize, maxWorkflowPanelSide, workflowPixelBox, workflowReferencePlacement,
  type WorkflowImageBox, type WorkflowImagePoint,
} from "./workflowViewImages.ts";

export type WorkflowCameraAnchor = {
  /** Normalized coordinates in the full attached photo, before the optional reference crop. */
  reference: Readonly<WorkflowImagePoint>;
  world: Readonly<Position>;
  label?: string;
};

export type WorkflowReferenceCamera = Readonly<{
  projection?: "perspective";
  eye: Readonly<Position>;
  target: Readonly<Position>;
  /** Vertical field of view in degrees. */
  fov: number;
  /** Aspect ratio of the reference crop used when the pose was approved. */
  aspect: number;
  anchors?: readonly Readonly<WorkflowCameraAnchor>[];
  groundAnchor?: Readonly<WorkflowCameraAnchor>;
}>;

export type ReplicationReferencePose = Omit<ReplicationCamera, "anchors"> & { anchors: readonly ReplicationCamera["anchors"][number][] };

/** Take a point on an actual lowest guide face. Sorting by facing edge and span is independent of guide order. */
function guideGround(macro: MacroSpatialSpec, facing: WorkflowFront): Position {
  const groundGuides = macro.guides.filter(guide => ["mass", "foundation", "shell"].includes(guide.kind));
  const boxes = (groundGuides.length ? groundGuides : macro.guides).flatMap(guide => guide.boxes);
  const { normal: axis, lateral: across, sign } = frontFrame(facing);
  const edge = (box: PartBox) => sign === 1 ? box.max[axis] + 1 : box.min[axis];
  const span = (box: PartBox) => box.max[across] - box.min[across];
  const box = boxes.sort((a, b) => a.min.y - b.min.y || (edge(b) - edge(a)) * sign ||
    span(b) - span(a) || a.min[across] - b.min[across])[0];
  if (!box) throw new Error("A ground anchor or a ground-level guide is required.");
  return { x: 0, y: box.min.y, z: 0, [axis]: edge(box), [across]: (box.min[across] + box.max[across] + 1) / 2 };
}

/** Convert panel-relative replication anchors into the renderer's full-source coordinates. */
export function replicationReferenceCamera(camera: ReplicationReferencePose, size: WorkflowImageSize, crop: WorkflowImageBox,
  macro: MacroSpatialSpec, facing: WorkflowFront): WorkflowReferenceCamera {
  const toSource = ({ x, y }: WorkflowImagePoint) => ({
    x: (crop.x + x * crop.width) / size.width,
    y: (crop.y + y * crop.height) / size.height,
  });
  const ground = camera.anchors.find(({ reference }) => reference.y === camera.referenceBaseline) ??
    camera.anchors.find(({ reference }) => Math.round(reference.y * crop.height) === Math.round(camera.referenceBaseline * crop.height));
  return { eye: camera.eye, target: camera.target, fov: camera.fov, aspect: crop.width / crop.height,
    anchors: camera.anchors.map(({ anchorId: label, reference, world }) => ({ label, reference: toSource(reference), world })),
    groundAnchor: { reference: toSource({ x: ground?.reference.x ?? 0.5, y: camera.referenceBaseline }),
      world: ground?.world ?? guideGround(macro, facing) } };
}

const near = 0.025;
const maxCoordinate = 1_000_000;
const maxAnchors = 64;
const xyz = ({ x, y, z }: Position) => [x, y, z] as const;

function checkPosition(position: Position) {
  if (!xyz(position).every(value => finiteInRange(value, -maxCoordinate, maxCoordinate))) {
    throw new RangeError("Workflow camera coordinates must be finite and bounded.");
  }
}

function freezeAnchor(anchor: WorkflowCameraAnchor): Readonly<WorkflowCameraAnchor> {
  checkWorkflowImagePoint(anchor.reference);
  checkPosition(anchor.world);
  return Object.freeze({ reference: Object.freeze({ ...anchor.reference }), world: Object.freeze({ ...anchor.world }),
    ...(anchor.label !== undefined && { label: anchor.label }) });
}

export function freezeWorkflowReferenceCamera(input: WorkflowReferenceCamera): WorkflowReferenceCamera {
  const { eye, target, fov, aspect, anchors, groundAnchor } = input;
  checkPosition(eye);
  checkPosition(target);
  if ((input.projection !== undefined && input.projection !== "perspective") ||
      !finiteInRange(fov, 1, 179) ||
      !Number.isFinite(aspect) || aspect <= 0 ||
      Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z) < near || (anchors?.length ?? 0) > maxAnchors) {
    throw new RangeError("Invalid frozen workflow camera.");
  }
  return Object.freeze({ projection: "perspective", eye: Object.freeze({ ...eye }), target: Object.freeze({ ...target }), fov, aspect,
    ...(anchors !== undefined && { anchors: Object.freeze(anchors.map(freezeAnchor)) }),
    ...(groundAnchor !== undefined && { groundAnchor: freezeAnchor(groundAnchor) }) });
}

function workflowReferenceCameraView(camera: WorkflowReferenceCamera): WorkflowView {
  const { eye, target, fov } = camera;
  const distance = Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z);
  return { viewId: "reference-camera", label: "Reference camera", kind: "exterior", projection: "perspective",
    eye: { ...eye }, target: { ...target }, fov, scale: distance * Math.tan(fov * Math.PI / 360) };
}

export function prepareWorkflowReferenceView(cameraInput: WorkflowReferenceCamera, source: WorkflowImageSize,
  referenceCrop?: WorkflowImageBox, dimensions?: WorkflowImageSize) {
  const camera = freezeWorkflowReferenceCamera(cameraInput);
  const crop = workflowPixelBox(source, referenceCrop);
  const cropAspect = crop.width / crop.height;
  if (Math.abs(camera.aspect - cropAspect) > cropAspect * 1e-8) {
    throw new RangeError("Frozen workflow camera aspect differs from the reference crop.");
  }
  const scale = Math.min(1, maxWorkflowPanelSide / Math.max(crop.width, crop.height));
  const { width, height } = dimensions ?? {
    width: Math.max(1, Math.round(crop.width * scale)), height: Math.max(1, Math.round(crop.height * scale)),
  };
  const frame = { width, height };
  checkWorkflowPanelSize(frame);
  // One-pixel tolerance is only for integer raster dimensions. The image is always drawn with a uniform scale.
  const placement = workflowReferencePlacement(crop, frame);
  // Keep the approved camera film rectangle at the same scale as the reference, even after raster rounding.
  const perspectiveZoom = placement.height / frame.height;
  const project = replicationProjection(camera, frame, perspectiveZoom);
  const cropCoordinate = (value: number, size: number, start: number, length: number) => {
    const pixel = value * size - start;
    const epsilon = 2 * size * Number.EPSILON;
    return Math.abs(pixel) <= epsilon ? 0 : Math.abs(pixel - length) <= epsilon ? 1 : pixel / length;
  };
  const anchor = ({ world, reference, label }: WorkflowCameraAnchor) => {
    const ref = {
      x: cropCoordinate(reference.x, source.width, crop.x, crop.width),
      y: cropCoordinate(reference.y, source.height, crop.y, crop.height),
    };
    return { reference: ref, candidate: project(world), label };
  };
  const anchors = camera.anchors?.map(anchor) ?? [];
  const ground = camera.groundAnchor && anchor(camera.groundAnchor);
  if (ground) {
    checkWorkflowImagePoint(ground.reference);
    if (!ground.candidate) throw new RangeError("Workflow ground anchor is behind the camera.");
    checkWorkflowImagePoint(ground.candidate);
  }
  return { view: workflowReferenceCameraView(camera), frame, crop, placement, perspectiveZoom, anchors, ground };
}
