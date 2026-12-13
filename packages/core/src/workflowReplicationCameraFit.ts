import { checkAnchorSpread, difference, measureReplicationCamera, replicationCropPixels, replicationPixelOffset, replicationProjection } from "./workflowReplicationProjection.ts";
import { readOptional } from "./workflowGeometry.ts";
import { checkCameraFacing, validateReplicationCamera, validateReplicationDatum, validateReplicationReference } from "./workflowReplicationValidation.ts";
import type { ReplicationCamera, ReplicationDatum, ReplicationReference } from "./workflowReplicationTypes.ts";

type FitRequest = { camera: ReplicationCamera; reference: ReplicationReference; datum?: ReplicationDatum; anchors: ReplicationCamera["anchors"] };
const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i], 0);

// Partial-pivot Gaussian elimination on a damped normal system of at most 6 × 6.
function solve(matrix: number[][], rhs: number[]) {
  const rows = matrix.map((row, i) => [...row, rhs[i]]);
  const n = rhs.length;
  for (let i = 0; i < n; i++) {
    let pivot = i;
    for (let j = i + 1; j < n; j++) if (Math.abs(rows[j][i]) > Math.abs(rows[pivot][i])) pivot = j;
    [rows[pivot], rows[i]] = [rows[i], rows[pivot]];
    const divisor = rows[i][i];
    if (Math.abs(divisor) < 1e-12) return;
    for (let k = i; k <= n; k++) rows[i][k] /= divisor;
    for (let j = 0; j < n; j++) {
      if (j === i) continue;
      const factor = rows[j][i];
      for (let k = i; k <= n; k++) rows[j][k] -= factor * rows[i][k];
    }
  }
  return rows.map(row => row[n]);
}

/** Refine the user's orbit, retaining its focus distance. Coplanar correspondences use the selected FOV. */
export function fitReplicationCamera(input: FitRequest) {
  const reference = validateReplicationReference(input.reference);
  if (!Array.isArray(input.anchors) || input.anchors.length > 8) throw new RangeError("请选择 3–8 对角点。");
  const initial = validateReplicationCamera(input.camera);
  const seed = validateReplicationCamera({ ...initial, anchors: input.anchors });
  if (seed.refId !== reference.refId) throw new RangeError("机位与照片不匹配。");
  const frame = replicationCropPixels(reference);
  const datum = readOptional(input.datum, "datum", validateReplicationDatum);
  const fitFov = checkAnchorSpread(seed.anchors, frame);
  const forward = difference(seed.target, seed.eye);
  const distance = Math.hypot(forward.x, forward.y, forward.z);
  const yaw = Math.atan2(forward.x, forward.z), pitch = Math.atan2(forward.y, Math.hypot(forward.x, forward.z));
  function pose([dx, dy, dz, turn, tilt, zoom = 0]: number[]): ReplicationCamera {
    const eye = { x: seed.eye.x + dx * distance, y: seed.eye.y + dy * distance, z: seed.eye.z + dz * distance };
    const angle = Math.max(-Math.PI / 2 + 0.005, Math.min(Math.PI / 2 - 0.005, pitch + tilt));
    const horizontal = distance * Math.cos(angle);
    const target = { x: eye.x + horizontal * Math.sin(yaw + turn), y: eye.y + distance * Math.sin(angle),
      z: eye.z + horizontal * Math.cos(yaw + turn) };
    return { ...seed, eye, target, fov: Math.max(1, Math.min(179, seed.fov * Math.exp(zoom))) };
  }
  function residual(params: number[]) {
    const project = replicationProjection(pose(params), frame);
    const values: number[] = [];
    for (const { reference, world } of seed.anchors) {
      const p = project(world);
      if (!p) return;
      values.push(...replicationPixelOffset(p, reference, frame));
    }
    return values;
  }
  let params: number[] = Array(fitFov ? 6 : 5).fill(0);
  let current = residual(params);
  if (!current) throw new RangeError("请先旋转白模，使所选角点位于机位前方。");
  let damping = 0.001;
  const step = 1e-5;
  // Levenberg–Marquardt with fixed work and a bounded trust region around the user's initial view.
  for (let iteration = 0; iteration < 64 && dot(current, current) > 1e-12; iteration++) {
    const errors = current;
    const columns = params.map((_, i) => {
      const offset = params.slice();
      offset[i] += step;
      const values = residual(offset) ?? errors;
      return values.map((value, j) => (value - errors[j]) / step);
    });
    const gram = columns.map((a, i) => columns.map((b, j) => {
      const value = dot(a, b);
      return i === j ? value + damping * Math.max(value, 1) : value;
    }));
    const delta = solve(gram, columns.map(column => -dot(column, errors)));
    if (!delta) break;
    const scale = Math.max(1, ...delta.map(n => Math.abs(n) * 3));
    const proposed = params.map((value, i) => Math.max(-3, Math.min(3, value + delta[i] / scale)));
    const next = residual(proposed);
    if (next && dot(next, next) < dot(errors, errors)) {
      current = next;
      params = proposed;
      damping = Math.max(1e-10, damping / 3);
    } else damping *= 8;
  }
  const camera = validateReplicationCamera(pose(params));
  checkCameraFacing(camera, reference, "camera");
  // Anchors are normalized in the crop. Residuals use the crop's native source pixels.
  return { camera, error: measureReplicationCamera(camera, reference),
    crop: reference.crop ?? { x: 0, y: 0, width: 1, height: 1 }, raster: frame,
    ...(datum && { blocksPerMeter: datum.blocksPerMeter }) };
}
