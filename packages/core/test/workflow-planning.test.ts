import assert from "node:assert/strict";
import { test } from "node:test";
import { applyWorkflowGuidePatch, createWorkflowPlot, SceneHistory, validateInteriorLayoutSpec, validateMacroSpatialSpec, validatePartOwnership,
  type WorkflowGuide } from "../src/index.ts";
import { box, point, size, workflowFixture } from "./workflow-fixture.ts";
import { requiredMacroBounds, workflowLayoutLines } from "../src/workflowPlanning.ts";
import { validateWorkflowSceneState } from "../src/workflowScene.ts";

test("a free plot covers every cell once and keeps storey projections independent of the build guide", () => {
  const dimensions = { width: 12, height: 10, length: 11 };
  const guide = { kind: "mass", guideId: "plot", name: "Plot", boxes: [box(0, 0, 0, 11, 9, 10)] };
  assert.deepEqual(createWorkflowPlot(dimensions), { front: "+z", storeys: [], guides: [guide], bays: [] });
  const { storeys } = workflowFixture().macro;
  const plan = createWorkflowPlot(dimensions, { front: "-x", storeys });
  assert.deepEqual(plan, { guides: [guide], bays: [], front: "-x", storeys });
  assert.notEqual(plan.storeys[0].floor, storeys[0].floor);
  assert.deepEqual(createWorkflowPlot(dimensions, { ...plan, guides: [guide] }), plan);
  assert.deepEqual(createWorkflowPlot(dimensions, { front: plan.front, storeys, guides: [guide] }), plan);
  assert.throws(() => createWorkflowPlot(size, plan), /plot/);
  for (const altered of [{ ...guide, name: "Edited" }, { ...guide, boxes: [storeys[0].floor] },
    { ...guide, guideId: "custom" }, { ...guide, symmetryIntent: true }]) {
    assert.throws(() => createWorkflowPlot(dimensions, { ...plan, guides: [altered] }));
  }
  for (const invalid of [null, [], "plot", { front: null }, { storeys: null }, { bays: [] }, { unexpected: 1 },
    { ...plan, guides: [guide, guide] }, { ...plan, bays: [1] }, { ...plan, eaveY: 5 },
    { storeys: [{ ...storeys[0], surfaceY: 0 }] }, { storeys: [{ ...storeys[0], nextFloorBottomY: 11 }] }]) {
    assert.throws(() => createWorkflowPlot(dimensions, invalid));
  }
  assert.throws(() => createWorkflowPlot({ ...size, height: 0 }));
});

test("layout features derive ridge, column axis and front-facing stair edges from guide boxes", () => {
  const { macro } = workflowFixture();
  const guides: WorkflowGuide[] = [
    { guideId: "ridge", name: "Roof", kind: "roof", parentId: "house", boxes: [box(1, 6, 2, 9, 8, 7)],
      roofProfile: { ridgeAxis: "x", eaveY: 6 } },
    { guideId: "columns", name: "Columns", kind: "shell", parentId: "house",
      boxes: [box(2, 1, 7, 3, 6, 7), box(7, 1, 7, 7, 6, 7)], layoutFeature: "column_axis" },
    { guideId: "steps", name: "Steps", kind: "stair", parentId: "house",
      boxes: [box(3, 0, 7, 7, 0, 9)], layoutFeature: "stair_edge", front: "-z" },
  ];
  const plan = validateMacroSpatialSpec({ ...macro, guides: [...macro.guides, ...guides] });
  assert.deepEqual(requiredMacroBounds(plan, { width: 3, height: 20, length: 4 }), { width: 10, height: 20, length: 10 });
  assert.deepEqual(workflowLayoutLines(plan), [
    { guideId: "ridge", kind: "roof_ridge", from: point(1, 8, 4.5), to: point(9, 8, 4.5) },
    { guideId: "columns", kind: "column_axis", from: point(2.5, 1, 7), to: point(2.5, 6, 7) },
    { guideId: "columns", kind: "column_axis", from: point(7, 1, 7), to: point(7, 6, 7) },
    { guideId: "steps", kind: "stair_edge", from: point(3, 0, 7), to: point(7, 0, 7) },
  ]);
});

test("a root scope lock survives scene history and retains the legacy shell view", () => {
  const { accepted, shellLock } = workflowFixture();
  const scopeLock = { scopeId: "root", ...shellLock };
  assert.equal(validateWorkflowSceneState(accepted).scopeLock, undefined);
  const history = new SceneHistory([], [], accepted);
  assert.equal(history.applyWorkflow([], { ...accepted, shellLock: undefined, scopeLock }, { marker: scopeLock.baseMarker }), true);
  const copy = SceneHistory.fromSnapshot(JSON.parse(JSON.stringify(history.exportSnapshot())));
  assert.deepEqual(copy.workflowState().scopeLock, scopeLock);
  assert.deepEqual(copy.workflowState().shellLock, shellLock);
  assert.equal(copy.undo(), true);
  assert.equal(copy.workflowState().scopeLock, undefined);
  assert.equal(copy.redo(), true);
  assert.deepEqual(copy.workflowState().scopeLock, scopeLock);
  assert.throws(() => validateWorkflowSceneState({ ...accepted, scopeLock: { ...scopeLock, baseMarker: "wrong" } }), /disagrees/);
  assert.throws(() => validateWorkflowSceneState({ ...accepted, shellLock: undefined,
    scopeLock: { ...scopeLock, partIds: ["missing"] } }), /unknown locked part/);
});

test("validates closed integer guide extents and containment in the union of parent boxes", () => {
  const { macro } = workflowFixture();
  const good = structuredClone(macro);
  good.guides[0].boxes = [box(1, 0, 1, 4, 8, 9), box(5, 0, 1, 9, 8, 9)];
  assert.deepEqual(validateMacroSpatialSpec(good, size), good);
  good.guides[0].boxes[1].min.x = 6;
  assert.throws(() => validateMacroSpatialSpec(good, size), /outside parent/);
  for (const invalid of [box(0, 0, 0, 12, 1, 1), box(0.5, 0, 0, 1, 1, 1), box(1, 1, 1, 0, 0, 0)]) {
    const candidate = structuredClone(macro);
    candidate.guides[0].boxes = [invalid];
    assert.throws(() => validateMacroSpatialSpec(candidate, size), /integer|reversed/);
  }
});

test("treats facade rhythm as optional and allows irregular widths", () => {
  const { macro } = workflowFixture();
  assert.deepEqual(validateMacroSpatialSpec(macro, size), macro);
  const even = structuredClone(macro);
  even.guides[1].boxes[0].max.x--;
  even.bays[0] = { ...even.bays[0], stride: 3, postWidth: 2 };
  assert.deepEqual(validateMacroSpatialSpec(even, size), even);
  even.bays[0].stride = 5;
  assert.deepEqual(validateMacroSpatialSpec(even, size), even);
  even.bays[0].stride = even.bays[0].postWidth;
  assert.deepEqual(validateMacroSpatialSpec(even, size), even);
  assert.throws(() => validateMacroSpatialSpec({ ...even, bays: [{ ...even.bays[0], stride: 0 }] }, size), /stride/);
  assert.throws(() => validateMacroSpatialSpec({ ...even, bays: [{ ...even.bays[0], guideId: "unknown" }] }, size), /unknown facade guide/);
  assert.throws(() => validateMacroSpatialSpec({ ...even, bays: [...even.bays, ...even.bays] }, size), /duplicate identifier/);
  const { eaveY, bays, ...required } = macro;
  assert.deepEqual(validateMacroSpatialSpec(required, size), { ...required, bays: [] });
  assert.deepEqual(validateMacroSpatialSpec({ ...required, bays: [] }, size), { ...required, bays: [] });
  assert.throws(() => validateMacroSpatialSpec({ ...required, eaveY: -1 }, size), /macro.eaveY/);
});

test("validates floor surfaces and storey boundaries independently of facade rhythm", () => {
  const { macro: even } = workflowFixture();
  even.storeys[0].nextFloorBottomY++;
  assert.throws(() => validateMacroSpatialSpec(even, size), /nextFloorBottomY/);
  even.storeys[0].surfaceY = 0;
  assert.throws(() => validateMacroSpatialSpec(even, size), /surfaceY/);
});

test("preserves independent wing profiles and guide intents through macro planning and history", () => {
  const { macro: { eaveY, bays, ...macro } } = workflowFixture();
  const main: WorkflowGuide = { ...macro.guides[0], zoneIntent: "Arrival hall", openingIntent: "Light from the south",
    symmetryIntent: false, surfaceTreatment: "Board-formed concrete", roofProfile: { style: "shed", pitch: 0.5, ridgeAxis: "x", eaveY: 6 } };
  const wing: WorkflowGuide = { guideId: "wing", name: "East wing", kind: "mass", boxes: [box(10, 0, 1, 11, 6, 9)],
    roofProfile: { pitch: 0, ridgeAxis: "z", eaveY: 4 }, symmetryIntent: true };
  const planned = { ...macro, guides: [main, ...macro.guides.slice(1), wing] };
  const normalized = validateMacroSpatialSpec(planned, size);
  assert.deepEqual(normalized, { ...planned, bays: [] });
  assert.notEqual(normalized.guides[0].roofProfile, main.roofProfile);
  const history = new SceneHistory([], [], { macro: planned, guides: planned.guides, ownership: [] });
  assert.deepEqual(SceneHistory.fromSnapshot(JSON.parse(JSON.stringify(history.exportSnapshot()))).workflowState().macro, normalized);
  assert.deepEqual(applyWorkflowGuidePatch([], { upsert: [main, wing] }, size), [main, wing]);
});

test("rejects malformed optional semantics with guide field paths", () => {
  const { macro } = workflowFixture();
  for (const [field, value, error] of [
    ["zoneIntent", " ", /macro\.guides\[0\]\.zoneIntent/],
    ["openingIntent", [], /openingIntent/],
    ["symmetryIntent", "false", /symmetryIntent/],
    ["surfaceTreatment", 0, /surfaceTreatment/],
    ["roofProfile", null, /roofProfile/],
    ["roofProfile", { style: false }, /roofProfile\.style/],
    ["roofProfile", { pitch: Infinity }, /roofProfile\.pitch/],
    ["roofProfile", { ridgeAxis: "y" }, /roofProfile\.ridgeAxis/],
    ["roofProfile", { eaveY: size.height + 1 }, /roofProfile\.eaveY/],
    ["roofProfile", { shape: "shed" }, /roofProfile\.shape/],
  ] as const) {
    const guides = [{ ...macro.guides[0], [field]: value }, ...macro.guides.slice(1)];
    assert.throws(() => validateMacroSpatialSpec({ ...macro, guides }, size), error);
  }
});

test("allows independent storeys at the same elevation in disjoint masses", () => {
  const { macro } = workflowFixture();
  const wing = { ...macro.guides[0], guideId: "wing", boxes: [box(10, 0, 1, 11, 6, 9)] };
  macro.guides.push(wing);
  macro.storeys.push({ storeyId: "wing-floor", floor: box(10, 0, 1, 11, 0, 9), surfaceY: 0.5, nextFloorBottomY: 6 });
  assert.deepEqual(validateMacroSpatialSpec(macro, size), macro);
  wing.boxes[0].min.x--;
  assert.throws(() => validateMacroSpatialSpec(macro, size), /house overlaps wing/);
});

test("applies idempotent guide patches without mutating the original registry", () => {
  const { macro, planned } = workflowFixture();
  const rename = { ...macro.guides[1], name: "Brick wall" };
  const next = applyWorkflowGuidePatch(macro.guides, { upsert: [rename], remove: ["missing", "floor"] }, size);
  assert.deepEqual(next, [macro.guides[0], rename]);
  assert.deepEqual(applyWorkflowGuidePatch(next, { upsert: [rename], remove: ["floor"] }, size), next);
  next[0].boxes[0].min.x++;
  assert.equal(macro.guides[0].boxes[0].min.x, 1);
  assert.throws(() => applyWorkflowGuidePatch(macro.guides, { remove: ["house"] }, size), /unknown parent/);
  assert.throws(() => applyWorkflowGuidePatch(macro.guides, { upsert: [{ ...rename, parentId: "floor" }] }, size), /immutable/);
  assert.throws(() => applyWorkflowGuidePatch([], { upsert: [
    { ...macro.guides[0], parentId: "front" }, rename,
  ] }, size), /parent cycle/);
  assert.throws(() => applyWorkflowGuidePatch(planned.guides, { upsert: [
    { ...planned.guides.find(guide => guide.guideId === "ground-room")!, guideId: "overlap" },
  ] }, size), /overlaps/);
});

test("validates a connected interior layout, aligned mechanical axis and two-cell circulation clearance", () => {
  const { macro, shellLock, floor, interior } = workflowFixture();
  const context = { size, macro, shellLock, ownership: [floor] };
  assert.deepEqual(validateInteriorLayoutSpec(interior, context), interior);
  for (const [change, error] of [
    [{ entry: point(6, 1, 9) }, /outside portal position/],
    [{ portals: interior.portals.slice(0, 3) }, /upper-room is disconnected/],
    [{ portals: [{ ...interior.portals[0], facing: "-z" }, ...interior.portals.slice(1)] }, /facing axis|face out/],
    [{ portals: [{ ...interior.portals[0], from: "outside" }, ...interior.portals.slice(1)] }, /distinct/],
    [{ clearances: [{ guideId: "hall", boxes: [box(5, 1, 7, 5, 1, 8)] }] }, /two vertically adjacent/],
    [{ mechanicalAxes: [{ guideId: "drive", from: point(5, 2, 4), to: point(7, 3, 4) }] }, /grid-aligned/],
    [{ mechanicalAxes: [{ guideId: "drive", from: point(5, 2, 4), to: point(8, 2, 4) }] }, /outside its mechanical guide/],
  ] as const) assert.throws(() => validateInteriorLayoutSpec({ ...interior, ...change }, context), error);

  const wrongLevel = structuredClone(interior);
  wrongLevel.guides[0].boxes[0].max.y++;
  assert.throws(() => validateInteriorLayoutSpec(wrongLevel, context), /storey's usable volume/);
});

test("binds apertures to exact owned lock cells, including a host under a committed carve", () => {
  const { macro, shellLock, floor, interior, built } = workflowFixture();
  const context = { size, macro, shellLock, ownership: [floor] };
  const permit = interior.permits[0];
  assert.deepEqual(validateInteriorLayoutSpec(interior, { ...context, ownership: built.ownership }), interior);
  assert.throws(() => validateInteriorLayoutSpec({ ...interior, baseMarker: "stale" }, context), /accepted shell/);
  for (const [change, error] of [
    [{ baseMarker: "other" }, /accepted shell/],
    [{ hostPartId: "unknown" }, /owned part/],
    [{ purpose: "doorway" }, /host kind/],
    [{ boxes: [box(2, 4, 4, 4, 4, 4)] }, /outside the host's owned cells/],
    [{ boxes: [box(3, 4, 4, 4, 4, 5)] }, /outside the host's owned cells/],
  ] as const) assert.throws(() => validateInteriorLayoutSpec({ ...interior, permits: [{ ...permit, ...change }] }, context), error);

  const gap = structuredClone(floor);
  gap.spans = [{ ...floor.spans[0], length: 1 }, { ...floor.spans[0], start: point(5, 4, 4), length: 2 }];
  assert.throws(() => validateInteriorLayoutSpec(interior, { ...context, ownership: [gap] }), /outside the host's owned cells/);
});

test("RLE validates exact span limits and unique visible/layer ownership without expanding cells", () => {
  const { floor, built } = workflowFixture();
  assert.deepEqual(validatePartOwnership(built.ownership, size), built.ownership);
  const span = floor.spans[0];
  assert.throws(() => validatePartOwnership([{ ...floor, spans: [{ ...span, length: 10 }] }], size), /length/);
  assert.throws(() => validatePartOwnership([{ ...floor, spans: [{ ...span, length: 0 }] }], size), /length/);
  assert.throws(() => validatePartOwnership([floor, { ...floor, partId: "other" }], size), /overlapping visible spans/);
  assert.throws(() => validatePartOwnership([{ ...floor, spans: [{ ...span, under: [{ partId: floor.partId, state: "minecraft:stone" }] }] }]), /duplicate layer owner/);
  assert.throws(() => validatePartOwnership([{ ...floor, spans: [{ ...span, state: "stone" }] }]), /invalid block state/);
});

test("workflow, blocks, metadata and manual parts survive undo, redo, reopen and history fork", () => {
  const { accepted, planned, built } = workflowFixture();
  const bounds = box(0, 0, 0, 0, 0, 0);
  const userPart = { id: "house", name: "My box", manual: true as const, ...bounds, boxes: [bounds] };
  const bricks = [3, 4, 5, 6].map(x => ({ ...point(x, 4, 4), state: "minecraft:oak_planks" }));
  const air = bricks.slice(0, 2).map(cell => ({ ...cell, state: "minecraft:air" }));
  const history = new SceneHistory([], [userPart]);
  assert.equal(history.applyWorkflow(bricks, accepted, { marker: "accepted-shell" }), true);
  assert.equal(history.applyWorkflow([], planned, { label: "Plan interior" }), true);
  assert.equal(history.applyWorkflow(air, built, { marker: "accepted-interior" }), true);
  const edits = history.exportSnapshot().workflowEdits!;
  assert.deepEqual(edits.map(edit => edit.at), [0, 1, 2]);
  edits[2].state.ownership[1].spans[0].under[1].state = "minecraft:diamond_block";
  history.workflowState().guides[0].name = "External mutation";
  assert.deepEqual(history.workflowState(), built);
  assert.equal(history.applyWorkflow([], built, {}), false);
  assert.deepEqual(history.parts(), [userPart]);
  assert.deepEqual(history.blocks(), bricks.slice(2));
  history.undo();
  assert.deepEqual(history.workflowState(), planned);
  assert.deepEqual(history.blocks(), bricks);
  const copy = SceneHistory.fromSnapshot(JSON.parse(JSON.stringify(history.exportSnapshot())));
  copy.redo();
  assert.deepEqual(copy.workflowState(), built);
  assert.deepEqual(copy.blocks(), bricks.slice(2));
  copy.restoreVersion(1);
  assert.deepEqual(copy.workflowState(), accepted);
  assert.equal(copy.applyWorkflow([], { ...accepted, shellLock: undefined }, { marker: "branch" }), true);
  assert.equal(copy.canRedo, false);
  assert.deepEqual(copy.exportSnapshot().workflowEdits?.map(edit => edit.at), [0, 1]);
  assert.deepEqual(copy.parts(), [userPart]);
  assert.deepEqual(copy.blocks(), bricks);
});

test("invalid workflow or block writes leave both state and redo history intact", () => {
  const { accepted, planned } = workflowFixture();
  const history = new SceneHistory([], [], accepted);
  history.applyWorkflow([], planned, { marker: "plan" });
  history.undo();
  const before = history.exportSnapshot();
  const invalid = { ...planned, shellLock: { ...planned.shellLock!, baseMarker: "stale" } };
  assert.throws(() => history.applyWorkflow([{ ...point(0, 0, 0), state: "minecraft:stone" }], invalid, {}), /accepted shell/);
  assert.throws(() => history.applyWorkflow([{ ...point(0, 0, 0), state: "invalid" }], planned, {}), /namespaced/);
  assert.deepEqual(history.exportSnapshot(), before);
  assert.throws(() => SceneHistory.fromSnapshot({ ...before, workflowEdits: [...before.workflowEdits!, ...before.workflowEdits!] }), /workflow edit/);
});

test("a removed guide retains its parent on the current history branch", () => {
  const { macro } = workflowFixture();
  const [parent, child] = macro.guides;
  const otherParent = { ...parent, guideId: "new-parent", parentId: parent.guideId };
  const history = new SceneHistory([], [], { guides: [parent, otherParent], ownership: [] });
  history.applyWorkflow([], { guides: [parent, otherParent, child], ownership: [] }, {});
  history.applyWorkflow([], { guides: [parent, otherParent], ownership: [] }, {});
  const moved = { guides: [parent, otherParent, { ...child, parentId: otherParent.guideId }], ownership: [] };
  const copy = SceneHistory.fromSnapshot(history.exportSnapshot());
  assert.throws(() => copy.applyWorkflow([], moved, {}), /parentId is immutable/);
  copy.restoreVersion(0);
  assert.equal(copy.applyWorkflow([], moved, {}), true);
  assert.equal(copy.canRedo, false);
});
