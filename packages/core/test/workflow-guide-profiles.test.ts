import assert from "node:assert/strict";
import { test } from "node:test";
import type { PartBox } from "../src/parts.ts";
import type { WorkflowGuide, WorkflowLoftSlice } from "../src/workflow.ts";
import { evaluateLoftSlice, loftFacePoint, loftHalfWidth, loftPointAt, readLocalLoftProfile, readLoftProfile, sampleLoftProfile } from "../src/workflowGuideProfiles.ts";
import { applyWorkflowGuidePatch, createWorkflowPlot, requiredMacroBounds, validateMacroSpatialSpec, workflowLayoutLines } from "../src/workflowPlanning.ts";
import { guardReplicationData } from "../src/workflowReplicationValidation.ts";
import { approveReplicationLayout, inspectReplicationBuildGeometry, inspectReplicationLayout, prepareReplicationEvidence,
  prepareReplicationLayout, replicationWaiverLayoutDigest } from "../src/workflowReplicationEvidence.ts";
import type { ReplicationChecklistItem } from "../src/workflowReplicationTypes.ts";

const point = (x: number, y: number, z: number) => ({ x, y, z });
const box = (x: number, y: number, z: number, X: number, Y: number, Z: number): PartBox =>
  ({ min: point(x, y, z), max: point(X, Y, Z) });
const size = { width: 41, height: 48, length: 41 };
const front = "-z" as const;
const envelope = box(10, 0, 10, 30, 47, 30);
const slices = (waist: number, yaw: number) => [
  { y: 0, rx: 10, rz: 6 }, { y: 24, rx: waist, rz: 3, yaw }, { y: 48, rx: 10, rz: 6, yaw: 2 * yaw },
];
const tower = (slices: WorkflowLoftSlice[], boxes = [envelope]): WorkflowGuide =>
  ({ guideId: "tower", name: "Tower", kind: "mass", boxes, loftProfile: { kind: "ellipse", slices } });
const layout = (...guides: WorkflowGuide[]) => ({ front, guides, storeys: [] });

test("shared loft reader resolves independent canonical defaults and preserves the generated plot", () => {
  const raw = tower(slices(6, 135));
  const macro = validateMacroSpatialSpec(layout(raw), size);
  const profile = macro.guides[0].loftProfile!;
  assert.deepEqual(profile.slices[0], { y: 0, cx: 20, cz: 20, rx: 10, rz: 6, yaw: 0 });
  const equivalent = tower(profile.slices.map(slice => ({ ...slice })));
  equivalent.loftProfile!.interpolation = "linear";
  assert.deepEqual(validateMacroSpatialSpec(layout(equivalent), size), macro);
  raw.loftProfile!.slices[0].rx = 2;
  assert.equal(profile.slices[0].rx, 10);
  assert.equal(evaluateLoftSlice(profile, -20).y, 0);
  assert.equal(evaluateLoftSlice(profile, 100).y, 48);
  assert.throws(() => evaluateLoftSlice(profile, Infinity), /range/);
  const mid = evaluateLoftSlice(profile, 12);
  assert.deepEqual(mid, { y: 12, cx: 20, cz: 20, rx: 8, rz: 4.5, yaw: 67.5 });
  assert.deepEqual(loftPointAt({ ...mid, yaw: 90 }, 360), { x: 20, y: 12, z: 28, nx: 0, nz: 1 });
  assert.equal(loftHalfWidth({ ...mid, yaw: 90 }, 90), 8);
  assert.deepEqual(loftFacePoint(point(20, 12, 28)), point(20.5, 12, 28.5));
  assert.equal(workflowLayoutLines(macro).every(line => line.kind === "loft_meridian"), true);
  assert.deepEqual(requiredMacroBounds(macro, { width: 1, height: 1, length: 1 }), { width: 31, height: 48, length: 31 });
  const storedPlot = createWorkflowPlot(size);
  assert.throws(() => createWorkflowPlot(size, { ...storedPlot, guides: [{ ...storedPlot.guides[0], loftProfile: profile }] }), /unchanged full plot/);
});

test("rejects strict schema, forbidden guide combinations and invalid queries", () => {
  const cases: [unknown, RegExp][] = [
    [{ other: true }, /unknown field/], [{ interpolation: "smooth" }, /expected linear/],
    [{ kind: "polygon" }, /expected ellipse/], [{ center: { x: 20, z: 20, y: 0 } }, /unknown field/],
    [{ slices: new Array(2) }, /dense/], [{ slices: [{ y: 0, rx: 1, rz: 1 }] }, /2–64/],
    [{ slices: Array.from({ length: 65 }, (_, y) => ({ y, rx: 1, rz: 1 })) }, /2–64/],
    [{ slices: [{ y: 0, rx: NaN, rz: 2 }, { y: 16, rx: 1, rz: 1 }] }, /range/],
    [{ slices: [{ y: 0, rx: 1, rz: 1, yaw: 1441 }, { y: 16, rx: 1, rz: 1 }] }, /range/],
    [{ slices: [{ y: 0, rx: 0, rz: 1 }, { y: 16, rx: 1, rz: 1 }] }, /positive/],
    [{ slices: [{ y: 0, rx: 1, rz: 1, cx: 41 }, { y: 16, rx: 1, rz: 1 }] }, /range/],
    [{ slices: [{ y: 24, rx: 1, rz: 1 }, { y: 16, rx: 1, rz: 1 }] }, /strictly increasing/],
    [{ slices: [{ y: 0, rx: 1, rz: 1 }, { y: 49, rx: 1, rz: 1 }] }, /range/],
  ];
  for (const [change, error] of cases) {
    const guide = tower(slices(6, 0));
    Object.assign(guide.loftProfile!, change);
    assert.throws(() => validateMacroSpatialSpec(layout(guide), size), error);
  }
  const guide = tower(slices(6, 0));
  assert.throws(() => applyWorkflowGuidePatch([], { upsert: [{ ...guide, kind: "roof" }] }, size), /only mass and shell/);
  assert.throws(() => applyWorkflowGuidePatch([], { upsert: [{ ...guide, roofProfile: {} }] }, size), /conflicts/);
  assert.throws(() => applyWorkflowGuidePatch([], { upsert: [{ ...guide, layoutFeature: "column_axis" }] }, size), /conflicts/);
  assert.doesNotThrow(() => applyWorkflowGuidePatch([], { upsert: [{ ...guide, kind: "shell" }] }, size));
  assert.throws(() => loftPointAt({ y: 0, cx: 0, cz: 0, rx: 1, rz: 1, yaw: 0 }, NaN), /range/);
});

test("inline local controls share profile validation without a world envelope or inferred center", () => {
  const source = { kind: "ellipse", center: { x: -8.5, z: 3 }, slices: [
    { y: -7.5, rx: 5, rz: 2 }, { y: 2.5, cx: -4.5, rx: 6, rz: 3, yaw: 90 },
  ] };
  const reservations: number[][] = [];
  const read = (input: unknown) => readLocalLoftProfile(input, "local ellipse", 32, (...work) => reservations.push(work));
  const profile = read(source);
  assert.deepEqual(reservations, [[2, 0]]);
  assert.deepEqual(evaluateLoftSlice(profile, -2.5), { y: -2.5, cx: -6.5, cz: 3, rx: 5.5, rz: 2.5, yaw: 45 });
  assert.deepEqual(evaluateLoftSlice(profile, 100), { y: 2.5, cx: -4.5, cz: 3, rx: 6, rz: 3, yaw: 90 });
  assert.throws(() => readLoftProfile(source, "world ellipse", { x: 32, y: 32, z: 32 }, [box(0, 0, 0, 31, 31, 31)]), /center.x/);
  assert.throws(() => read({ kind: "ellipse", slices: source.slices }), /require a center/);
  assert.doesNotThrow(() => read({ kind: "ellipse", slices: source.slices.map(slice => ({ ...slice, cx: -4, cz: -2 })) }));
  for (const overrides of [{ y: -64.0001 }, { cx: 65 }, { rx: 32.1 }, { rz: 0 }, { cz: null },
    { yaw: null }, { yaw: NaN }, { y: Infinity }]) {
    assert.throws(() => read({ ...source, slices: [{ ...source.slices[0], ...overrides }, source.slices[1]] }), /local ellipse/);
  }
});

test("covers the continuous yaw envelope, horizontal and vertical box unions, and face ties", () => {
  const spin = [{ y: 0, rx: 10, rz: 2 }, { y: 16, rx: 10, rz: 2, yaw: 1440 }];
  const narrow = [box(10, 0, 18, 30, 15, 22)];
  assert.throws(() => validateMacroSpatialSpec(layout(tower(spin, narrow)), size), /box union/);
  const union = [
    box(10, 0, 10, 20, 7, 30), box(21, 0, 10, 30, 7, 30),
    box(10, 8, 10, 19, 15, 30), box(20, 8, 10, 30, 15, 30),
  ];
  const { guides: [{ loftProfile }] } = validateMacroSpatialSpec(layout(tower(spin, union)), size);
  assert.equal(loftHalfWidth(evaluateLoftSlice(loftProfile!, 1), 90), 10);
  const rings = sampleLoftProfile(loftProfile!, 65);
  assert.equal(rings[0].y, 0);
  assert.equal(rings.at(-1)!.y, 16);
  assert.ok(rings.some(slice => slice.yaw === 90));
  assert.throws(() => validateMacroSpatialSpec(layout(tower(spin, union.map((b, i) =>
    i === 1 ? { ...b, min: { ...b.min, x: 22 } } : b))), size), /box union/);
  assert.throws(() => validateMacroSpatialSpec(layout(tower(spin, union.map((b, i) =>
    i < 2 ? { ...b, max: { ...b.max, y: 6 } } : b))), size), /box union/);
  const single = [box(0, 0, 0, 0, 15, 0)];
  const tie = [{ y: 0, rx: 0.5, rz: 0.5 }, { y: 16, rx: 0.5, rz: 0.5, yaw: -1440 }];
  assert.doesNotThrow(() => validateMacroSpatialSpec(layout(tower(tie, single)), size));
  assert.throws(() => validateMacroSpatialSpec(layout(tower(tie.map(s => ({ ...s, rx: s.rx + 1e-12 })), single)), size), /box union/);
  // An unbounded historical height costs the same sweep as a small box with these two slices.
  const height = 2 ** 40;
  assert.doesNotThrow(() => validateMacroSpatialSpec(layout(tower([{ ...tie[0] }, { ...tie[1], y: height }],
    [box(0, 0, 0, 0, height - 1, 0)]))));
});

test("loft edits rebind layout approvals and waivers while Check-2 measures candidate voxels", async () => {
  const refId = "front";
  const check: ReplicationChecklistItem = { checkId: "box-ratio", label: "Envelope proportion", priority: "P0",
    layer: "layout", refId, refBox: { x: .25, y: .25, width: .5, height: .5 }, expected: { kind: "ratio", value: 48 / 21, tolerance: .01 },
    geometry: { kind: "towerRatio", tower: "tower" }, guideIds: ["tower"] };
  const semantic: ReplicationChecklistItem = { ...check, checkId: "contour", label: "Twisted waist", geometry: undefined,
    expected: { kind: "enum", value: "matches" } };
  const pack = { mode: "strict", datum: { origin: point(0, 0, 0), front, blocksPerMeter: 1 },
    references: [{ refId, source: "fixture", sha256: "0".repeat(64), width: 320, height: 240, facing: front }], overrides: [] };
  const camera = { refId, eye: point(20, 24, -50), target: point(20, 24, 20), fov: 45, referenceBaseline: .8,
    anchors: [{ anchorId: "ground", world: point(20, 0, 20), reference: { x: .5, y: .8 } }] };
  const prepare = (guide: WorkflowGuide, checklist = [check]) => prepareReplicationLayout({
    scopeId: "root", pack: { ...pack, checklist }, layout: { macro: layout(guide), camera }, size,
  });
  const a = await prepare(tower(slices(4, 135))), b = await prepare(tower(slices(8, 35)));
  const checks = async (context: typeof a) => (await inspectReplicationLayout(context)).results;
  assert.deepEqual(await checks(a), await checks(b));
  assert.equal((await checks(a))[0].measurementBasis, "guide-envelope");
  assert.deepEqual((await checks(await prepare(tower(slices(4, 135)), [check, semantic])))[1].observed, { kind: "unknown" });
  assert.notEqual(a.layoutHash, b.layoutHash);
  assert.notEqual(await replicationWaiverLayoutDigest(a.layout.macro, check), await replicationWaiverLayoutDigest(b.layout.macro, check));
  const approval = await approveReplicationLayout(a, { actorId: "reviewer" });
  const ownership = [{ partId: "built", guideId: "tower", engineVersion: "scoped_v2" as const, seed: 0,
    historyMarker: "candidate", inputHash: "test-input", spans: Array.from({ length: 48 }, (_, y) =>
    ({ start: point(16, y, 20), length: 9, state: "minecraft:stone", under: [], priority: 0 })) }];
  const build = { candidateId: "candidate", baseMarker: "base", baseGeneration: 0,
    source: { kind: "ownership" as const, size, ownership } };
  await assert.rejects(prepareReplicationEvidence(b, approval, build), /stale.*G1 approval/);
  const result = inspectReplicationBuildGeometry(await prepareReplicationEvidence(a, approval, build))[0];
  assert.deepEqual(result.observed, { kind: "ratio", value: 48 / 9 });
  assert.equal(result.measurementBasis, undefined);
});

test("replication input guard still enforces node and depth limits for profile-bearing data", () => {
  const long = tower(Array.from({ length: 64 }, (_, index) => ({ y: index / 2, rx: 10, rz: 6 })));
  const data = Array.from({ length: 1024 }, () => long);
  assert.throws(() => guardReplicationData(data, "layout"), /nested data limit/);
  let nested: unknown = long;
  for (let count = 0; count < 13; count++) nested = [nested];
  assert.throws(() => guardReplicationData(nested, "layout"), /nested data limit/);
});

test("the aggregate layout budget bounds expensive guide unions independently of slice count", () => {
  const stripes = Array.from({ length: 64 }, (_, x) => box(x, 0, 0, x, 63, 63));
  const keys = Array.from({ length: 64 }, (_, y) => ({ y, rx: 32, rz: 32 }));
  const guides = Array.from({ length: 8 }, (_, index): WorkflowGuide => ({
    ...tower(keys, stripes), guideId: `tower-${index}`, kind: "shell",
  }));
  const bounds = { width: 64, height: 64, length: 64 };
  assert.doesNotThrow(() => validateMacroSpatialSpec(layout(...guides.slice(0, 7)), bounds));
  assert.throws(() => validateMacroSpatialSpec(layout(...guides), bounds), /macro.guides: loft profile budget exceeded/);
});
