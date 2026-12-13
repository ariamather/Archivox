import { Vector3 } from "three";
import { readPosition } from "../../../packages/agent-tools/src/index.ts";
import { clipBoundsFromBox, normalizeFilterSpec, type SceneQueryHandle } from "../../../packages/core/src/renderProtocol.ts";
import { containsBox, record } from "../../../packages/core/src/workflowGeometry.ts";
import { finiteInRange, integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { applyViewClip, boxFromClip, buildAxes, type BuildPosition, type BuildVolume, type CameraPose } from "@voxel/workflow-kernel/buildInspection";
import { intersect } from "@voxel/workflow-kernel/workflowGeometry";
import { orthographicFraming } from "@voxel/workflow-kernel/workflowViews";
import { checkCapture } from "./agentCapture";
import { buildWireBox } from "./buildContext";
import { buildBoxCenter, buildBoxCorners, viewAxes, type ViewFace } from "./buildRenderer";
import { isVoxelAir } from "./buildVoxelFaces";

type Axis = keyof BuildPosition;
type AxisSection = { axis: Axis; value: number };
type BoxSection = { from: BuildPosition; to: BuildPosition };
type SceneSection = { requested: BoxSection | AxisSection; bounds: BuildVolume };
type SceneCamera = "perspective" | "isometric" | ViewFace;
export type SceneFramingInput = {
  camera?: unknown;
  focus?: unknown;
  section?: unknown;
  pose?: { position: unknown; target: unknown };
};

const normalCamera = { x: "right", y: "top", z: "front" } as const;

function captureBox(value: unknown, plot: BuildVolume): BuildVolume {
  const box = value as { from?: unknown; to?: unknown } | null;
  const bounds = { min: readPosition(box?.from, "from"), max: readPosition(box?.to, "to") };
  if (buildAxes.some(axis => bounds.min[axis] > bounds.max[axis]) || !containsBox(plot, bounds)) {
    throw new Error("取景或剖切范围超出工程边界。");
  }
  return bounds;
}

function axisSection(input: Record<string, unknown>, plot: BuildVolume): SceneSection {
  const { axis, value } = input;
  if (axis !== "x" && axis !== "y" && axis !== "z") throw new Error("view.section.axis must be x, y, or z.");
  const max = plot.max[axis];
  if (!integerInRange(value, 0, max)) {
    throw new Error(`view.section.value for axis ${axis} must be an integer in the inclusive range 0–${max}.`);
  }
  const coordinate = value + 0;
  return { requested: { axis, value: coordinate }, bounds: { min: plot.min, max: { ...plot.max, [axis]: coordinate } } };
}

function captureSection(value: unknown, plot: BuildVolume): SceneSection | undefined {
  if (value === undefined) return;
  const input = record(value, "view.section", ["axis", "value", "from", "to"]);
  if ("axis" in input || "value" in input) {
    if ("from" in input || "to" in input) throw new Error("Use either view.section {axis, value} or {from, to}.");
    return axisSection(input, plot);
  }
  const bounds = captureBox({ from: record(input.from, "view.section.from", buildAxes),
    to: record(input.to, "view.section.to", buildAxes) }, plot);
  return { requested: buildWireBox(bounds), bounds };
}

function cameraPoint(value: unknown): BuildPosition {
  const point = value as BuildPosition;
  if (!point || buildAxes.some(axis => !finiteInRange(point[axis], -9999, 9999))) throw new Error("相机坐标无效。");
  return { x: point.x, y: point.y, z: point.z };
}

function explicitPose(input: NonNullable<SceneFramingInput["pose"]>, fov: number): CameraPose {
  const eye = cameraPoint(input.position), target = cameraPoint(input.target);
  const distance = Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z);
  if (distance < 0.1) throw new Error("相机位置与目标至少相隔 0.1 格。");
  return { eye, target, projection: "perspective", fov, scale: distance * Math.tan(fov * Math.PI / 360) };
}

function sceneCamera(input: unknown, axis: Axis | undefined, pose: CameraPose | undefined): SceneCamera {
  if (input == null) return axis && !pose ? normalCamera[axis] : "perspective";
  if (input === "perspective" || input === "isometric") return pose ? "perspective" : input;
  if (typeof input === "string" && Object.hasOwn(viewAxes, input)) return input as ViewFace;
  throw new Error("请选择有效的建筑视角。");
}

function focusedRetainedBounds(focus: BuildVolume, retained: BuildVolume): BuildVolume {
  const intersection = intersect(focus, retained);
  if (!intersection) throw new Error("view.focus does not intersect the retained section. Choose a focus inside the cut and maxLayer.");
  return intersection;
}

export function prepareSceneFraming(input: SceneFramingInput, plot: BuildVolume, layer: number | undefined, fov: number) {
  const focus = input.focus === undefined ? undefined : captureBox(input.focus, plot);
  const section = captureSection(input.section, plot);
  const requestedCut = section && "axis" in section.requested ? section.requested : undefined;
  const customPose = input.pose ? explicitPose(input.pose, fov) : undefined;
  const camera = sceneCamera(input.camera, requestedCut?.axis, customPose);
  const filter = applyViewClip(normalizeFilterSpec({ display: { showGrid: false, showGround: !requestedCut } }),
    section?.bounds ?? (layer === undefined ? undefined : plot), layer);
  // An axis section supplies plot bounds, so the filter always has a clip box.
  const cut = requestedCut ? { ...requestedCut, retained: boxFromClip(filter.clipBounds)! } : undefined;
  const frameFocus = focus && cut && !customPose ? focusedRetainedBounds(focus, cut.retained) : focus;
  return { plot, maxLayer: layer ?? plot.max.y, section: section?.requested ?? null, focus, frameFocus, cut, customPose, camera, filter, fov };
}

function occupiedRetainedBounds(query: Pick<SceneQueryHandle, "forEachInBounds">, retained: BuildVolume, signal?: AbortSignal): BuildVolume {
  checkCapture(signal);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let visited = 0;
  query.forEachInBounds(clipBoundsFromBox(retained), ({ x, y, z, state }) => {
    if (++visited % 1024 === 0) checkCapture(signal);
    if (isVoxelAir(state)) return;
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
    maxZ = Math.max(maxZ, z);
  });
  checkCapture(signal);
  return minX === Infinity ? retained : { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

function perspectiveFrame(camera: Exclude<SceneCamera, "isometric">, bounds: BuildVolume, aspect: number, fov: number): CameraPose {
  const direction = camera === "perspective" ? new Vector3(1.2, 0.9, 1.5) : new Vector3(...viewAxes[camera]);
  if (Math.abs(direction.y) === 1) direction.z = 0.001;
  direction.normalize();
  const right = new Vector3(0, 1, 0).cross(direction).normalize();
  const up = new Vector3().crossVectors(direction, right).normalize();
  const target = buildBoxCenter(bounds);
  const center = new Vector3().copy(target);
  const tanHalfFov = Math.tan(fov * Math.PI / 360);
  const distance = Math.max(3, ...buildBoxCorners(bounds).map(corner => {
    corner.sub(center);
    const depth = corner.dot(direction);
    const height = Math.abs(corner.dot(up));
    const width = Math.abs(corner.dot(right)) / Math.max(0.1, aspect);
    return depth + Math.max(height, width) / tanHalfFov;
  }));
  const eye = center.clone().addScaledVector(direction, distance * 1.09);
  return { eye: { x: eye.x, y: eye.y, z: eye.z }, target,
    projection: "perspective", fov, scale: distance * 1.09 * tanHalfFov };
}

function fitPreset(camera: SceneCamera, bounds: BuildVolume, aspect: number, fov: number, axisCut: boolean): CameraPose {
  if (camera === "isometric") return { ...orthographicFraming(bounds, { x: 1, y: 1, z: 1 }, aspect), fov };
  if (camera === "perspective" || !axisCut) return perspectiveFrame(camera, bounds, aspect, fov);
  const [x, y, z] = viewAxes[camera];
  return { ...orthographicFraming(bounds, { x, y, z }, aspect), fov };
}

type SceneFraming = ReturnType<typeof prepareSceneFraming>;
type FramingContext = {
  query: Pick<SceneQueryHandle, "forEachInBounds">;
  visibleBounds: () => BuildVolume | undefined;
  aspect: number;
  signal?: AbortSignal;
};

export function fitSceneCamera(framing: SceneFraming, { query, visibleBounds, aspect, signal }: FramingContext): CameraPose {
  const { customPose, cut, camera, frameFocus, plot, maxLayer, fov } = framing;
  if (customPose) return customPose;
  if (!cut) {
    const bounds = frameFocus ?? visibleBounds() ?? { min: plot.min, max: { ...plot.max, y: Math.min(maxLayer, 2) } };
    return fitPreset(camera, bounds, aspect, fov, false);
  }
  const { axis, value, retained } = cut;
  const bounds = frameFocus ?? occupiedRetainedBounds(query, retained, signal);
  const pose = fitPreset(camera, bounds, aspect, fov, true);
  if (camera === normalCamera[axis]) {
    // Leave a block between the eye and the requested cut face at value + 1.
    pose.eye[axis] = Math.max(pose.eye[axis], value + 2);
  }
  return pose;
}
