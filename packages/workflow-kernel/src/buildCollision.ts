import type { BuildPosition } from "./buildInspection.ts";

export type CollisionQuery = (min: BuildPosition, max: BuildPosition) => boolean;
export const playerRadius = 0.29;
export const playerHeight = 1.8;
export const eyeHeight = 1.62;
export const maxStep = 0.6;

export function fits(feet: BuildPosition, collides: CollisionQuery) {
  return !collides(
    { x: feet.x - playerRadius, y: feet.y, z: feet.z - playerRadius },
    { x: feet.x + playerRadius, y: feet.y + playerHeight, z: feet.z + playerRadius },
  );
}
