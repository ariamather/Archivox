import assert from "node:assert/strict";
import { test } from "node:test";
import { compileWorkflowCandidate } from "../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";
import { workflowMaterials } from "../../packages/workflow-kernel/src/agentProgramsV2Model.ts";
import { materializeWorkflowBlocks } from "../../packages/workflow-kernel/src/workflowCandidateBatch.ts";
import { maxFieldClearancePoints, verifyFieldClearance } from "../../packages/workflow-kernel/src/primitives/fieldFormClearance.ts";
import { isFullFieldSeal, resolveFieldForms } from "../../packages/workflow-kernel/src/primitives/fieldFormMaterials.ts";
import { fieldFormError, planFieldForm, sampleFieldForm } from "../../packages/workflow-kernel/src/primitives/fieldForms.ts";
import { buildStateDomains } from "../../packages/agent-tools/src/build-operations.ts";

const p = (x, y, z) => ({ x, y, z });
const key = ({ x, y, z }) => `${x},${y},${z}`;
const position = p(5, 8, 5);
const backing = { position: p(5, 7, 5), state: "minecraft:stone_bricks" };
const materials = workflowMaterials(undefined, undefined);
const site = { position, backing, face: "top", approved: true, target: [8.25, 8.75, 8.25, 8.75] };
const stair = (facing, half = "bottom") => `minecraft:stone_brick_stairs[facing=${facing},half=${half},shape=straight,waterlogged=false]`;
const slab = half => `minecraft:stone_brick_slab[type=${half},waterlogged=false]`;
const bindings = (forms, writable = true) => ({ catalogHash: "fixture", roles: [{ roleId: "@tile", writable, state: "stone_bricks", forms }] });

test("field materials require writable roles, exact catalog form IDs and approved state domains", () => {
  const palette = bindings({ stairs: "minecraft:stone_brick_stairs", slab: "stone_brick_slab" });
  const forms = resolveFieldForms("@tile", materials, palette, { strict: true });
  assert.deepEqual(forms.top, [...["north", "east", "south", "west"].map(facing => stair(facing)), slab("bottom")]);
  assert.deepEqual(forms.bottom, [...["north", "east", "south", "west"].map(facing => stair(facing, "top")), slab("top")]);
  assert.deepEqual(forms.unavailable, []);
  assert.throws(() => resolveFieldForms("@tile", materials, bindings(palette.roles[0].forms, false)), /no writable binding/u);
  assert.throws(() => resolveFieldForms("@tile.block", materials, bindings({ block: "smooth_stone" })), /no exact catalog block binding/u);
  assert.equal(resolveFieldForms("@tile.block", materials, bindings({ block: "stone_bricks" })).full, "minecraft:stone_bricks");
  const mismatch = resolveFieldForms("@tile", materials, bindings({ stairs: "minecraft:oak_stairs", slab: "stone_brick_slab" }));
  assert.deepEqual(mismatch.top, [slab("bottom")]);
  assert.deepEqual(mismatch.unavailable, [{ form: "stairs", reason: "catalog_mismatch" }]);

  const normalized = [];
  const constrained = { normalize(state) { normalized.push(state); return materials.normalize(state); },
    domains(name) {
      const domains = buildStateDomains(name);
      return name === "minecraft:stone_brick_stairs" ? { ...domains, shape: ["inner_left"] } : domains;
    } };
  const incompatible = resolveFieldForms("@tile", constrained, palette);
  assert.deepEqual(incompatible.unavailable, [{ form: "stairs", reason: "property_domain" }]);
  assert.ok(normalized.every(state => !state.includes("stairs")));
  assert.throws(() => resolveFieldForms("stone_bricks[facing=north]", constrained), /exact catalog state/u);
  assert.throws(() => resolveFieldForms("air", materials), /full-block fallback/u);
});

test("missing forms use the finite remaining alternatives or the original full cell", () => {
  const oneForm = bindings({ stairs: "stone_brick_stairs" });
  const partial = resolveFieldForms("@tile", materials, oneForm);
  assert.deepEqual(partial.unavailable, [{ form: "slab", reason: "missing_form" }]);
  assert.deepEqual(planFieldForm(site, partial), {
    state: stair("east"), changed: true, reason: "form", tested: 4, error: 0.25, fullError: 0.5,
  });
  assert.throws(() => resolveFieldForms("@tile", materials, oneForm, { strict: true }), /slab \(missing_form\)/u);
  const none = resolveFieldForms("@tile", materials, bindings({}));
  assert.deepEqual(none.unavailable.map(({ form, reason }) => `${form}:${reason}`), ["stairs:missing_form", "slab:missing_form"]);
  assert.deepEqual(planFieldForm(site, none), {
    state: "minecraft:stone_bricks", changed: false, reason: "unavailable", tested: 0, error: 0.5, fullError: 0.5,
  });
  const glass = resolveFieldForms("glass", materials);
  assert.equal(planFieldForm(site, glass).state, "minecraft:glass");
  assert.deepEqual(glass.unavailable, [{ form: "stairs", reason: "missing_form" }, { form: "slab", reason: "missing_form" }]);
  assert.throws(() => resolveFieldForms("glass", materials, undefined, { strict: true }), /stairs.*slab/u);
  assert.throws(() => planFieldForm(site, { ...partial, top: Array(6).fill(stair("east")) }), /exceed 5 alternatives/u);
});

test("catalogued glass cubes and masonry support field forms", () => {
  const forms = resolveFieldForms("stone_bricks", materials);
  for (const state of ["stone_bricks", "oak_log[axis=x]", "glass", "white_stained_glass", "tinted_glass"]) {
    assert.ok(isFullFieldSeal(`minecraft:${state}`), state);
    assert.equal(planFieldForm({ ...site, backing: { ...backing, state: `minecraft:${state}` } }, forms).state, stair("east"));
  }
  assert.deepEqual(sampleFieldForm("minecraft:glass", 7, "top"), [8, 8, 8, 8]);
});

test("field form backing excludes partial, dynamic and approximate states", () => {
  const forms = resolveFieldForms("stone_bricks", materials);
  for (const state of ["air", "water", "glass_pane", "white_stained_glass_pane", "glass[waterlogged=false]", "ice",
    "sea_lantern", "sand", "red_concrete_powder", "piston", "oak_leaves[persistent=true,waterlogged=false]",
    "oak_leaves[persistent=false,waterlogged=false]", "oak_leaves[persistent=true,waterlogged=true]",
    "stone_bricks[half=top]", "create:stone_bricks", "copycats:copycat_byte", "stone_brick_slab[type=double]",
    slab("bottom"), stair("east")]) {
    assert.equal(isFullFieldSeal(state), false, state);
  }
  for (const invalid of [undefined, { ...backing, position }, { ...backing, position: p(5, 6, 5) },
    { ...backing, position: p(6, 7, 5) }, { ...backing, state: "minecraft:glass_pane" }]) {
    const result = planFieldForm({ ...site, backing: invalid }, forms);
    assert.equal(result.state, forms.full);
    assert.equal(result.reason, "backing");
    assert.equal(result.tested, 0);
  }
  assert.equal(planFieldForm({ ...site, approved: false }, forms).reason, "unapproved");
  const tied = planFieldForm({ ...site, target: [8.75, 8.75, 8.75, 8.75] }, forms);
  assert.equal(tied.reason, "no_improvement");
  assert.equal(tied.tested, 5);
});

test("quarter-point fitting preserves rotation, reflection and the inverted supporting face", () => {
  const forms = resolveFieldForms("stone_bricks", materials);
  // World X/Z quadrants for one east-going slope, then its mirror and its 90-degree turn.
  for (const [target, facing] of [[site.target, "east"], [[8.75, 8.25, 8.75, 8.25], "west"],
    [[8.25, 8.25, 8.75, 8.75], "south"], [[8.75, 8.75, 8.25, 8.25], "north"]]) {
    const result = planFieldForm({ ...site, target }, forms);
    assert.equal(result.state, stair(facing));
    assert.equal(result.error, 0.25);
    assert.equal(result.tested, 5);
  }
  assert.equal(planFieldForm({ ...site, target: [8.5, 8.5, 8.5, 8.5] }, forms).state, slab("bottom"));
  const underside = { ...site, face: "bottom", backing: { ...backing, position: p(5, 9, 5) } };
  const inverted = planFieldForm(underside, forms);
  assert.equal(inverted.state, stair("west", "top"));
  assert.deepEqual(sampleFieldForm(inverted.state, 8, "bottom"), [8, 8.5, 8, 8.5]);
  assert.equal(planFieldForm({ ...underside, target: [8.5, 8.5, 8.5, 8.5] }, forms).state, slab("top"));
  const wrongHalf = planFieldForm(site, { ...forms, top: [stair("east", "top")] });
  assert.equal(wrongHalf.reason, "unavailable");
});

const block = (position, state = "minecraft:stone") => ({ ...position, state });
function draft(blocks) {
  const map = new Map(blocks.map(cell => [key(cell), cell.state]));
  let read = 0, visited = 0;
  return { read(cell) { read++; return map.get(key(cell)); }, visit() { visited++; },
    measured() { assert.equal(visited, read); return visited; } };
}

async function connectedCorner(autoConnect, kind) {
  const roof = p(5, 3, 5);
  const external = stair("north", "top").replace("shape=straight", "shape=outer_left");
  const neighbor = block(p(kind === "inner" ? 4 : 6, 3, 5), external);
  const scope = { size: { width: 12, height: 12, length: 12 }, projectBounds: { min: p(0, 0, 0), max: p(11, 11, 11) },
    writeRange: { min: roof, max: roof }, blocks: [neighbor] };
  const result = await compileWorkflowCandidate({ scope, code: `voxel.block(5,3,5,${JSON.stringify(stair("east", "top"))});`,
    autoConnect, scene: { guides: [{ guideId: "roof", name: "Roof", kind: "mass", boxes: [scope.projectBounds] }], ownership: [] },
    engine: "scoped_v2", nodeId: "build.shell", phase: "exterior",
    projectId: "field-corner", baseMarker: "base", baseGeneration: 0, partId: "roof", guideId: "roof", seed: 0 });
  assert.equal(result.changes.length, 1);
  assert.equal(key(result.changes[0]), key(roof));
  return { state: result.changes[0].state, blocks: materializeWorkflowBlocks(scope.blocks, result.changes), neighbor };
}

test("final connected inner/outer shape sampling and corridor clearance include unwritable neighbors", async () => {
  for (const autoConnect of [false, true]) {
    const inner = await connectedCorner(autoConnect, "inner"), outer = await connectedCorner(autoConnect, "outer");
    assert.match(inner.state, autoConnect ? /shape=inner_left/u : /shape=straight/u);
    assert.match(outer.state, autoConnect ? /shape=outer_left/u : /shape=straight/u);
    assert.ok(inner.blocks.some(cell => key(cell) === key(inner.neighbor) && cell.state === inner.neighbor.state));
    assert.ok(outer.blocks.some(cell => key(cell) === key(outer.neighbor) && cell.state === outer.neighbor.state));
    assert.deepEqual(sampleFieldForm(inner.state, 3, "bottom"), autoConnect ? [3, 3, 3.5, 3] : [3.5, 3, 3.5, 3]);
    assert.deepEqual(sampleFieldForm(outer.state, 3, "bottom"), autoConnect ? [3.5, 3, 3.5, 3.5] : [3.5, 3, 3.5, 3]);
    assert.equal(fieldFormError(sampleFieldForm(inner.state, 3, "bottom"), [3.5, 3, 3.5, 3]), autoConnect ? 0.125 : 0);

    const route = [{ name: "east gallery", points: [p(5.2, 1.5, 4.5), p(5.2, 1.5, 5.2)] }];
    const floors = [block(p(5, 1, 4), slab("bottom")), block(p(5, 1, 5), slab("bottom"))];
    const innerDraft = draft([...inner.blocks, ...floors]);
    if (autoConnect) assert.throws(() => verifyFieldClearance(route, innerDraft), /east gallery has less than 2\.0/u);
    else verifyFieldClearance(route, innerDraft);
    verifyFieldClearance(route, draft([...outer.blocks, ...floors]));
    assert.ok(innerDraft.measured() > 0);
  }
});

test("stair route tests exact lifts and full swept width, with fractional ledges and tall obstacles", () => {
  const route = [{ name: "keep stair", points: [p(2.5, 1, 4.5), p(3.2, 1.5, 4.5), p(3.8, 2, 4.5), p(4.5, 2, 4.5)] }];
  const floors = [block(p(2, 0, 4)), block(p(3, 1, 4), stair("east")), block(p(4, 1, 4))];
  const ceiling = [block(p(3, 4, 4)), block(p(4, 4, 4))];
  verifyFieldClearance(route, draft([...floors, ...ceiling]));
  verifyFieldClearance([{ ...route[0], points: [...route[0].points].reverse() }], draft([...floors, ...ceiling]));
  assert.throws(() => verifyFieldClearance(route, draft([...floors, block(p(3, 3, 4), slab("top"))])), /keep stair has less than 2\.0/u);
  assert.throws(() => verifyFieldClearance(route, draft(floors.slice(1))), /missing tread or landing support/u);

  const corridor = [{ name: "wall overhang", points: [p(2.5, 1, 5.1)] }];
  assert.throws(() => verifyFieldClearance(corridor, draft([floors[0], block(p(2, 0, 5), "minecraft:cobblestone_wall")])),
    /wall overhang has less than 2\.0/u);
  assert.throws(() => verifyFieldClearance(corridor, draft([floors[0], block(p(2, 1, 5), "modded:mystery")])),
    /unverified collision state/u);
});

test("clearance budget accepts its exact limit and rejects one more point before probing", () => {
  const points = Array(maxFieldClearancePoints).fill(p(2.5, 1, 4.5));
  const floor = [block(p(2, 0, 4))];
  verifyFieldClearance([{ name: "budget floor", points }], draft(floor));
  const excess = draft(floor);
  assert.throws(() => verifyFieldClearance([{ name: "budget floor", points: [...points, points[0]] }], excess), /exceeds 8192/u);
  assert.equal(excess.measured(), 0);
});

test("clear endpoints do not hide a swept collision between them", () => {
  const name = "landing to exit", from = p(3, 1.5, 4.5), to = p(4, 1.5, 4.5);
  const floors = [2, 3, 4].map(x => block(p(x, 1, 4), slab("bottom")));
  const read = draft([...floors, block(p(3, 3, 4), "minecraft:cobblestone_wall")]);
  verifyFieldClearance([{ name, points: [from] }, { name, points: [to] }], read);
  assert.throws(() => verifyFieldClearance([{ name, points: [from, to] }], read), /landing to exit has less than 2\.0/u);
});
