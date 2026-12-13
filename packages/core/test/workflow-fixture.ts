import type { InteriorLayoutSpec, MacroSpatialSpec, PartBox, PartOwnershipRecord, Position, WorkflowSceneState } from "../src/index.ts";

export const size = { width: 12, height: 10, length: 12 };
export const point = (x: number, y: number, z: number): Position => ({ x, y, z });
export const box = (minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): PartBox => (
  { min: point(minX, minY, minZ), max: point(maxX, maxY, maxZ) }
);

export function workflowFixture() {
  const macro = {
    guides: [
      { guideId: "house", name: "House", kind: "mass", boxes: [box(1, 0, 1, 9, 8, 9)] },
      { guideId: "front", name: "Front wall", parentId: "house", kind: "shell", boxes: [box(1, 1, 9, 9, 7, 9)] },
      { guideId: "floor", name: "Upper floor", parentId: "house", kind: "floor", storeyId: "upper", boxes: [box(1, 4, 1, 9, 4, 9)] },
    ],
    storeys: [
      { storeyId: "ground", floor: box(1, 0, 1, 9, 0, 9), surfaceY: 1, nextFloorBottomY: 4 },
      { storeyId: "upper", floor: box(1, 4, 1, 9, 4, 9), surfaceY: 5, nextFloorBottomY: 8 },
    ],
    front: "+z", eaveY: 8, bays: [{ guideId: "front", axis: "x", stride: 4, postWidth: 1 }],
  } satisfies MacroSpatialSpec;
  const shellLock = { baseMarker: "accepted-shell", partIds: ["floor-part"] };
  const floorSpan = { start: point(3, 4, 4), length: 4, state: "minecraft:oak_planks", priority: 4, under: [{ state: "minecraft:air" }] };
  const floor: PartOwnershipRecord = {
    partId: "floor-part", guideId: "floor", engineVersion: "scoped_v2", seed: 42, inputHash: "floor-digest", historyMarker: "macro-built",
    spans: [floorSpan],
  };
  const interior: InteriorLayoutSpec = {
    baseMarker: shellLock.baseMarker,
    guides: [
      { guideId: "ground-room", parentId: "house", name: "Workshop", kind: "room", storeyId: "ground", boxes: [box(2, 1, 2, 8, 3, 8)] },
      { guideId: "upper-room", parentId: "house", name: "Upper room", kind: "room", storeyId: "upper", boxes: [box(2, 5, 2, 8, 7, 8)] },
      { guideId: "hall", parentId: "ground-room", name: "Hall", kind: "corridor", storeyId: "ground", boxes: [box(5, 1, 7, 5, 2, 8)] },
      { guideId: "stairs", parentId: "house", name: "Stairs", kind: "stair", boxes: [box(3, 1, 4, 4, 6, 4)] },
      { guideId: "drive", parentId: "ground-room", name: "Shaft", kind: "mechanical", boxes: [box(5, 2, 4, 7, 2, 4)] },
    ],
    entry: point(5, 1, 9),
    portals: [
      { portalId: "main", from: "hall", to: "outside", position: point(5, 1, 9), facing: "+z" },
      { portalId: "hall-room", from: "hall", to: "ground-room", position: point(5, 1, 7), facing: "-z" },
      { portalId: "stairs-bottom", from: "ground-room", to: "stairs", position: point(3, 1, 4), facing: "+x" },
      { portalId: "stairs-top", from: "stairs", to: "upper-room", position: point(4, 5, 4), facing: "+x" },
    ],
    clearances: [{ guideId: "hall", boxes: [box(5, 1, 7, 5, 2, 8)] }],
    mechanicalAxes: [{ guideId: "drive", from: point(5, 2, 4), to: point(7, 2, 4) }],
    permits: [{ apertureId: "stairwell", hostPartId: floor.partId, boxes: [box(3, 4, 4, 4, 4, 4)], purpose: "stairwell", baseMarker: shellLock.baseMarker }],
  };
  const accepted: WorkflowSceneState = { macro, shellLock, guides: [...macro.guides], ownership: [floor] };
  const planned: WorkflowSceneState = { ...accepted, guides: [...macro.guides, ...interior.guides], interior };
  const built: WorkflowSceneState = { ...planned, ownership: [
    { ...floor, spans: [{ ...floorSpan, start: point(5, 4, 4), length: 2 }] },
    { ...floor, partId: "stair-part", guideId: "stairs", inputHash: "stairs-digest", historyMarker: "accepted-shell", spans: [
      { ...floorSpan, length: 2, state: "minecraft:air", priority: 5,
        under: [{ state: "minecraft:air" }, { state: floorSpan.state, partId: floor.partId, priority: floorSpan.priority }] },
    ] },
  ] };
  return { macro, interior, shellLock, floor, accepted, planned, built };
}
