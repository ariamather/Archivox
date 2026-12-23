import type { PartBox, Position } from "../../core/src/parts.ts";
import type { AperturePermit } from "../../core/src/workflow.ts";
import { axes, boxSpan, containsPoint, covers, intersects, mapPosition } from "../../core/src/workflowGeometry.ts";
import { coordinateKey } from "../../core/src/sceneValues.ts";
import { envelope, sub, type UnitBinding, type XYZ } from "../../masterplan/src/index.ts";
import { maxPlacedBlocks } from "./build-limits.ts";

type WriteScope = { writeRange: PartBox | null; writeMask?: ReadonlySet<string> };
export type UnitVersion = Pick<UnitBinding, "siteId" | "unitId" | "revision" | "contractHash">;
export type ApertureCandidate = Pick<AperturePermit, "apertureId" | "boxes" | "purpose"> & { portId: string };

export function sameUnitContract(a?: UnitVersion, b?: UnitVersion) {
  return a === b || a?.siteId === b?.siteId && a?.unitId === b?.unitId && a?.contractHash === b?.contractHash;
}

export function sameUnitVersion(a?: UnitVersion, b?: UnitVersion) {
  return sameUnitContract(a, b) && a?.revision === b?.revision;
}

export function unitVersion({ siteId, unitId, revision, contractHash }: UnitVersion): UnitVersion {
  return { siteId, unitId, revision, contractHash };
}

const point = ([x, y, z]: XYZ): Position => ({ x, y, z });
const tuple = ({ x, y, z }: Position): XYZ => [x, y, z];
const clip = (range: PartBox, bounds: PartBox): PartBox => ({
  min: mapPosition(axis => Math.max(range.min[axis], bounds.min[axis])),
  max: mapPosition(axis => Math.min(range.max[axis], bounds.max[axis])),
});

function unionMask(boxes: PartBox[]) {
  const mask = new Set<string>();
  for (const { min, max } of boxes) {
    for (let y = min.y; y <= max.y; y++) for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
      mask.add(coordinateKey({ x, y, z }));
      if (mask.size > maxPlacedBlocks) return;
    }
  }
  return mask;
}

/** Intersect the Site's world-space territory with the existing local project and user lock. */
export function projectUnitWriteScope(binding: UnitBinding, origin: XYZ, projectBounds: PartBox, scope: WriteScope) {
  if (scope.writeRange && !intersects(scope.writeRange, projectBounds)) {
    return { writeRange: projectBounds, writeMask: new Set<string>(), maskLimited: false };
  }
  const bounds = scope.writeRange ? clip(scope.writeRange, projectBounds) : projectBounds;
  const boxes = binding.writeRange.map(box => ({ min: point(sub(box.min, origin)), max: point(sub(box.max, origin)) }))
    .filter(box => intersects(box, bounds)).map(box => clip(box, bounds));
  if (!boxes.length) return { writeRange: bounds, writeMask: new Set<string>(), maskLimited: false };
  const { min, max } = envelope(boxes.map(box => ({ min: tuple(box.min), max: tuple(box.max) })));
  const writeRange = { min: point(min), max: point(max) };
  const userMask = scope.writeMask;
  if (userMask) {
    const writeMask = new Set<string>();
    for (const key of userMask) {
      const position = point(key.split(",").map(Number) as XYZ);
      if (boxes.some(box => containsPoint(box, position))) writeMask.add(key);
    }
    return { writeRange, writeMask, maskLimited: false };
  }
  if (covers(writeRange, boxes)) return { writeRange, writeMask: undefined, maskLimited: false };
  const oversized = boxes.some(box => axes.reduce((cells, axis) => cells * boxSpan(box, axis), 1) > maxPlacedBlocks);
  const mask = oversized ? undefined : unionMask(boxes);
  return { writeRange, writeMask: mask ?? new Set<string>(), maskLimited: !mask };
}

export function unitApertureCandidates(binding: UnitBinding): ApertureCandidate[] {
  return binding.ports.filter(port => port.kind !== "abut").map(port => {
    const min = point(port.box.min);
    min.y = port.floorY;
    const max = { ...min, y: min.y + port.clear.h - 1 };
    const lateral = port.facing.endsWith("x") ? "z" : "x";
    max[lateral] += port.clear.w - 1;
    return { portId: port.id, apertureId: port.id, boxes: [{ min, max }],
      purpose: port.kind === "stair" ? "stairwell" : "doorway" };
  });
}
