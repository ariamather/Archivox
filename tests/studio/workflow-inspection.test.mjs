import assert from "node:assert/strict";
import test from "node:test";
import { Worker as NodeWorker } from "node:worker_threads";
import { defaultInspectionLevels, evaluateInspection, inspectionRules } from "../../packages/core/src/workflow.ts";
import { validateMacroSpatialSpec } from "../../packages/core/src/workflowPlanning.ts";
import { inspectWorkflowCandidate, workflowVisitLimit } from "../../packages/workflow-kernel/src/workflowInspection.ts";
import { inspectWorkflowCandidateInWorker } from "../../apps/studio/src/workflowInspectionWorker.ts";
import { inspectionRepairFingerprint, replicationInspectionRepair } from "../../apps/studio/src/workflowReplicationInspectionRepair.ts";

const p = (x, y, z) => ({ x, y, z });
const box = (x, y, z, X = x, Y = y, Z = z) => ({ min: p(x, y, z), max: p(X, Y, Z) });
const voxel = (x, y, z, state = "stone") => ({ ...p(x, y, z), state: state.includes(":") ? state : `minecraft:${state}` });
const guide = (guideId, kind, bounds, storeyId) => ({ guideId, name: guideId, kind, boxes: [bounds], storeyId });
const owned = (partId, guideId, block) => ({ partId, guideId, engineVersion: "scoped_v2", seed: 0, inputHash: "hash",
  historyMarker: "base", spans: [{ start: p(block.x, block.y, block.z), length: 1, state: block.state, priority: 1, under: [] }] });
const macro = (guides = [], storeys = [], bays = []) => ({ guides, storeys, bays, front: "-z", eaveY: 5 });
const layout = (properties = {}) => ({ baseMarker: "base", guides: [], entry: p(1, 1, 1), portals: [], permits: [],
  clearances: [], mechanicalAxes: [], ...properties });
const input = (blocks, { candidate = { candidateId: "fixture", nodeId: "build.interior", ownership: [] }, ...properties } = {}) => {
  const exterior = candidate.nodeId === "build.shell";
  return { candidate, nodeId: exterior ? "review.shell" : "review.interior", phase: exterior ? "exterior" : "interior",
    repair: { build: candidate.nodeId, exterior: "build.shell", layout: "plan.rooms" }, size: { width: 14, height: 12, length: 14 }, blocks, ...properties };
};
const select = (report, rule) => report.issues.filter(issue => issue.rule === rule);
function strictInspection(blocks, macro, ownership, rule, severity = "error") {
  const candidate = { candidateId: "strict-candidate", nodeId: "build.shell", ownership, affectedPartIds: ownership.map(part => part.partId) };
  const report = inspectWorkflowCandidate(input(blocks, { candidate, macro, inspection: { rules: { [rule]: severity } } }));
  const [issue] = select(report, rule);
  const repair = (current = issue) => replicationInspectionRepair(candidate, { ...report, issues: [current] }, macro, rule);
  return { issue, repair };
}

test("planned openings apply the configured door severity once per obstructed cell", () => {
  const opening = box(2, 1, 3, 2, 2, 3);
  const base = input([voxel(2, 1, 3, "bricks"), voxel(2, 2, 3, "bricks")], {
    candidate: { candidateId: "shell", nodeId: "build.shell", ownership: [] }, reservedOpenings: [opening, opening],
  });
  for (const level of ["off", "warning", "error"]) {
    const report = inspectWorkflowCandidate({ ...base, inspection: { rules: { door_clearance: level } } });
    const issues = select(report, "door_clearance");
    assert.equal(report.counts.door_clearance, level === "off" ? 0 : 2);
    assert.deepEqual(issues.flatMap(issue => issue.positions), level === "off" ? [] : [opening.min, opening.max]);
    assert.ok(issues.every(issue => issue.severity === level && issue.repairNode === "build.shell"));
  }
});

test("floating components use six-neighbor connectivity, precise ownership and configured exemptions", () => {
  const floating = voxel(5, 4, 5), lantern = voxel(7, 6, 7, "lantern[hanging=true]"), explicit = voxel(8, 7, 8);
  const blocks = [voxel(1, 0, 1), voxel(1, 1, 1), floating, voxel(6, 4, 5), lantern, explicit, voxel(3, 3, 3), voxel(12, 8, 12)];
  const fixture = input(blocks, { candidate: { candidateId: "floating", nodeId: "build.shell", ownership: [owned("orphan", "roof", floating), owned("art", "art", explicit)] },
    macro: macro([guide("foundation", "foundation", box(3, 3, 3))]), exemptions: { floatingPartIds: ["art"], floatingBoxes: [box(12, 8, 12)] } });
  const report = inspectWorkflowCandidate(fixture);
  assert.deepEqual(select(report, "floating_clusters"), [{ rule: "floating_clusters", bounds: box(5, 4, 5, 6, 4, 5),
    positions: [p(5, 4, 5), p(6, 4, 5)], message: "Detached component contains 2 unsupported occupied cells.",
    severity: "error", partId: "orphan", repairNode: "build.shell", observed: 2, expected: 0 }]);
  assert.deepEqual(inspectWorkflowCandidate({ ...fixture, blocks: [...blocks].reverse() }), report);
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, changes: [voxel(5, 4, 5, "cave_air"), voxel(6, 4, 5, "air")] }), "floating_clusters"), []);
});

test("floating evidence retains breadth-first positions, full bounds and ownership beyond the sample", () => {
  const blocks = Array.from({ length: 150 }, (_, x) => voxel(x, 4, 15));
  const candidate = { candidateId: "long-component", nodeId: "build.interior", ownership: [
    owned("far", "roof", blocks[148]), owned("first", "roof", blocks[130]),
  ] };
  const fixture = input([...blocks].reverse(), { candidate, size: { width: 150, height: 8, length: 16 },
    macro: macro([guide("roof", "roof", box(130, 4, 15, 149, 4, 15))]) });
  const [issue] = select(inspectWorkflowCandidate(fixture), "floating_clusters");
  assert.deepEqual(issue.positions, blocks.slice(0, 128).map(({ x, y, z }) => p(x, y, z)));
  assert.deepEqual(issue.bounds, box(0, 4, 15, 149, 4, 15));
  assert.deepEqual([issue.observed, issue.partId, issue.repairNode], [150, "first", "plan.rooms"]);
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, exemptions: { anchors: [box(149, 4, 15)] } }), "floating_clusters"), []);
});

test("double doors merge lanes and report both sides and both heights", () => {
  const doors = ["lower", "upper"].flatMap((half, i) => [
    voxel(4, 1 + i, 4, `oak_door[half=${half},facing=east,hinge=left,open=false]`),
    voxel(4, 1 + i, 5, `oak_door[half=${half},facing=east,hinge=right,open=false]`),
  ]);
  const blocking = [voxel(3, 2, 4), voxel(5, 1, 5)];
  const fixture = input([...doors, ...blocking], { candidate: { candidateId: "door", nodeId: "build.interior", ownership: [owned("cabinet", "room", blocking[1])] } });
  const issues = select(inspectWorkflowCandidate(fixture), "door_clearance");
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].positions, [p(5, 1, 5), p(3, 2, 4)]);
  assert.equal(issues[0].severity, "error");
  assert.equal(issues[0].partId, "cabinet");
  assert.equal(issues[0].repairNode, "build.interior");
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, blocks: doors }), "door_clearance"), []);
});

test("strict door repair follows all measured owned blockers and refuses a mixed raw lane", () => {
  const door = ["lower", "upper"].map((half, y) => voxel(4, y + 1, 4, `oak_door[half=${half},facing=east,hinge=left,open=false]`));
  const west = voxel(3, 2, 4), east = voxel(5, 1, 4);
  const spec = macro([guide("wall", "shell", box(3, 0, 4, 5, 2, 4))]);
  const ownership = [owned("west", "wall", west), owned("east", "wall", east)];
  const rule = "door_clearance";
  const exact = strictInspection([...door, west, east], spec, ownership, rule);
  assert.deepEqual(exact.repair().partIds, ["east", "west"]);
  const mixed = strictInspection([...door, west, east], spec, [ownership[1]], rule);
  assert.equal(mixed.repair().partIds, undefined);
});

test("door sweep is opt-in, and malformed door halves always use the configured clearance level", () => {
  const iron = [voxel(4, 1, 4, "iron_door[half=lower,facing=east,hinge=left,open=false]"),
    voxel(4, 2, 4, "iron_door[half=upper,facing=east,hinge=left,open=false]")];
  const reports = (blocks, inspection) => select(inspectWorkflowCandidate(input(blocks, { inspection })), "door_clearance");
  assert.deepEqual(reports(iron), []);
  const [sweep] = reports(iron, { doorSweep: "warning" });
  assert.equal(sweep.severity, "warning");
  assert.deepEqual(sweep.positions, [p(4, 1, 4)]);
  assert.equal(reports(iron.map(block => ({ ...block, state: block.state.replace("open=false", "open=true") })), { doorSweep: "error" }).length, 0);
  assert.match(reports(iron.slice(0, 1))[0].message, /matching lower and upper/);
  assert.match(reports(iron.slice(1))[0].message, /matching lower and upper/);
  assert.equal(reports(iron.slice(0, 1), { rules: { door_clearance: "warning" } })[0].severity, "warning");
  assert.deepEqual(reports(iron.slice(0, 1), { rules: { door_clearance: "off" }, doorSweep: "error" }), []);
});

test("a one-cell door threshold tolerates low blocks and reports a distant obstruction only in sweep mode", () => {
  const doors = ["lower", "upper"].map((half, i) => voxel(4, 1 + i, 4, `oak_door[half=${half},facing=east,hinge=left]`));
  const distant = voxel(6, 2, 4);
  for (const state of ["red_carpet", "oak_pressure_plate", "snow[layers=2]", "oak_slab[type=bottom]", "oak_stairs[half=bottom]"]) {
    const fixture = input([...doors, distant, voxel(5, 1, 4, state)]);
    assert.deepEqual(select(inspectWorkflowCandidate(fixture), "door_clearance"), [], state);
    const [issue] = select(inspectWorkflowCandidate({ ...fixture, inspection: { doorSweep: "error" } }), "door_clearance");
    assert.equal(issue.severity, "error");
    assert.ok(issue.positions.some(pos => pos.x === distant.x && pos.y === distant.y));
  }
});

test("hanging vegetation exemptions stop at ordinary unsupported structure", () => {
  const dangling = [voxel(2, 5, 2, "cave_vines"), voxel(2, 6, 2, "cave_vines_plant")];
  assert.deepEqual(select(inspectWorkflowCandidate(input(dangling)), "floating_clusters"), []);
  assert.equal(select(inspectWorkflowCandidate(input([...dangling, voxel(3, 6, 2)])), "floating_clusters").length, 1);
});

test("attached vines follow the supported component and fluid cannot anchor a disconnected block", () => {
  const fixture = input([voxel(3, 0, 3), voxel(3, 1, 3), voxel(3, 2, 3), voxel(4, 2, 3, "vine[west=true]"),
    voxel(4, 1, 3, "vine[west=true]"), voxel(8, 0, 8, "water"), voxel(8, 1, 8)]);
  const [issue, ...others] = select(inspectWorkflowCandidate(fixture), "floating_clusters");
  assert.deepEqual(issue.positions, [p(8, 1, 8)]);
  assert.deepEqual(others, []);
});

test("water-surface blocks are tested and exempt over source water in the candidate", () => {
  const rule = "floating_clusters";
  const fixture = input([
    voxel(3, 0, 3, "water"), voxel(3, 1, 3, "lily_pad"),
    voxel(4, 0, 3, "water[level=0]"), voxel(4, 1, 3, "frogspawn"),
    voxel(8, 0, 8, "water[level=0]"), voxel(8, 1, 8, "lily_pad"),
  ]);
  const supported = inspectWorkflowCandidate(fixture);
  assert.deepEqual(select(supported, rule), []);
  assert.equal(supported.counts[rule], 0);
  assert.deepEqual(supported.assessment.rules[rule], { status: "checked", tested: 3, eligible: 3 });

  const drained = inspectWorkflowCandidate({ ...fixture, changes: [voxel(3, 0, 3, "air")] });
  assert.equal(drained.counts[rule], 1);
  assert.deepEqual(select(drained, rule).map(issue => issue.positions), [[p(3, 1, 3), p(4, 1, 3)]]);
  assert.deepEqual(drained.assessment.rules[rule], supported.assessment.rules[rule]);
});

test("water-surface exemptions require vanilla source water immediately below a vanilla surface block", () => {
  for (const [label, state, support] of [
    ["side water", "lily_pad", voxel(4, 3, 3, "water")],
    ["air gap", "frogspawn", voxel(3, 1, 3, "water")],
    ["flowing water", "lily_pad", voxel(3, 2, 3, "water[level=1]")],
    ["falling water", "frogspawn", voxel(3, 2, 3, "water[level=8]")],
    ["lava", "lily_pad", voxel(3, 2, 3, "lava[level=0]")],
    ["waterlogged block", "lily_pad", voxel(3, 2, 3, "oak_slab[waterlogged=true]")],
    ["modded water", "lily_pad", voxel(3, 2, 3, "example:water[level=0]")],
    ["modded lily pad", "example:lily_pad", voxel(3, 2, 3, "water")],
    ["modded frogspawn", "example:frogspawn", voxel(3, 2, 3, "water")],
    ["stone over water", "stone", voxel(3, 2, 3, "water")],
  ]) {
    const report = inspectWorkflowCandidate(input([voxel(3, 3, 3, state), support]));
    const [issue, ...others] = select(report, "floating_clusters");
    assert.equal(report.counts.floating_clusters, 1, label);
    assert.deepEqual(others, [], label);
    assert.ok(issue.positions.some(({ x, y, z }) => x === 3 && y === 3 && z === 3), label);
  }
});

test("water-surface blocks preserve mixed-component issues and separate diagonal braces", () => {
  const sideLog = voxel(4, 1, 3, "stripped_spruce_log[axis=y]");
  const upperLog = voxel(7, 2, 3, sideLog.state);
  const braces = [voxel(10, 4, 3, sideLog.state), voxel(11, 5, 3, sideLog.state)];
  const blocks = [voxel(3, 0, 3, "water"), voxel(3, 1, 3, "lily_pad"), sideLog,
    voxel(7, 0, 3, "water[level=0]"), voxel(7, 1, 3, "lily_pad"), upperLog, ...braces];
  const fixture = input(blocks, { candidate: { candidateId: "water-surface", nodeId: "build.shell", ownership: [
    owned("side-log", "shell", sideLog), owned("upper-log", "shell", upperLog),
  ] } });
  const report = inspectWorkflowCandidate(fixture);
  const rule = "floating_clusters";
  assert.equal(report.counts[rule], 4);
  assert.deepEqual(report.assessment.rules[rule], { status: "checked", tested: 6, eligible: 6 });
  assert.deepEqual(select(report, rule).map(({ bounds, positions, severity, repairNode, partId, observed }) =>
    ({ bounds, positions, severity, repairNode, partId, observed })), [
    { bounds: box(3, 1, 3, 4, 1, 3), positions: [p(3, 1, 3), p(4, 1, 3)], severity: "error", repairNode: "build.shell", partId: "side-log", observed: 2 },
    { bounds: box(7, 1, 3, 7, 2, 3), positions: [p(7, 1, 3), p(7, 2, 3)], severity: "error", repairNode: "build.shell", partId: "upper-log", observed: 2 },
    { bounds: box(10, 4, 3), positions: [p(10, 4, 3)], severity: "error", repairNode: "build.shell", partId: undefined, observed: 1 },
    { bounds: box(11, 5, 3), positions: [p(11, 5, 3)], severity: "error", repairNode: "build.shell", partId: undefined, observed: 1 },
  ]);
  assert.deepEqual(inspectWorkflowCandidate({ ...fixture, blocks: [...blocks].reverse() }), report);
});

test("traffic stair reports actual obstruction and clearance at the landing, skipping inverted decoration", () => {
  const blocking = voxel(4, 3, 3, "oak_slab[type=bottom]");
  const blocks = [voxel(2, 0, 3), voxel(3, 1, 3, "oak_stairs[facing=east,half=bottom,shape=straight]"),
    voxel(4, 1, 3), blocking, voxel(7, 1, 3, "oak_stairs[facing=east,half=top,shape=straight]"), voxel(7, 2, 3)];
  const fixture = input(blocks, { candidate: { candidateId: "stairs", nodeId: "build.interior", ownership: [owned("upper-floor", "floor", blocking)] },
    interior: layout({ guides: [guide("stairs", "stair", box(3, 1, 3, 7, 4, 3))] }),
    macro: macro([guide("floor", "floor", box(3, 3, 3, 7, 3, 3))]) });
  const issues = select(inspectWorkflowCandidate(fixture), "stair_headroom");
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].bounds, box(4, 3, 3));
  assert.deepEqual(issues[0].positions, [p(4, 3, 3)]);
  assert.equal(issues[0].partId, "upper-floor");
  assert.equal(issues[0].repairNode, "plan.rooms");
  assert.equal(issues[0].observed, 1);
  assert.equal(issues[0].expected, 2);
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, changes: [voxel(4, 3, 3, "air")] }), "stair_headroom"), []);
});

test("ascending steps and stair portals stay clear when adjacent treads occupy the stair run", () => {
  const blocks = [voxel(2, 0, 3), voxel(2, 0, 4), voxel(2, 3, 8), voxel(2, 3, 9)];
  for (let i = 0; i < 3; i++) {
    blocks.push(voxel(2, i + 1, i + 5, "oak_stairs[facing=south,half=bottom,shape=straight]"));
    for (let y = 0; y <= i; y++) blocks.push(voxel(2, y, i + 5));
  }
  const rooms = [guide("ground", "room", box(2, 1, 3, 2, 3, 4)), guide("upper", "room", box(2, 4, 8, 2, 6, 9))];
  const fixture = input(blocks, { interior: layout({ entry: p(2, 1, 3),
    guides: [...rooms, guide("stairs", "stair", box(2, 1, 5, 2, 6, 7))], portals: [
      { portalId: "step-start", from: "ground", to: "stairs", position: p(2, 1, 5), facing: "+z" },
      { portalId: "step-end", from: "stairs", to: "upper", position: p(2, 4, 7), facing: "+z" },
    ] }) });
  const report = inspectWorkflowCandidate(fixture);
  for (const rule of ["door_clearance", "stair_headroom", "circulation_reachability"]) assert.deepEqual(select(report, rule), []);
});

test("outside flood returns the unplanned roof entry path and masks the authorized doorway", () => {
  const blocks = [];
  const hole = p(5, 5, 5);
  for (let x = 3; x <= 8; x++) for (let y = 0; y <= 5; y++) for (let z = 3; z <= 8; z++) {
    if (x === 3 && z === 5 && [1, 2].includes(y) || x === hole.x && y === hole.y && z === hole.z) continue;
    if (x === 3 || x === 8 || y === 0 || y === 5 || z === 3 || z === 8) blocks.push(voxel(x, y, z, x === 8 ? "glass" : "stone"));
  }
  const ownership = owned("roof", "roof", voxel(5, 5, 4));
  const room = guide("room", "room", box(4, 1, 4, 7, 4, 7), "ground");
  const spec = macro([guide("mass", "mass", box(3, 0, 3, 8, 5, 8)), guide("roof", "roof", box(3, 5, 3, 8, 5, 8))],
    [{ storeyId: "ground", floor: box(3, 0, 3, 8, 0, 8), surfaceY: 1, nextFloorBottomY: 5 }]);
  const permit = { apertureId: "entry", hostPartId: "wall", purpose: "doorway", baseMarker: "base", boxes: [box(3, 1, 5, 3, 2, 5)] };
  const fixture = input(blocks, { candidate: { candidateId: "sealed", nodeId: "build.shell", ownership: [ownership] }, macro: spec,
    interior: layout({ guides: [room], permits: [permit] }) });
  assert.deepEqual(select(inspectWorkflowCandidate(fixture), "enclosure_seal"), []);
  const enabled = { ...fixture, inspection: { rules: { enclosure_seal: "error" } } };
  const [leak, ...other] = select(inspectWorkflowCandidate(enabled), "enclosure_seal");
  assert.deepEqual(other, []);
  assert.deepEqual(leak.bounds, box(5, 5, 5));
  assert.deepEqual(leak.positions[0], hole);
  assert.ok(leak.positions.some(point => point.y <= 2));
  assert.equal(leak.partId, "roof");
  assert.equal(leak.repairNode, "build.shell");
  const repaired = { ...enabled, changes: [voxel(5, 5, 5)] };
  assert.deepEqual(select(inspectWorkflowCandidate(repaired), "enclosure_seal"), []);
  const [unapproved] = select(inspectWorkflowCandidate({ ...repaired, interior: layout({ guides: [room], permits: [{ ...permit, baseMarker: "stale" }] }) }), "enclosure_seal");
  assert.equal(unapproved.positions[0].x, 3);
  assert.deepEqual(select(inspectWorkflowCandidate({ ...enabled, exemptions: { openAirGuideIds: ["room"] } }), "enclosure_seal"), []);
  for (const openingIntent of ["open_gallery", "balcony", "courtyard"]) {
    const open = { ...enabled, interior: layout({ guides: [{ ...room, openingIntent }], permits: [permit] }) };
    assert.deepEqual(select(inspectWorkflowCandidate(open), "enclosure_seal"), [], openingIntent);
    const annex = { ...guide("annex", "room", box(hole.x, hole.y, hole.z)), openingIntent };
    const adjoining = { ...enabled, interior: layout({ guides: [room, annex], permits: [permit] }) };
    assert.deepEqual(select(inspectWorkflowCandidate(adjoining), "enclosure_seal"), [], openingIntent);
    const [otherLeak] = select(inspectWorkflowCandidate({ ...adjoining, changes: [voxel(6, 5, 5, "air")] }), "enclosure_seal");
    assert.deepEqual(otherLeak.positions[0], p(6, 5, 5));
  }
});

test("opt-in integer flood covers a large envelope beyond the old fixed visit limit", () => {
  const size = {width: 80, height: 80, length: 80};
  const spec = macro([guide("hall", "mass", box(1, 1, 1, 78, 78, 78))]);
  const fixture = input([], {size, macro: spec, inspection: {rules: {enclosure_seal: "error"}}});
  const report = inspectWorkflowCandidate(fixture);
  assert.equal(report.coverage.complete, true);
  assert.ok(report.coverage.visited > 2_000_000);
  assert.equal(select(report, "enclosure_seal").length, 1);
});

test("strict enclosure repair checks the occupied leak or its unique solid neighbor inside the named guide", () => {
  const leak = p(3, 1, 3);
  const slab = voxel(3, 1, 3, "stone_slab[type=bottom]");
  const neighbor = voxel(4, 1, 3);
  const guides = [guide("mass", "mass", box(3, 1, 3)), guide("shell", "shell", box(3, 1, 3, 4, 1, 3))];
  const spec = macro(guides);
  const rule = "enclosure_seal";
  const shell = block => owned("shell-part", "shell", block);
  const direct = strictInspection([slab], spec, [shell(slab)], rule);
  assert.deepEqual(direct.issue.positions[0], leak);
  assert.deepEqual(direct.issue.repairPositions, [leak]);
  assert.deepEqual(direct.repair().partIds, ["shell-part"]);
  assert.deepEqual(direct.repair({ ...direct.issue, repairPositions: undefined }).partIds, ["shell-part"]);

  const adjacent = strictInspection([neighbor], spec, [shell(neighbor)], rule);
  assert.deepEqual(adjacent.issue.positions[0], leak);
  assert.deepEqual(adjacent.issue.repairPositions, [p(4, 1, 3)]);
  assert.deepEqual(adjacent.repair().partIds, ["shell-part"]);
  assert.equal(adjacent.repair({ ...adjacent.issue, repairPositions: undefined }).partIds, undefined);
  assert.equal(adjacent.repair({ ...adjacent.issue, bounds: box(4, 1, 3) }).partIds, undefined);
  assert.equal(adjacent.repair({ ...adjacent.issue, positions: undefined }).partIds, undefined);
  assert.deepEqual(inspectionRepairFingerprint([adjacent.issue]),
    inspectionRepairFingerprint([{ ...adjacent.issue, positions: [leak, p(3, 2, 3)] }]));

  const ambiguous = strictInspection([neighbor, voxel(3, 0, 3)], spec, [shell(neighbor)], rule);
  assert.equal(ambiguous.issue.partId, "shell-part");
  assert.deepEqual(ambiguous.issue.repairPositions, []);
  assert.equal(ambiguous.repair().partIds, undefined);
  const bareLeak = strictInspection([slab, neighbor], spec, [shell(neighbor)], rule);
  assert.equal(bareLeak.repair().partIds, undefined);
  const outsideGuide = strictInspection([neighbor], macro([guides[0], guide("shell", "shell", box(4, 1, 3))]), [shell(neighbor)], rule);
  assert.deepEqual(outsideGuide.issue.repairPositions, [p(4, 1, 3)]);
  assert.equal(outsideGuide.repair().partIds, undefined);
});

test("facade reflects stairs, ignores empty pairs and compares material roles", () => {
  const left = voxel(2, 1, 2, "oak_stairs[facing=north,half=bottom,shape=inner_left]"),
    right = voxel(6, 1, 2, "oak_stairs[shape=inner_right,half=bottom,facing=north]");
  const blocks = [left, right, voxel(3, 2, 2), voxel(5, 2, 2, "andesite"), voxel(4, 0, 2), voxel(8, 1, 2)];
  const fixture = input(blocks, { macro: macro([guide("front", "shell", box(2, 0, 2, 6, 2, 2)), guide("asymmetric", "shell", box(8, 0, 2, 10, 2, 2))], [],
    [{ guideId: "front", axis: "x", stride: 2, postWidth: 1, symmetryIntent: true },
      { guideId: "asymmetric", axis: "x", stride: 2, postWidth: 1, exempt: true, symmetryIntent: true }]),
    inspection: { rules: { facade_symmetry: "warning" } },
    palette: { catalogHash: "catalog", roles: [{ roleId: "@wall", state: "minecraft:stone", forms: { block: "minecraft:andesite" }, writable: true }] } });
  assert.deepEqual(select(inspectWorkflowCandidate(fixture), "facade_symmetry"), []);
  const changes = [voxel(6, 1, 2, "oak_stairs[shape=inner_left,half=bottom,facing=north]")];
  const [failure] = select(inspectWorkflowCandidate({ ...fixture, changes }), "facade_symmetry");
  assert.equal(failure.observed, 2 / 3);
  assert.equal(failure.expected, 1);
  assert.equal(failure.repairNode, "build.shell");
  assert.deepEqual(failure.positions, [p(2, 1, 2), p(6, 1, 2)]);
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, changes, inspection: undefined }), "facade_symmetry"), []);
  const noIntent = { ...fixture.macro, bays: fixture.macro.bays.map(bay => ({ ...bay, symmetryIntent: undefined })) };
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, changes, macro: noIntent }), "facade_symmetry"), []);
  assert.equal(validateMacroSpatialSpec({ ...fixture.macro, eaveY: undefined }, fixture.size).bays[0].symmetryIntent, true);
});

test("strict hard facade repair binds a complete mirrored sample to one editable owner", () => {
  const spec = macro([{ ...guide("front", "shell", box(2, 1, 2, 6, 1, 2)), symmetryIntent: true }]);
  const left = voxel(2, 1, 2), right = voxel(6, 1, 2, "andesite");
  const leftOwner = owned("facade", "front", left), rightOwner = owned("other", "front", right);
  const together = { ...leftOwner, spans: [...leftOwner.spans, ...rightOwner.spans] };
  const rule = "facade_symmetry";
  const exact = strictInspection([left, right], spec, [together], rule);
  assert.equal(exact.issue.severity, "error");
  assert.deepEqual(exact.issue.repairPositions, exact.issue.positions);
  assert.deepEqual(exact.repair().partIds, ["facade"]);
  assert.deepEqual(exact.repair({ ...exact.issue, repairPositions: undefined }).partIds, ["facade"]);
  const missingSide = strictInspection([left], spec, [leftOwner], rule);
  assert.deepEqual(missingSide.issue.repairPositions, [p(2, 1, 2)]);
  assert.deepEqual(missingSide.repair().partIds, ["facade"]);
  assert.equal(missingSide.repair({ ...missingSide.issue, repairPositions: undefined }).partIds, undefined);

  const warning = strictInspection([left, right], spec, [together], rule, "warning");
  assert.equal(warning.repair(), undefined);
  for (const owners of [[leftOwner, rightOwner], [leftOwner]]) {
    const ambiguous = strictInspection([left, right], spec, owners, rule);
    assert.deepEqual(ambiguous.issue.repairPositions, []);
    assert.equal(ambiguous.repair().partIds, undefined);
  }

  const many = Array.from({ length: 12 }, (_, y) => Array.from({ length: 6 }, (_, x) => voxel(x + 1, y, 2))).flat();
  const broad = macro([{ ...guide("front", "shell", box(1, 0, 2, 12, 11, 2)), symmetryIntent: true }]);
  const aggregate = { ...leftOwner, spans: many.flatMap(block => owned("facade", "front", block).spans) };
  const truncated = strictInspection(many, broad, [aggregate], rule);
  assert.equal(truncated.issue.positions.length, 128);
  assert.deepEqual(truncated.issue.repairPositions, []);
  assert.equal(truncated.repair().partIds, undefined);
});

test("even-width facade reflects door facing and hinge on the Z axis", () => {
  const blocks = ["lower", "upper"].flatMap((half, offset) => [
    voxel(4, 1 + offset, 2, `oak_door[facing=north,half=${half},hinge=left,open=true]`),
    voxel(4, 1 + offset, 5, `oak_door[facing=south,half=${half},hinge=right,open=true]`),
  ]);
  const facade = { ...macro([{ ...guide("east", "shell", box(4, 1, 2, 4, 2, 5)), symmetryIntent: true }]), bays: undefined, front: "+x" };
  const fixture = input(blocks, { macro: facade, inspection: { rules: { facade_symmetry: "error" } } });
  assert.deepEqual(select(inspectWorkflowCandidate(fixture), "facade_symmetry"), []);
  const changes = blocks.filter(block => block.z === 5).map(block => ({ ...block, state: block.state.replace("hinge=right", "hinge=left") }));
  const [issue] = select(inspectWorkflowCandidate({ ...fixture, changes }), "facade_symmetry");
  assert.equal(issue.observed, 0);
  assert.equal(issue.severity, "error");
  assert.deepEqual(issue.bounds, box(4, 1, 2, 4, 2, 5));
});

test("a single entry traversal reaches rooms, portals and upper floor via real stair treads, and identifies a blocked room", () => {
  const blocks = [voxel(1, 0, 3), voxel(2, 0, 3), voxel(3, 1, 3, "oak_stairs[facing=east,half=bottom,shape=straight]"),
    ...[4, 5, 6, 7, 8, 9].map(x => voxel(x, 1, 3)), ...[2, 3, 4, 5].map(y => voxel(7, y, 3))];
  const rooms = [guide("entry-room", "room", box(1, 1, 3, 2, 3, 3), "ground"), guide("upper-room", "room", box(4, 2, 3, 6, 4, 3), "upper"),
    guide("blocked-room", "room", box(8, 2, 3, 9, 4, 3), "upper")];
  const fixture = input(blocks, { macro: macro([], [{ storeyId: "ground", floor: box(1, 0, 3, 2, 0, 3), surfaceY: 1, nextFloorBottomY: 6 },
    { storeyId: "upper", floor: box(4, 1, 3, 9, 1, 3), surfaceY: 2, nextFloorBottomY: 6 }]),
    interior: layout({ entry: p(1, 1, 3), guides: [...rooms, guide("stairs", "stair", box(3, 1, 3))],
      portals: [{ portalId: "upper-portal", from: "entry-room", to: "upper-room", position: p(5, 2, 3), facing: "+x" }] }) });
  const reach = select(inspectWorkflowCandidate(fixture), "circulation_reachability");
  assert.equal(reach.length, 1);
  assert.equal(reach[0].severity, "warning");
  assert.match(reach[0].message, /blocked-room/);
  assert.equal(reach[0].repairNode, "build.interior");
  assert.deepEqual(reach[0].positions, [p(9, 2, 3)]);
  assert.deepEqual(select(inspectWorkflowCandidate({ ...fixture, changes: [2, 3, 4, 5].map(y => voxel(7, y, 3, "air")) }), "circulation_reachability"), []);
});

test("shared work budget marks pending rules unknown, and exhausted results cannot look complete", () => {
  const fixture = input([voxel(1, 0, 1), voxel(3, 4, 3)], { maxVisits: 1 });
  const enabled = inspectionRules.filter(rule => defaultInspectionLevels[rule] !== "off");
  const report = inspectWorkflowCandidate(fixture);
  assert.deepEqual(report.coverage, { visited: 0, complete: false });
  assert.deepEqual(report.issues.map(issue => issue.rule), enabled);
  assert.ok(report.issues.every(issue => issue.severity === "unknown"));
  assert.deepEqual(report.views, []);
  const mid = inspectWorkflowCandidate({ ...fixture, maxVisits: 6, changes: [voxel(4, 4, 3, "oak_door[half=lower]")] });
  assert.equal(mid.coverage.visited, 6);
  assert.equal(mid.coverage.complete, false);
  assert.deepEqual(mid.issues.map(issue => issue.rule), enabled);
  assert.equal(mid.issues[0].severity, "error");
  assert.ok(mid.issues.slice(1).every(issue => issue.severity === "unknown"));
});

test("scene-derived work budgets grow with the snapshot and typical circulation stays in the tens of thousands", () => {
  const size = { width: 48, length: 47, height: 35 };
  const blocks = [];
  for (let x = 0; x < size.width; x++) for (let z = 0; z < size.length; z++) blocks.push(voxel(x, 0, z));
  const fixture = input(blocks, { size, interior: layout({ guides: [guide("room", "room", box(36, 1, 30, 43, 4, 39))] }) });
  const report = inspectWorkflowCandidate(fixture);
  assert.deepEqual(report.issues, []);
  assert.equal(report.coverage.complete, true);
  assert.ok(report.coverage.visited > 10_000 && report.coverage.visited < 100_000, report.coverage.visited);
  assert.ok(workflowVisitLimit(fixture) > workflowVisitLimit(input([], { size })));
  assert.equal(workflowVisitLimit({ ...fixture, maxVisits: 5_000_000 }), 5_000_000);
  const sparse = input([voxel(0, 0, 0), voxel(100, 100, 100)], { size: { width: 2 ** 29, height: 2 ** 29, length: 2 ** 29 } });
  assert.equal(inspectWorkflowCandidate(sparse).counts.floating_clusters, 1);
  const oversized = input(Array(1_000_001).fill(voxel(0, 0, 0)));
  const limited = inspectWorkflowCandidate(oversized);
  assert.deepEqual(limited.coverage, { complete: false, visited: 0 });
  assert.match(limited.issues[0].message, /memory limit/);
});

test("inspection cache respects toggled rules and severity overrides", () => {
  const fixture = input([voxel(2, 1, 2)], {
    macro: macro([{ ...guide("facade", "shell", box(2, 1, 2, 4, 1, 2)), symmetryIntent: true }]),
    inspection: { rules: { facade_symmetry: "warning", floating_clusters: "off" } },
  });
  let cache;
  const first = inspectWorkflowCandidate(fixture, { saveCache: value => { cache = value; } });
  assert.equal(first.issues[0].severity, "warning");
  assert.ok(cache.regions.some(region => region.id === "facade"));
  const changed = { ...fixture, inspection: { rules: { facade_symmetry: "error", floating_clusters: "off" } } };
  assert.equal(inspectWorkflowCandidate(changed, { previous: cache, saveCache() {} }).issues[0].severity, "error");
  assert.deepEqual(inspectWorkflowCandidate({ ...changed, inspection: { rules: { floating_clusters: "off" } } },
    { previous: cache, saveCache() {} }).issues, []);
});

test("bounded issue output retains total counts and marks truncated evidence incomplete", () => {
  const blocks = Array.from({ length: 513 }, (_, index) => voxel(index * 2, 2, 0));
  const report = inspectWorkflowCandidate(input(blocks, { size: { width: 1026, height: 4, length: 1 } }));
  assert.equal(report.counts.floating_clusters, 513);
  assert.equal(report.issues.length, 512);
  assert.equal(report.coverage.complete, false);
});

class WorkerBridge {
  static disposed = 0;
  constructor(url) {
    this.thread = new NodeWorker(`
      const { parentPort, workerData } = require('node:worker_threads');
      globalThis.postMessage = data => parentPort.postMessage(data);
      import(workerData).then(() => parentPort.on('message', data => globalThis.onmessage({ data })));
    `, { eval: true, workerData: url.href });
    this.thread.on("message", data => this.onmessage?.({ data }));
    this.thread.on("error", error => this.onerror?.(error));
  }
  postMessage(data) { this.thread.postMessage(data); }
  terminate() { WorkerBridge.disposed++; return this.thread.terminate(); }
}

test("Worker returns the synchronous report, terminates cancelled jobs, and enforces its deadline", async () => {
  const original = globalThis.Worker;
  globalThis.Worker = WorkerBridge;
  try {
    const fixture = input([voxel(3, 4, 3)]);
    assert.deepEqual(await inspectWorkflowCandidateInWorker(fixture), inspectWorkflowCandidate(fixture));
    const controller = new AbortController();
    const pending = inspectWorkflowCandidateInWorker(fixture, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    assert.throws(() => inspectWorkflowCandidate(fixture, { signal: controller.signal }), { name: "AbortError" });
    await assert.rejects(inspectWorkflowCandidateInWorker(fixture, { timeoutMs: 1 }), { name: "TimeoutError" });
    assert.deepEqual(await inspectWorkflowCandidateInWorker({ ...fixture, maxVisits: 0 }), inspectWorkflowCandidate({ ...fixture, maxVisits: 0 }));
    assert.equal(WorkerBridge.disposed, 3);
  } finally {
    if (original === undefined) delete globalThis.Worker;
    else globalThis.Worker = original;
  }
});

const declaration = (entry, ...targets) => ({
  kind: "walkable", entry, targets: targets.map(([id, feet]) => ({ id, name: id, feet })),
});
const inspectWalk = (fixture, properties = {}) => inspectWorkflowCandidate({ ...fixture, ...properties });
const statuses = report => report.assessment.targets.map(target => target.status);

test("the structural one-stone report gives six explicit denominators and keeps unassessed rules out of issues", () => {
  const fixture = input([voxel(0, 0, 0)], { inspection: { rules: { facade_symmetry: "warning", enclosure_seal: "error" } } });
  const report = inspectWorkflowCandidate(fixture);
  const count = (status, tested, eligible, reason) => ({ status, tested, eligible, ...(reason && { reason }) });
  assert.deepEqual(report.assessment, { source: "candidate", model: "grounded_static_v1", delivery: "structure",
    targets: [], total: 0, reached: 0, rules: {
      floating_clusters: count("checked", 1, 1), door_clearance: count("not_applicable", 0, 0),
      stair_headroom: count("missing_input", 0, 0, "no_stair_guide"), enclosure_seal: count("missing_input", 0, 0, "no_envelope"),
      facade_symmetry: count("missing_input", 0, 0, "no_macro"), circulation_reachability: count("missing_input", 0, 0, "no_interior"),
    } });
  assert.deepEqual(report.issues, []);
  const bare = inspectWalk(fixture, { interior: layout() }).assessment.rules;
  assert.equal(bare.circulation_reachability.reason, "no_targets");
});

test("rule denominators count occupied cells, door lanes, traffic treads, protected seeds, mirror pairs and plan.rooms goals", () => {
  const door = ["lower", "upper"].map((half, i) => voxel(3, 1 + i, 4, `oak_door[half=${half},facing=east]`));
  const blocks = [...door, voxel(1, 0, 2), voxel(3, 0, 2), voxel(5, 1, 3, "oak_stairs[facing=east]"), voxel(6, 1, 3)];
  const rooms = [guide("room1", "room", box(1, 1, 2)), guide("room2", "room", box(3, 1, 2))];
  const fixture = input(blocks, { macro: macro([{ ...guide("front", "shell", box(1, 0, 2, 3, 0, 2)), symmetryIntent: true }]),
    interior: layout({ entry: p(1, 1, 2), guides: [...rooms, guide("treads", "stair", box(5, 1, 3))] }),
    inspection: { rules: { enclosure_seal: "warning", facade_symmetry: "warning" } } });
  let cache;
  const inspect = () => inspectWorkflowCandidate(fixture, { previous: cache, saveCache: value => { cache = value; } });
  for (const result of [inspect(), inspect()]) {
    assert.deepEqual(Object.fromEntries(Object.entries(result.assessment.rules).map(([id, r]) => [id, [r.status, r.tested, r.eligible]])),
      Object.fromEntries(inspectionRules.map((id, i) => [id, ["checked", [6, 1, 1, 2, 1, 2][i], [6, 1, 1, 2, 1, 2][i]]])));
    assert.equal(result.assessment.total, 0);
  }
});

test("the same named study and attic go from 2/2 to 1/2 and back after a single owned beam repair", async t => {
  const blocks = [voxel(2, 0, 3), voxel(2, 0, 4), voxel(2, 3, 8), voxel(2, 3, 9)];
  for (let i = 0; i < 3; i++) {
    blocks.push(voxel(2, i + 1, i + 5, "oak_stairs[facing=south,half=bottom,shape=straight]"));
    for (let y = 0; y <= i; y++) blocks.push(voxel(2, y, i + 5));
  }
  const beam = voxel(2, 4, 6);
  const fixture = input(blocks, { candidate: { nodeId: "build.shell", candidateId: "house", ownership: [owned("beam", "roof", beam)] },
    delivery: declaration([2, 1, 3], ["Study", [2, 1, 4]], ["Attic", [2, 4, 9]]) });
  const original = globalThis.Worker;
  globalThis.Worker = WorkerBridge;
  t.after(() => original ? globalThis.Worker = original : delete globalThis.Worker);
  for (const [changes, expected] of [[[], ["reached", "reached"]], [[beam], ["reached", "blocked"]],
    [[beam, voxel(2, 4, 6, "air")], ["reached", "reached"]]]) {
    const current = { ...fixture, changes };
    const report = inspectWorkflowCandidate(current);
    assert.deepEqual(await inspectWorkflowCandidateInWorker(current), report);
    assert.deepEqual(statuses(report), expected);
    assert.deepEqual(report.assessment.targets.map(target => target.feet), fixture.delivery.targets.map(target => target.feet));
    assert.equal(report.assessment.reached, expected.filter(status => status === "reached").length);
    assert.deepEqual(report.assessment.rules.circulation_reachability, { status: "checked", tested: 2, eligible: 2 });
  }
});

test("named foot cells accept a bottom slab and never snap across a hole, a wall, a ceiling, or another storey", () => {
  const route = [0, 1, 2, 3].map(x => voxel(x, 0, 0));
  const fixture = input(route, { delivery: declaration([0, 1, 0], ["End", [3, 1, 0]]) });
  const expect = (changes, expected) => assert.deepEqual(statuses(inspectWalk(fixture, { changes })), [expected]);
  expect([voxel(3, 1, 0, "stone_slab[type=bottom]")], "reached");
  expect([voxel(3, 0, 0, "air")], "blocked");
  expect([voxel(3, 1, 0)], "blocked");
  expect([voxel(3, 2, 0)], "blocked");
  expect([voxel(2, 0, 0, "air"), voxel(2, 3, 0)], "blocked");
  expect([voxel(2, 1, 0), voxel(2, 2, 0), voxel(2, 3, 0)], "blocked");
  const blockedEntry = inspectWalk(fixture, { changes: [voxel(0, 1, 0)] });
  assert.equal(blockedEntry.assessment.targets[0].reason, "no_entry_stance");
  assert.equal(select(blockedEntry, "circulation_reachability")[0].repairNode, "build.shell");
  assert.equal(inspectWalk(fixture, { source: "scene" }).assessment.source, "scene");
});

test("named routes use paired wooden doors, iron door state and report a missing half", () => {
  const fixture = input([0, 1, 2].map(x => voxel(x, 0, 0)), { delivery: declaration([0, 1, 0], ["Study", [2, 1, 0]]) });
  const halves = (material, open) => ["lower", "upper"].map((half, i) => voxel(1, i + 1, 0,
    `${material}_door[half=${half},facing=east,hinge=left,open=${open}]`));
  for (const [changes, status] of [[halves("oak", false), "reached"], [halves("iron", false), "blocked"],
    [halves("iron", true), "reached"], [halves("oak", false).slice(0, 1), "blocked"]]) {
    const report = inspectWalk(fixture, { changes });
    assert.deepEqual(statuses(report), [status]);
    assert.deepEqual(report.assessment.rules.door_clearance, { status: "checked", eligible: 1, tested: 1 });
    assert.equal(report.counts.door_clearance, Number(changes.length === 1));
  }
});

const proxy = (id, heights) => new Map([[id, { variants: [{ conditions: [], choice: { x: 0, y: 0,
  model: { elements: heights.map(height => ({ min: [0, 0, 0], max: [16, height, 16], faces: [] })) } } }] }]]);

test("only a route that depends on approximate collision becomes unknown, and a longer definite detour wins", () => {
  const foundation = [0, 1, 2, 3, 4, 5, 6].map(x => voxel(x, 0, 0));
  const delivery = declaration([0, 1, 0], ["Study", [1, 1, 0]], ["Attic", [3, 1, 0]], ["Vault", [6, 1, 0]]);
  for (const [state, previews] of [["create:elevator_pulley", undefined], ["sample:platform", proxy("sample:platform", [8])],
    ["minecraft:unmodeled_mechanism", undefined]]) {
    const fixture = input([...foundation, voxel(2, 1, 0, state), voxel(5, 1, 0), voxel(5, 2, 0)], { delivery, previews });
    const report = inspectWalk(fixture);
    assert.deepEqual(statuses(report), ["reached", "unknown", "blocked"]);
    assert.equal(report.assessment.targets[1].reason, "approximate_geometry");
    assert.equal(report.coverage.complete, true);
    assert.deepEqual(statuses(inspectWalk(fixture, { changes: [1, 2, 3].map(x => voxel(x, 0, 1)) })), ["reached", "reached", "blocked"]);
    assert.deepEqual(statuses(inspectWalk(fixture, { changes: [voxel(2, 1, 0, "air"), voxel(8, 1, 0, state)] })), ["reached", "reached", "blocked"]);
  }
});

test("disabled traversal, zero visits, interrupted BFS and exhausted queues preserve target identity and unknowns", () => {
  const length = 110;
  const blocks = Array.from({ length }, (_, x) => voxel(x, 0, 0));
  const delivery = declaration([0, 1, 0], ["Nearby", [1, 1, 0]], ["Far", [length - 1, 1, 0]]);
  const fixture = input(blocks, { size: { width: length, length: 1, height: 4 }, delivery });
  const off = inspectWalk(fixture, { inspection: { rules: { circulation_reachability: "off" } } });
  assert.deepEqual(off.assessment.rules.circulation_reachability, { status: "off", tested: 0, eligible: 2 });
  for (const [maxVisits, expected] of [[0, ["unknown", "unknown"]], [500, ["reached", "unknown"]]]) {
    const report = inspectWalk(fixture, { maxVisits });
    assert.deepEqual(statuses(report), expected);
    assert.equal(report.assessment.rules.circulation_reachability.status, "unknown");
    assert.deepEqual(report.coverage, { complete: false, visited: maxVisits });
  }
  assert.ok(workflowVisitLimit(fixture) > workflowVisitLimit({ ...fixture, delivery: undefined }));
  const layers = "sample:layers";
  const dense = inspectWalk(fixture, { maxVisits: 5_000_000, blocks: blocks.map(b => ({ ...b, state: layers })),
    previews: proxy(layers, Array.from({ length: 12 }, (_, i) => i + 5)) });
  assert.equal(dense.coverage.complete, false);
  assert.match(dense.assessment.rules.circulation_reachability.reason, /search memory limit/);
  assert.equal(dense.assessment.targets[1].status, "unknown");
});

test("a mixed inspection searches from the approved entry and retains plan.rooms room, portal, storey and entry probes", () => {
  const delivery = declaration([0, 1, 0], ["Study", [1, 1, 0]]);
  const room = guide("suite", "room", box(4, 1, 0, 5, 3, 0));
  const portal = { portalId: "suite-door", from: "hall", to: "suite", position: p(4, 1, 0), facing: "+x" };
  const storey = { storeyId: "first", floor: box(4, 0, 0, 5, 0, 0), surfaceY: 1, nextFloorBottomY: 4 };
  const fixture = input([0, 1, 4, 5].map(x => voxel(x, 0, 0)), { delivery,
    macro: macro([], [storey]), interior: layout({ entry: p(5, 1, 0), guides: [room], portals: [portal] }) });
  const report = inspectWalk(fixture);
  assert.deepEqual(statuses(report), ["reached"]);
  assert.deepEqual(report.assessment.entry, delivery.entry);
  assert.deepEqual(report.assessment.rules.circulation_reachability, { status: "checked", tested: 5, eligible: 5 });
  assert.deepEqual(select(report, "circulation_reachability").map(issue => issue.message), [
    "No walkable path from the entry to room suite.", "No walkable path from the entry to portal suite-door.",
    "No walkable path from the entry to floor first.", "No walkable path from the entry to layout entry.",
  ]);
  assert.equal(inspectWalk(fixture, { changes: [voxel(2, 0, 0), voxel(3, 0, 0)] }).counts.circulation_reachability, 0);
});

test("plan.rooms measures uncertainty on its own route and keeps a definite declared destination distinct", () => {
  const fixture = input([...Array.from({ length: 5 }, (_, x) => voxel(x, 0, 0)), voxel(2, 1, 0, "sample:mechanism")],
    { interior: layout({ entry: p(0, 1, 0), guides: [guide("far", "room", box(4, 1, 0))] }) });
  const automatic = inspectWalk(fixture);
  assert.equal(automatic.assessment.rules.circulation_reachability.status, "unknown");
  const delivery = declaration([0, 1, 0], ["Study", [1, 1, 0]]);
  const mixed = inspectWalk(fixture, { delivery });
  assert.deepEqual(statuses(mixed), ["reached"]);
  assert.deepEqual(mixed.assessment.rules.circulation_reachability,
    { status: "unknown", reason: "approximate_geometry", tested: 2, eligible: 2 });
  assert.deepEqual(evaluateInspection({ ...mixed, delivery }), { eligible: true, reasons: [], walkStatus: "passed" });
  const required = evaluateInspection({ ...mixed, delivery }, { rules: { circulation_reachability: "error" } });
  assert.deepEqual(required.reasons, ["required_unknown"]);
});

test("a blocked foot cell names the measured overhead owner and never blames an unsupported decoration", () => {
  const floor = [0, 1, 2].map(x => voxel(x, 0, 0)), beam = voxel(2, 2, 0);
  const fixture = input([...floor, beam], { delivery: declaration([0, 1, 0], ["End", [2, 1, 0]]),
    candidate: { nodeId: "build.shell", candidateId: "blocked", ownership: [owned("beam", "roof", beam)] } });
  const [blocked] = inspectWalk(fixture).assessment.targets;
  assert.deepEqual(blocked.blockingPartIds, ["beam"]);
  const torch = voxel(2, 1, 0, "torch");
  const [missingFloor] = inspectWalk(fixture, { blocks: [floor[0], floor[1], torch], candidate: { ...fixture.candidate,
    ownership: [owned("light", "interior", torch)] } }).assessment.targets;
  assert.equal(missingFloor.status, "blocked");
  assert.equal(missingFloor.blockingPartIds, undefined);
});

test("local rule cache keys bind the frozen delivery, snapshot, policy and resource identity", () => {
  const floor = [0, 1, 2].map(x => voxel(x, 0, 0));
  const fixture = input(floor, { candidate: { candidateId: "candidate", projectId: "project", ownership: [], nodeId: "build.shell" },
    delivery: declaration([0, 1, 0], ["Study", [2, 1, 0]]), resourceFingerprint: "v1",
    snapshot: { source: "candidate", candidateId: "candidate", baseMarker: "base", baseGeneration: 1 },
    macro: macro([{ ...guide("floor", "shell", box(0, 0, 0, 2, 0, 0)), symmetryIntent: true }]),
    inspection: { rules: { facade_symmetry: "warning" } } });
  let cache;
  const run = (properties, previous) => inspectWorkflowCandidate({ ...fixture, ...properties },
    { previous, saveCache: next => { cache = next; } });
  run({});
  const first = cache;
  run({}, first);
  assert.equal(cache.regions[0], first.regions[0]);
  const facade = value => value.regions.find(region => region.id === "facade");
  for (const changed of [{ delivery: declaration([1, 1, 0], ["Study", [2, 1, 0]]) },
    { delivery: declaration([0, 1, 0], ["Study", [1, 1, 0]]) }, { candidate: { ...fixture.candidate, candidateId: "next" } },
    { snapshot: { ...fixture.snapshot, baseGeneration: 2 } }, { inspection: { rules: { facade_symmetry: "error" } } },
    { resourceFingerprint: "v2" }, { source: "scene", snapshot: { source: "scene", projectId: "project", revision: 1, marker: "base" } }]) {
    const replay = run(changed, first);
    assert.notEqual(facade(cache), facade(first));
    assert.deepEqual(replay.assessment, inspectWalk(fixture, changed).assessment);
  }
  assert.deepEqual(statuses(run({ changes: [voxel(1, 1, 0), voxel(1, 2, 0)] }, first)), ["blocked"]);
});

test("an accessible vertical pulley leaves the upper landing unknown while a sealed shaft stays blocked", () => {
  const floor = [0, 1, 2].map(x => voxel(x, 0, 0));
  const upper = [2, 3, 4].map(x => voxel(x, 4, 0));
  const fixture = input([...floor, ...upper, voxel(1, 7, 0, "create:elevator_pulley")], {
    delivery: declaration([0, 1, 0], ["Entry hall", [2, 1, 0]], ["Upper landing", [4, 5, 0]]) });
  assert.deepEqual(statuses(inspectWalk(fixture)), ["reached", "unknown"]);
  assert.deepEqual(statuses(inspectWalk(fixture, { changes: [voxel(1, 3, 0)] })), ["reached", "blocked"]);
  assert.deepEqual(statuses(inspectWalk(fixture, { changes: [voxel(1, 7, 0, "air")] })), ["reached", "blocked"]);
});

test("a vanilla slab retains its modeled standing surface with a custom resource-pack preview", () => {
  const blocks = [voxel(0, 0, 0), voxel(1, 0, 0), voxel(1, 1, 0, "stone_slab[type=bottom]")];
  const fixture = input(blocks, { delivery: declaration([0, 1, 0], ["Desk", [1, 1, 0]]) });
  assert.deepEqual(statuses(inspectWalk(fixture, { previews: proxy("minecraft:stone_slab", [16]) })), ["reached"]);
});

test("inspection routes reports, repair issues and views through supplied instance IDs", () => {
  const opening = box(2, 0, 4);
  const scenario = input([voxel(2, 0, 4)], {
    nodeId: "review.finish", phase: "whole", repair: { build: "build.whole", layout: "plan.rooms" },
    reservedOpenings: [opening], inspection: { rules: { door_clearance: "error" } },
  });
  const report = inspectWorkflowCandidate(scenario);
  assert.equal(report.nodeId, "review.finish");
  assert.equal(select(report, "door_clearance")[0].repairNode, "build.whole");
  assert.ok(report.views.length > 0 && report.views.every(view => view.viewId.includes(":review.finish:")));
  const incomplete = inspectWorkflowCandidate({ ...scenario, maxVisits: 0 });
  assert.ok(incomplete.issues.length > 0 && incomplete.issues.every(issue => issue.repairNode === "build.whole"));
});

test("scene assessment rejects published row or span overflow before fetching voxels and still measures admitted inputs", async () => {
  const fixture = input([]);
  const forbid = () => assert.fail("oversized scene requested voxels");
  const oversized = Object.defineProperty({ ...fixture }, "blocks", { get: forbid });
  const overRows = await inspectWorkflowCandidateInWorker(oversized, { baseRows: 1_000_001 });
  const overWithChanges = await inspectWorkflowCandidateInWorker(Object.defineProperty({ ...fixture, changes: [voxel(0, 0, 0)] },
    "blocks", { get: forbid }), { baseRows: 1_000_000 });
  const overSpans = await inspectWorkflowCandidateInWorker(Object.defineProperty({
    ...fixture, candidate: { ...fixture.candidate, ownership: [{ spans: { length: 1_000_001 } }] },
  }, "blocks", { get: forbid }), { baseRows: 1 });
  const understated = await inspectWorkflowCandidateInWorker({ ...fixture, blocks: { length: 1_000_001 } }, { baseRows: 0 });
  for (const report of [overRows, overWithChanges, overSpans, understated]) {
    assert.equal(report.coverage.complete, false);
    assert.equal(report.coverage.visited, 0);
    assert.match(report.issues[0].message, /memory limit/);
  }
});
