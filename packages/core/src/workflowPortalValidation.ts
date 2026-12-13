import type { PartBox, Position } from "./parts.ts";
import type { InteriorLayoutSpec, WorkflowFront, WorkflowGuide } from "./workflow.ts";
import { axes, choice, containsBox, containsPoint, coveredThrough, frontFrame, fronts, guideLimit, label,
  mapPosition, object, position, readList, samePosition, type Extents } from "./workflowGeometry.ts";

const hints = {
  endpoint_same: "Choose different from and to endpoints for this portal.",
  endpoint_invalid: "Use a room, corridor, stair, or opening guide ID, or outside for an exterior endpoint.",
  endpoint_not_touching: "Align the portal or guide at this side and verify the opposite endpoint and entry.",
  outside_in_mass: "Face this side out of the building mass and verify the opposite endpoint and entry.",
  portal_duplicate: "Give this portal its own ID.",
  entry_not_outside_portal: "Set entry to the position of an outside portal.",
  guide_unreachable: "Link this guide to the entrance through interior portals.",
} as const;

export type PortalValidationDetails = {
  rule: keyof typeof hints;
  path: string;
  hint: string;
  portalId?: string;
  position?: Position;
  facing?: WorkflowFront;
  endpoint?: "from" | "to";
  guideId?: string;
  probes?: [Position] | [Position, Position];
  boxIndex?: number;
  nearestCell?: Position;
  distanceCells?: number;
};

export class PortalValidationError extends TypeError {
  readonly details: PortalValidationDetails;

  constructor(message: string, details: Omit<PortalValidationDetails, "hint">, messagePath = details.path) {
    super(`${messagePath}: ${message}`);
    this.details = { ...details, hint: hints[details.rule] };
  }
}

export const outsidePortalEndpoint = "outside";
const portalKinds = new Set<WorkflowGuide["kind"]>(["room", "corridor", "stair", "opening"]);
const portalsPath = "interior.portals";
type Portal = InteriorLayoutSpec["portals"][number];
type NearestCell = { nearestCell: Position; distanceCells: number };
type CellCandidate = { nearestCell: Position; distance: bigint };

function cellDistance(a: Position, b: Position) {
  // A sum can exceed the safe integer range even when each coordinate is valid.
  return axes.reduce((distance, axis) => distance + BigInt(Math.abs(a[axis] - b[axis])), 0n);
}

function nearestEndpointCell(probes: readonly Position[], boxes: readonly PartBox[]) {
  let nearest: (CellCandidate & { boxIndex: number }) | undefined;
  for (const probe of probes) boxes.forEach(({ min, max }, boxIndex) => {
    const nearestCell = mapPosition(axis => Math.max(min[axis], Math.min(max[axis], probe[axis])));
    const distance = cellDistance(probe, nearestCell);
    if (!nearest || distance < nearest.distance) nearest = { boxIndex, nearestCell, distance };
  });
  if (nearest) return { boxIndex: nearest.boxIndex, nearestCell: nearest.nearestCell, distanceCells: Number(nearest.distance) };
}

function nearestOutsideCell(probe: Position, boxes: readonly PartBox[], facing: WorkflowFront, direction: number): NearestCell {
  const { normal, lateral } = frontFrame(facing);
  // Project the boxes in the probe's row onto a coordinate increasing along the outward ray.
  const intervals = boxes.filter(box => containsBox(box, { min: probe, max: probe }, ["y", lateral]))
    .map(({ min, max }) => direction > 0 ? [min[normal], max[normal]] as const : [-max[normal], -min[normal]] as const)
    .sort(([first], [second]) => first - second);
  const origin = direction * probe[normal];
  const distanceCells = coveredThrough(intervals, origin, Infinity) + 1 - origin;
  return { nearestCell: { ...probe, [normal]: probe[normal] + direction * distanceCells }, distanceCells };
}

function validateEndpoint(portal: Portal, path: string, endpoint: "from" | "to", byId: ReadonlyMap<string, WorkflowGuide>,
  envelope: readonly PartBox[]) {
  const { portalId, position, facing } = portal;
  const { normal, sign } = frontFrame(facing);
  const direction = endpoint === "from" ? -sign : sign;
  const side = { ...position, [normal]: position[normal] + direction };
  const id = portal[endpoint];
  if (id === outsidePortalEndpoint) {
    const boxIndex = envelope.findIndex(box => containsPoint(box, side));
    if (boxIndex !== -1) {
      throw new PortalValidationError("outside endpoint must face out of the building mass", {
        rule: "outside_in_mass", path, portalId, position, facing, endpoint, probes: [side], boxIndex,
        ...nearestOutsideCell(side, envelope, facing, direction),
      });
    }
    return;
  }
  const guide = byId.get(id);
  if (!guide || !portalKinds.has(guide.kind)) {
    throw new PortalValidationError(`invalid circulation endpoint ${id}`, {
      rule: "endpoint_invalid", path, portalId, position, facing, endpoint, guideId: id,
    });
  }
  const probes: [Position, Position] = [position, side];
  if (!probes.some(probe => guide.boxes.some(box => containsPoint(box, probe)))) {
    throw new PortalValidationError(`portal does not touch ${id} on its facing axis`, {
      rule: "endpoint_not_touching", path, portalId, position, facing, endpoint, guideId: id, probes,
      ...nearestEndpointCell(probes, guide.boxes),
    });
  }
}

function nearestEntryCell(entry: Position, portals: readonly Portal[]) {
  let nearest: CellCandidate | undefined;
  for (const portal of portals) {
    if (portal.from !== outsidePortalEndpoint && portal.to !== outsidePortalEndpoint) continue;
    const distance = cellDistance(entry, portal.position);
    if (!nearest || distance < nearest.distance) nearest = { nearestCell: portal.position, distance };
  }
  if (nearest) return { nearestCell: nearest.nearestCell, distanceCells: Number(nearest.distance) };
}

function validateReachability(portals: readonly Portal[], entry: Position, guides: readonly WorkflowGuide[],
  connections: ReadonlyMap<string, ReadonlySet<string>>) {
  const entrance = portals.find(portal => (portal.from === outsidePortalEndpoint || portal.to === outsidePortalEndpoint) &&
    samePosition(entry, portal.position));
  if (!entrance) {
    const path = "interior.entry";
    throw new PortalValidationError("must identify an outside portal position", {
      rule: "entry_not_outside_portal", path, position: entry, ...nearestEntryCell(entry, portals),
    });
  }
  const reachable = new Set([entrance.from === outsidePortalEndpoint ? entrance.to : entrance.from]);
  // Later exterior exits cannot serve as shortcuts between disconnected rooms.
  for (const id of reachable) for (const adjacent of connections.get(id) ?? []) if (adjacent !== outsidePortalEndpoint) reachable.add(adjacent);
  for (const { guideId, kind } of guides) {
    if (portalKinds.has(kind) && kind !== "opening" && !reachable.has(guideId)) {
      throw new PortalValidationError(`${guideId} is disconnected from the entrance`, {
        rule: "guide_unreachable", path: portalsPath, portalId: entrance.portalId, guideId,
      });
    }
  }
}

export function readInteriorPortals(input: unknown, entry: Position, extents: Extents, guides: readonly WorkflowGuide[],
  byId: ReadonlyMap<string, WorkflowGuide>, envelope: readonly PartBox[]) {
  const connections = new Map<string, Set<string>>();
  const portals = readList(input, portalsPath, guideLimit * 4, (input, path): Portal => {
    const value = object(input, path, ["portalId", "from", "to", "position", "facing"]);
    const portalId = label(value.portalId, `${path}.portalId`);
    const from = label(value.from, `${path}.from`), to = label(value.to, `${path}.to`);
    if (from === to) {
      throw new PortalValidationError("portal endpoints must be distinct", { rule: "endpoint_same", path, portalId });
    }
    const portal = { portalId, from, to, position: position(value.position, `${path}.position`, extents),
      facing: choice(value.facing, `${path}.facing`, fronts) };
    validateEndpoint(portal, path, "from", byId, envelope);
    validateEndpoint(portal, path, "to", byId, envelope);
    for (const [start, end] of [[from, to], [to, from]]) {
      const adjacent = connections.get(start) ?? new Set<string>();
      adjacent.add(end);
      connections.set(start, adjacent);
    }
    return portal;
  });
  const seen = new Set<string>();
  for (const [index, portal] of portals.entries()) {
    const portalId = portal.portalId;
    if (seen.has(portalId)) {
      throw new PortalValidationError(`duplicate identifier ${portalId}`, {
        rule: "portal_duplicate", path: `${portalsPath}[${index}]`, portalId, position: portal.position, facing: portal.facing,
      }, portalsPath);
    }
    seen.add(portalId);
  }
  validateReachability(portals, entry, guides, connections);
  return portals;
}
