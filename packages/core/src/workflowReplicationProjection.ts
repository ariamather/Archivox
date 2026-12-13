import { boxCorners, mapPosition } from "./workflowGeometry.ts";
import type { Position } from "./parts.ts";
import type { ReplicationCamera, ReplicationDatum, ReplicationPixelError, ReplicationPoint, ReplicationReference } from "./workflowReplicationTypes.ts";

type Frame = { width: number; height: number };
const unit = { x: 0, y: 0, width: 1, height: 1 };
export const difference = (a: Position, b: Position) => mapPosition(axis => a[axis] - b[axis]);
const dot = (a: Position, b: Position) => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Position, b: Position) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const length = (p: Position) => Math.hypot(p.x, p.y, p.z);
function normalize(p: Position) {
  const scale = length(p);
  return { x: p.x / scale, y: p.y / scale, z: p.z / scale };
}

/** Round crop bounds outwards to source pixels, with stable near-integer edges. */
export function replicationCropPixels({ width, height, crop = unit }: Pick<ReplicationReference, "width" | "height" | "crop">) {
  function edge(fraction: number, size: number) {
    const px = fraction * size, nearest = Math.round(px);
    return Math.abs(px - nearest) <= 2 * Number.EPSILON * size ? nearest : px;
  }
  function interval(start: number, fraction: number, size: number) {
    const first = Math.min(size - 1, Math.floor(edge(start, size)));
    return [first, Math.max(1, Math.ceil(edge(start + fraction, size)) - first)] as const;
  }
  const [x, croppedWidth] = interval(crop.x, crop.width, width);
  const [y, croppedHeight] = interval(crop.y, crop.height, height);
  return { x, y, width: croppedWidth, height: croppedHeight };
}

/** Y-up, vertical-FOV pinhole used by the strict replication renderer. Outputs crop-relative coordinates. */
export function replicationProjection(camera: Pick<ReplicationCamera, "eye" | "target" | "fov">, frame: Frame, zoom = 1) {
  const forward = normalize(difference(camera.target, camera.eye));
  const vertical = Math.abs(forward.y) > 0.99999 ? { x: 0, y: 0, z: Math.sign(forward.y) } : { x: 0, y: 1, z: 0 };
  const right = normalize(cross(forward, vertical)), up = cross(right, forward);
  const focalY = 0.5 * zoom / Math.tan(camera.fov * Math.PI / 360);
  return (world: Position): ReplicationPoint | undefined => {
    const offset = difference(world, camera.eye), depth = dot(offset, forward);
    if (depth < 0.025) return;
    return { x: 0.5 + dot(offset, right) / depth * focalY * frame.height / frame.width,
      y: 0.5 - dot(offset, up) / depth * focalY };
  };
}

export function replicationCalibrationCorners(datum: ReplicationDatum, meters: Position): Position[] {
  const { origin, blocksPerMeter } = datum;
  return boxCorners({ min: origin, max: mapPosition(axis => origin[axis] + meters[axis] * blocksPerMeter) });
}

/** Signed source-pixel residual of one projected anchor. */
export function replicationPixelOffset(actual: ReplicationPoint, reference: ReplicationPoint, frame: Frame) {
  return [(actual.x - reference.x) * frame.width, (actual.y - reference.y) * frame.height] as const;
}

/** Reject collapsed point sets and report whether the 3D points also constrain focal length. */
export function checkAnchorSpread(anchors: ReplicationCamera["anchors"], frame: Frame) {
  if (anchors.length < 3 || anchors.length > 8) throw new RangeError("请选择 3–8 对角点。");
  // A usable set contains a well-separated, non-collinear triangle in both spaces.
  function spread(points: Position[], minSpacing: number) {
    let diameter = 0, twiceArea = 0;
    let origin = points[0], normal = { x: 0, y: 0, z: 0 };
    for (const [i, a] of points.entries()) {
      for (let j = i + 1; j < points.length; j++) {
        const edge = difference(points[j], a), distance = length(edge);
        if (distance < minSpacing) throw new RangeError("角点重复或间距太小。");
        diameter = Math.max(diameter, distance);
        for (let k = j + 1; k < points.length; k++) {
          const n = cross(edge, difference(points[k], a)), area = length(n);
          if (area > twiceArea) { origin = a; normal = n; twiceArea = area; }
        }
      }
    }
    if (twiceArea < diameter ** 2 * 0.015) throw new RangeError("角点接近共线，请选取分布更广的角点。");
    return { origin, normal, twiceArea, diameter };
  }
  const world = anchors.map(a => a.world);
  const { origin, normal, twiceArea, diameter } = spread(world, 1e-6);
  spread(anchors.map(({ reference: p }) => ({ x: p.x * frame.width, y: p.y * frame.height, z: 0 })), 2);
  // A nearly planar target cannot reliably separate focal length from distance.
  return world.some(p => Math.abs(dot(normal, difference(p, origin))) > twiceArea * diameter * 0.015);
}

export class ReplicationReprojectionError extends RangeError {
  readonly evidence: ReplicationPixelError;
  constructor(evidence: ReplicationPixelError) {
    super("重投影误差超过限制（平均 ≤ 3 px，最大 ≤ 6 px）。");
    this.evidence = evidence;
  }
}

export function measureReplicationCamera(camera: ReplicationCamera, reference: ReplicationReference): ReplicationPixelError {
  const frame = replicationCropPixels(reference);
  if (length(difference(camera.eye, camera.target)) < 0.025) throw new RangeError("相机与目标间距过小。");
  checkAnchorSpread(camera.anchors, frame);
  const project = replicationProjection(camera, frame);
  const points = camera.anchors.map(({ anchorId, reference: p, world }) => {
    const q = project(world);
    if (!q) throw new RangeError("角点位于机位后方。");
    return { anchorId, pixels: Number(Math.hypot(...replicationPixelOffset(q, p, frame)).toFixed(6)) };
  });
  const meanPixels = points.reduce((sum, p) => sum + p.pixels, 0) / points.length;
  const maxPixels = Math.max(...points.map(p => p.pixels));
  const evidence = { points, meanPixels, maxPixels };
  if (!(meanPixels <= 3 && maxPixels <= 6)) throw new ReplicationReprojectionError(evidence);
  return evidence;
}
