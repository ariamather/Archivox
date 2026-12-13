import { Quaternion, Vector3 } from "three";
import { buildAxes, type BuildPosition, type CameraPose, type TourWaypoint } from "@voxel/workflow-kernel/buildInspection";
import { fits, maxStep as maxStepHeight, type CollisionQuery } from "@voxel/workflow-kernel/buildCollision";
export { eyeHeight, fits, type CollisionQuery } from "@voxel/workflow-kernel/buildCollision";

export type NavigationMode = "walk" | "fly" | "free";

const lookAxis = new Vector3(0, 0, -1);
const increment = 0.09;
export const secondsPerStop = 2.5;
export const maxTourWaypoints = 24;

const freeBindings: Record<string, string> = {
  ArrowUp: "KeyW", ArrowDown: "KeyS", ArrowLeft: "KeyA", ArrowRight: "KeyD", KeyE: "Space", KeyQ: "ShiftLeft",
};
const movementKeys = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "Space", "ShiftLeft", "ShiftRight"]);

export function acceptsMovementKey(mode: NavigationMode, code: string) {
  return movementKeys.has(code) || mode === "free" && Object.hasOwn(freeBindings, code);
}

export function freeCameraKeys(keys: ReadonlySet<string>, seconds: number) {
  const pressed = new Set(Array.from(keys, code => freeBindings[code] ?? code));
  const forward = Number(pressed.has("KeyW")) - Number(pressed.has("KeyS"));
  const right = Number(pressed.has("KeyD")) - Number(pressed.has("KeyA"));
  const lift = Number(pressed.has("Space")) - Number(pressed.has("ShiftLeft") || pressed.has("ShiftRight"));
  const step = 8 * seconds / Math.max(1, Math.hypot(forward, right, lift));
  return { forward: forward * step, right: right * step, lift: lift * step };
}

// Forward follows the gaze, up follows the screen, and lift follows world Y.
export function moveFreeCamera(position: BuildPosition, yaw: number, pitch: number,
  { forward = 0, right = 0, up = 0, lift = 0 }: { forward?: number; right?: number; up?: number; lift?: number }) {
  const horizontal = forward * Math.cos(pitch) - up * Math.sin(pitch);
  return {
    x: position.x + horizontal * Math.sin(yaw) - right * Math.cos(yaw),
    y: position.y + forward * Math.sin(pitch) + up * Math.cos(pitch) + lift,
    z: position.z + horizontal * Math.cos(yaw) + right * Math.sin(yaw),
  };
}

function vector(position: BuildPosition) {
  return new Vector3(position.x, position.y, position.z);
}

export function poseDirection(pose: CameraPose) {
  const direction = vector(pose.target).sub(vector(pose.eye));
  return direction.lengthSq() > 1e-12 ? direction.normalize() : lookAxis.clone();
}

export function tourPose(waypoints: readonly TourWaypoint[], seconds: number): CameraPose {
  const segment = Math.max(0, Math.min(waypoints.length - 1, seconds / secondsPerStop));
  const start = waypoints[Math.floor(segment)];
  const end = waypoints[Math.ceil(segment)];
  if (start === end) return start;
  const fraction = segment % 1;
  const blend = fraction * fraction * (3 - 2 * fraction);
  if (start.projection !== end.projection) return fraction < 0.5 ? start : end;
  const eye = vector(start.eye).lerp(vector(end.eye), blend);
  const from = new Quaternion().setFromUnitVectors(lookAxis, poseDirection(start));
  const to = new Quaternion().setFromUnitVectors(lookAxis, poseDirection(end));
  const range = vector(start.target).distanceTo(vector(start.eye)) * (1 - blend) + vector(end.target).distanceTo(vector(end.eye)) * blend;
  const direction = lookAxis.clone().applyQuaternion(from.slerp(to, blend));
  return {
    eye, target: direction.multiplyScalar(range).add(eye), projection: start.projection,
    scale: start.scale + (end.scale - start.scale) * blend,
  };
}

export function standOnFloor(x: number, z: number, collides: CollisionQuery, top = 0) {
  for (let y = top; y >= 0; y -= 0.5) {
    const feet = { x, y, z };
    if (fits(feet, collides)) return feet;
  }
}

export function grounded(feet: BuildPosition, collides: CollisionQuery) {
  return !fits({ ...feet, y: feet.y - 0.035 }, collides);
}

function slide(feet: BuildPosition, axis: (typeof buildAxes)[number], distance: number, collides: CollisionQuery) {
  if (!distance) return true;
  const start = feet[axis];
  const steps = Math.ceil(Math.abs(distance) / increment);
  let safe = start;
  for (let i = 1; i <= steps; i++) {
    feet[axis] = start + distance * i / steps;
    if (fits(feet, collides)) {
      safe = feet[axis];
      continue;
    }
    let contact = feet[axis];
    for (let attempt = 0; attempt < 9; attempt++) {
      feet[axis] = (safe + contact) / 2;
      if (fits(feet, collides)) safe = feet[axis];
      else contact = feet[axis];
    }
    feet[axis] = safe;
    return false;
  }
  return true;
}

export function moveThroughBuild(current: BuildPosition, movement: BuildPosition, walk: boolean, collides: CollisionQuery) {
  const feet = { ...current };
  for (const axis of ["x", "z"] as const) {
    const canStep = walk && movement[axis] !== 0 && grounded(feet, collides);
    const initial = feet[axis];
    if (slide(feet, axis, movement[axis], collides) || !canStep) continue;
    const stepped = { ...feet, y: feet.y + maxStepHeight };
    const delta = initial + movement[axis] - feet[axis];
    // Check clearance through the rise as well as at the new height.
    if (!fits({ ...feet, y: feet.y + maxStepHeight / 2 }, collides)
      || !fits(stepped, collides) || !slide(stepped, axis, delta, collides)) continue;
    if (slide(stepped, "y", -maxStepHeight, collides)) continue;
    Object.assign(feet, stepped);
  }
  const clearVertical = slide(feet, "y", movement.y, collides);
  return { feet, clearVertical };
}

type RouteResult = { clear: true } | { clear: false; from: string; to: string; position: BuildPosition };

export function checkTourRoute(waypoints: readonly TourWaypoint[], collides: CollisionQuery): RouteResult {
  const radius = 0.1;
  for (let i = 1; i < waypoints.length; i++) {
    const a = waypoints[i - 1];
    const b = waypoints[i];
    const start = vector(a.eye);
    const end = vector(b.eye);
    const steps = a.projection === b.projection ? Math.max(1, Math.ceil(start.distanceTo(end) / increment)) : 1;
    for (let step = 0; step <= steps; step++) {
      const position = start.clone().lerp(end, step / steps);
      const min = { x: position.x - radius, y: position.y - radius, z: position.z - radius };
      const max = { x: position.x + radius, y: position.y + radius, z: position.z + radius };
      if (collides(min, max)) return { clear: false, from: a.name, to: b.name, position };
    }
  }
  return { clear: true };
}
