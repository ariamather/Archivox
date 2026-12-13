import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflowPlot, validateInteriorLayoutSpec,
  type InteriorLayoutSpec, type MacroSpatialSpec, type Position, type WorkflowFront, type WorkflowGuide } from "../src/index.ts";
import { PortalValidationError, type PortalValidationDetails } from "../src/workflowPortalValidation.ts";
import { box, point, size, workflowFixture } from "./workflow-fixture.ts";

type Details = Omit<PortalValidationDetails, "hint">;
type Portal = InteriorLayoutSpec["portals"][number];
const singleCell = (cell: Position) => ({ min: cell, max: cell });
const portalPath = (index: number) => `interior.portals[${index}]`;

function expectDiagnostic(run: () => unknown, message: string, expected: Details) {
  assert.throws(run, error => {
    assert.ok(error instanceof PortalValidationError);
    assert.ok(error instanceof TypeError);
    assert.equal(error.message, message);
    const { hint, ...details } = error.details;
    assert.ok(hint.length > 0 && hint.length <= 160);
    assert.deepEqual(details, expected);
    assert.deepEqual(JSON.parse(JSON.stringify(error.details)), error.details);
    assert.ok(Buffer.byteLength(JSON.stringify(error.details), "utf8") <= 8 * 1024);
    return true;
  });
}

function portalLayout(guides: WorkflowGuide[], portals: Portal[], macro = createWorkflowPlot(size)) {
  const shellLock = { baseMarker: "approved", partIds: [] };
  return {
    interior: { baseMarker: shellLock.baseMarker, guides, entry: portals[0].position, portals,
      clearances: [], mechanicalAxes: [], permits: [] },
    context: { size, macro, shellLock, ownership: [] },
  };
}

const testPosition = point(5, 1, 5);
const anchor: WorkflowGuide = { guideId: "anchor", name: "Anchor", kind: "stair", boxes: [box(0, 1, 0, 11, 1, 11)] };
const anchorEntrance: Portal = { portalId: "main", from: "anchor", to: "outside", facing: "+z", position: point(5, 1, 11) };

test("ordinary endpoints probe P then their side for every facing, and outside may be beyond the canvas", () => {
  const facings = ["+x", "-x", "+z", "-z"] as const;
  for (const facing of facings) for (const endpoint of ["from", "to"] as const) {
    const axis = facing[1] as "x" | "z";
    const direction = (facing.startsWith("+") ? 1 : -1) * (endpoint === "from" ? -1 : 1);
    const side = { ...testPosition, [axis]: testPosition[axis] + direction };
    const gap = { ...testPosition, [axis]: testPosition[axis] + direction * 2 };
    const portal = { portalId: "connection", position: testPosition, facing, from: "anchor", to: "anchor", [endpoint]: "room" };
    const room: WorkflowGuide = { guideId: "room", name: "Room", kind: "room", boxes: [singleCell(testPosition)] };
    const { interior, context } = portalLayout([anchor, room], [anchorEntrance, portal]);
    for (const touched of [testPosition, side]) {
      room.boxes = [singleCell(touched)];
      assert.deepEqual(validateInteriorLayoutSpec(interior, context), interior, `${facing} ${endpoint}`);
    }
    room.boxes = [singleCell(gap)];
    expectDiagnostic(() => validateInteriorLayoutSpec(interior, context),
      `${portalPath(1)}: portal does not touch room on its facing axis`, {
        rule: "endpoint_not_touching", path: portalPath(1), portalId: "connection", position: testPosition, facing,
        endpoint, guideId: "room", probes: [testPosition, side], nearestCell: gap, distanceCells: 1, boxIndex: 0,
      });
  }
});

test("nearby cells use closed-box Manhattan distance across elevations and columns, with stable ties", () => {
  const portal: Portal = { portalId: "gap", position: testPosition, from: "anchor", to: "landing", facing: "+z" };
  const landing: WorkflowGuide = { guideId: "landing", name: "Landing", kind: "opening", boxes: [box(7, 3, 5, 9, 4, 8)] };
  const { interior, context } = portalLayout([anchor, landing], [anchorEntrance, portal]);
  const check = (nearestCell: Position, distanceCells: number, boxIndex: number) => expectDiagnostic(
    () => validateInteriorLayoutSpec(interior, context), `${portalPath(1)}: portal does not touch landing on its facing axis`, {
      rule: "endpoint_not_touching", path: portalPath(1), portalId: "gap", position: testPosition, facing: "+z",
      endpoint: "to", guideId: "landing", probes: [testPosition, point(5, 1, 6)], nearestCell, distanceCells, boxIndex,
    });
  check(point(7, 3, 5), 4, 0);
  landing.boxes = [singleCell(point(5, 1, 7)), singleCell(point(4, 1, 5)), singleCell(point(6, 1, 5))];
  check(point(4, 1, 5), 1, 1);
});

test("outside diagnostics follow only the outward row through overlapping and adjacent mass or shell boxes", () => {
  const main = [box(0, 0, 3, 4, 3, 7), box(4, 0, 5, 7, 2, 5)];
  const wing = [box(8, 0, 5, 9, 3, 5), box(10, 0, 6, 10, 3, 6), box(10, 2, 5, 10, 3, 5)];
  const detached = [box(11, 0, 5, 11, 3, 5)];
  for (const kind of ["mass", "shell"] as const) {
    const macro: MacroSpatialSpec = { front: "+x", storeys: [], guides: [main, wing, detached]
      .map((boxes, index) => ({ kind, boxes, guideId: `envelope-${index}`, name: `Envelope ${index}` })) };
    if (kind === "mass") {
      macro.guides.push({ kind: "shell", guideId: "bridge", name: "Shell over the gap", boxes: [box(10, 1, 5, 10, 1, 5)] });
    }
    for (const { endpoint, x, probe, exit, boxIndex } of [
      { endpoint: "to", x: 2, probe: 3, exit: 10, boxIndex: 0 },
      { endpoint: "from", x: 7, probe: 6, exit: -1, boxIndex: 1 },
    ] as const) {
      const position = point(x, 1, 5);
      const room: WorkflowGuide = { guideId: "room", name: "Room", kind: "room", boxes: [singleCell(position)] };
      const portal: Portal = { portalId: "exit", facing: "+x", from: "room", to: "room", [endpoint]: "outside", position };
      const { interior, context } = portalLayout([room], [portal], macro);
      expectDiagnostic(() => validateInteriorLayoutSpec(interior, context),
        `${portalPath(0)}: outside endpoint must face out of the building mass`, {
          rule: "outside_in_mass", path: portalPath(0), portalId: "exit", position, facing: "+x", endpoint,
          probes: [point(probe, 1, 5)], nearestCell: point(exit, 1, 5), distanceCells: Math.abs(exit - probe), boxIndex,
        });
    }
    const position = point(9, 1, 5);
    const room: WorkflowGuide = { guideId: "room", name: "Room", kind: "room", boxes: [singleCell(position)] };
    const portal: Portal = { portalId: "exit", facing: "+x", from: "room", to: "outside", position };
    const { interior, context } = portalLayout([room], [portal], macro);
    assert.deepEqual(validateInteriorLayoutSpec(interior, context), interior);
  }
});

test("a full plot requires the actual outside probe to leave the plot", () => {
  const facing: WorkflowFront = "-z";
  const position = point(5, 1, 5);
  const portal: Portal = { portalId: "courtyard", position, facing, from: "anchor", to: "outside" };
  const { interior, context } = portalLayout([anchor], [portal]);
  expectDiagnostic(() => validateInteriorLayoutSpec(interior, context),
    `${portalPath(0)}: outside endpoint must face out of the building mass`, {
      rule: "outside_in_mass", path: portalPath(0), portalId: "courtyard", position, facing, endpoint: "to",
      probes: [point(5, 1, 4)], nearestCell: point(5, 1, -1), distanceCells: 5, boxIndex: 0,
    });
  portal.position = interior.entry = point(5, 1, 0);
  assert.deepEqual(validateInteriorLayoutSpec(interior, context), interior);
});

test("portal field failures and domain diagnostics keep their order and historical messages", () => {
  const { macro, shellLock, floor, interior } = workflowFixture();
  const validate = (plan: unknown) => validateInteriorLayoutSpec(plan, { size, macro, shellLock, ownership: [floor] });
  const [entryPortal, ...otherPortals] = interior.portals;
  const row = (override: Record<string, unknown>) => ({ ...interior, portals: [{ ...entryPortal, ...override }, ...otherPortals] });
  expectDiagnostic(() => validate(row({ to: entryPortal.from, position: null, facing: 3 })),
    `${portalPath(0)}: portal endpoints must be distinct`, { rule: "endpoint_same", path: portalPath(0), portalId: "main" });
  assert.throws(() => validate(row({ from: "unknown", to: "other-unknown", position: { ...entryPortal.position, x: -1 } })),
    { constructor: TypeError, message: `${portalPath(0)}.position.x: integer outside its range` });

  const longId = "閾🧱".repeat(85) + "層";
  for (const [endpoint, portalId, guideId] of [["from", longId, longId], ["to", "main", "drive"], ["to", "main", "house"]] as const) {
    expectDiagnostic(() => validate(row({ portalId, [endpoint]: guideId })),
      `${portalPath(0)}: invalid circulation endpoint ${guideId}`, {
        rule: "endpoint_invalid", path: portalPath(0), portalId, position: entryPortal.position, facing: entryPortal.facing,
        endpoint, guideId,
      });
  }
  const duplicate = { ...otherPortals[0], portalId: entryPortal.portalId };
  const withDuplicate = { ...interior, portals: [entryPortal, duplicate, ...otherPortals.slice(1)] };
  expectDiagnostic(() => validate(withDuplicate), "interior.portals: duplicate identifier main", {
    rule: "portal_duplicate", path: portalPath(1), portalId: "main", position: duplicate.position, facing: duplicate.facing,
  });
  assert.throws(() => validate({ ...withDuplicate, portals: [...withDuplicate.portals, { ...entryPortal, facing: null }] }), {
    constructor: TypeError, message: `${portalPath(4)}.facing: expected +x, -x, +z, -z`,
  });
});

test("entry chooses an exact outside portal and its route never traverses outside", () => {
  const { macro, shellLock, floor, interior } = workflowFixture();
  const validate = (plan: InteriorLayoutSpec) => validateInteriorLayoutSpec(plan, { size, macro, shellLock, ownership: [floor] });
  const exit: Portal = { portalId: "upper-exit", from: "upper-room", to: "outside", position: point(5, 5, 9), facing: "+z" };
  const portals = [...interior.portals.slice(0, 3), exit];
  const entry = point(6, 5, 9);
  expectDiagnostic(() => validate({ ...interior, portals, entry }), "interior.entry: must identify an outside portal position", {
    rule: "entry_not_outside_portal", path: "interior.entry", position: entry, nearestCell: exit.position, distanceCells: 1,
  });
  expectDiagnostic(() => validate({ ...interior, portals: interior.portals.slice(1) }),
    "interior.entry: must identify an outside portal position", {
      rule: "entry_not_outside_portal", path: "interior.entry", position: interior.entry,
    });
  expectDiagnostic(() => validate({ ...interior, portals }), "interior.portals: upper-room is disconnected from the entrance", {
    rule: "guide_unreachable", path: "interior.portals", portalId: "main", guideId: "upper-room",
  });
});
