import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { emptyInspection } from "../../packages/project-file/src/inspection.ts";
import { agentTourPlan, authoredTourMotion, automaticTour, checkAgentTour, chooseAgentWalk, resolveAgentSpawn, tourTiming } from "../../apps/studio/src/agentNavigation.ts";
import { RedstoneTrial } from "../../apps/studio/src/redstone.ts";

const p = (x, y, z) => ({ x, y, z });
const block = (x, y, z, state) => ({ ...p(x, y, z), state: "minecraft:" + state });
const size = { width: 12, height: 10, length: 12 };
const scene = { size, blocks: [block(3, 3, 4, "stone"), block(4, 3, 4, "oak_slab[type=bottom]"),
  block(5, 3, 4, "stone"), block(5, 4, 4, "water"), block(6, 3, 4, "stone"),
  block(6, 5, 4, "stone"), block(7, 3, 4, "stone"), block(9, 5, 8, "stone")] };

test("spawn requires real interior support, clearance and dry standing space", () => {
  const spawn = { ...p(3, 4, 4), facing: "east" };
  assert.deepEqual(resolveAgentSpawn(scene, spawn), { spawn, feet: p(3.5, 4, 4.5) });
  assert.deepEqual(chooseAgentWalk(scene, spawn), { source: "agent", feet: p(3.5, 4, 4.5), yaw: Math.PI / 2 });
  assert.equal(resolveAgentSpawn(scene, { ...spawn, x: 4 }).feet.y, 3.5);
  assert.throws(() => resolveAgentSpawn(scene, { ...spawn, x: 5 }), /dry/u);
  assert.throws(() => resolveAgentSpawn(scene, { ...spawn, x: 6 }), /clear/u);
  assert.throws(() => resolveAgentSpawn(scene, { ...spawn, x: 1 }), /inside/u);
  assert.throws(() => resolveAgentSpawn(scene, { ...spawn, y: 0 }), /actual support/u);
  assert.equal(chooseAgentWalk(scene).source, "fallback");
  assert.deepEqual(chooseAgentWalk({ size, blocks: [] }), { source: "fallback", feet: p(6.5, 0, 6.5), yaw: Math.PI });
});

test("walk falls back to a supported entrance facing inward, and prefers a valid explicit spawn", () => {
  const entrance = { size, blocks: [block(2, 0, 4, "stone"), block(3, 0, 4, "stone"), block(4, 0, 4, "stone"),
    block(8, 0, 4, "stone"), block(2, 1, 4, "oak_door[facing=east,half=lower]"),
    block(2, 2, 4, "oak_door[facing=east,half=upper]")] };
  assert.deepEqual(chooseAgentWalk(entrance), { source: "fallback", feet: p(3.5, 1, 4.5), yaw: Math.PI / 2 });
  assert.deepEqual(chooseAgentWalk(entrance, { ...p(8, 1, 4), facing: "south" }),
    { source: "agent", feet: p(8.5, 1, 4.5), yaw: 0 });
});

test("authored tours preserve stop timing, FOV and explicit cuts while detecting blocked routes", () => {
  const first = { position: p(5.5, 5.5, 1.5), target: p(7, 5.5, 4), hold: 1, fov: 45, look: 20, label: "Entry" };
  const second = { position: p(6.5, 5.5, 6.5), target: p(9, 5.5, 7), travel: 3, hold: 2, fov: 76, label: "Hall" };
  const route = agentTourPlan([first, second], size);
  const timed = tourTiming(route);
  assert.equal(timed.seconds, 6);
  assert.deepEqual(timed.legs.map(({ departure, arrival, end }) => [departure, arrival, end]), [[0, 0, 1], [1, 4, 6]]);
  const motion = authoredTourMotion(route);
  assert.equal(motion.poseAt(0).fov, 45);
  assert.equal(motion.poseAt(4).fov, 76);
  assert(motion.poseAt(2).eye.z > first.position.z && motion.poseAt(2).eye.z < second.position.z);
  assert.notEqual(motion.poseAt(0.5).target.z, first.target.z);
  assert.equal(checkAgentTour(scene, route).clear, false);
  assert.equal(checkAgentTour(scene, [first, { ...second, travel: 0 }]).clear, true);
  const automatic = automaticTour(scene, "cutaway", 6);
  assert(automatic.geometryAt(3).section.max.x < automatic.geometryAt(0).section.max.x);
  assert.notDeepEqual(automatic.poseAt(0).eye, automatic.poseAt(3).eye);
  const reveal = automaticTour(scene, "reveal", 6);
  assert.equal(reveal.geometryAt(0).layer, 3);
  assert.equal(reveal.geometryAt(6).layer, 5);
  assert.throws(() => agentTourPlan([first], size));
});

test("route default and bounds match the public tour contract", () => {
  const entry = {position: p(1, -8, 1), target: p(1, -8, 1.5), label: "  Entry  "};
  const exit = {position: p(24, 22, 24), target: p(24, 22, 23)};
  const route = agentTourPlan([entry, exit], size);
  assert.deepEqual(route[0], { ...entry, label: "Entry", hold: 0, look: 0 });
  assert.equal(tourTiming(route).legs[0].end, 0);
  for (const invalid of [ {...entry,target:p(1,-8,1.49)}, {...entry,target:p(25,-8,1)},
    {...entry,position:p(1,-8.01,1)}, {...entry,hold:31}, {...entry,look:241}, {...entry,travel:61}, {...entry,fov:91} ]) {
    assert.throws(() => agentTourPlan([invalid, exit], size));
  }
});

test("authored routes and spawn persist through a portable project without changing scene history", () => {
  const snapshot = new SceneHistory(scene.blocks).exportSnapshot();
  const inspection = { ...emptyInspection, spawn: { ...p(3, 4, 4), facing: "east" }, route: [
    { position: p(3.5, 5.5, 2.5), target: p(4, 5.5, 2.5), hold: 1 },
    { position: p(6.5, 5.5, 2.5), target: p(7, 5.5, 2.5), travel: 3, fov: 60 },
  ] };
  const reopened = decodeProjectFile(encodeProjectFile({ sourceProjectId: "nav-fixture", sourceRevision: 3,
    size, title: "Navigation fixture", snapshot, inspection, assets: [] }));
  assert.deepEqual(reopened.inspection, inspection);
  assert.deepEqual(reopened.snapshot, snapshot);
});

const lever = block(0, 1, 2, "lever[powered=false]");
const piston = block(1, 1, 2, "sticky_piston[extended=false,facing=east]");
const cobble = (x, z = 2) => block(x, 1, z, "cobblestone");
function pistonTrial(load) {
  const snapshot = [lever, piston, ...load];
  const original = structuredClone(snapshot);
  const trial = new RedstoneTrial(snapshot);
  trial.trigger("0,1,2");
  trial.advanceGameTicks(4);
  assert.deepEqual(snapshot, original);
  return trial;
}

test("pistons push 12 blocks, retract one sticky block, and reject 13 or block entities", () => {
  const full = pistonTrial(Array.from({ length: 12 }, (_, i) => cobble(i + 2)));
  assert.match(full.stateAt(p(2, 1, 2)), /piston_head/u);
  assert.equal(full.stateAt(p(14, 1, 2)), "minecraft:cobblestone");
  full.trigger("0,1,2");
  full.advanceGameTicks(2);
  assert.match(full.stateAt(p(2, 1, 2)), /moving_piston/u);
  full.advanceGameTicks(1);
  assert.match(full.stateAt(p(2, 1, 2)), /moving_piston/u);
  full.advanceGameTicks(1);
  assert.equal(full.stateAt(p(2, 1, 2)), "minecraft:cobblestone");
  assert.equal(full.stateAt(p(3, 1, 2)), null);
  const tooMany = pistonTrial(Array.from({ length: 13 }, (_, i) => cobble(i + 2)));
  assert.match(tooMany.stateAt(p(1, 1, 2)), /extended=false/u);
  assert.equal(tooMany.stateAt(p(15, 1, 2)), null);
  const fixed = pistonTrial([{ ...cobble(2), entity: new Uint8Array([1]) }]);
  assert.match(fixed.stateAt(p(1, 1, 2)), /extended=false/u);
  const torch = pistonTrial([cobble(2), block(3, 1, 2, "redstone_torch[lit=true]")]);
  assert.equal(torch.stateAt(p(3, 1, 2)), "minecraft:cobblestone");
  assert.equal(torch.stateAt(p(4, 1, 2)), null);
});

test("slime and honey carry adjacent movable blocks without attaching to each other", () => {
  for (const [moving, staying] of [["slime_block", "honey_block"], ["honey_block", "slime_block"]]) {
    const trial = pistonTrial([block(2, 1, 2, moving), block(2, 1, 1, staying), cobble(2, 3)]);
    assert.equal(trial.stateAt(p(3, 1, 2)), "minecraft:" + moving);
    assert.equal(trial.stateAt(p(2, 1, 1)), "minecraft:" + staying);
    assert.equal(trial.stateAt(p(3, 1, 3)), "minecraft:cobblestone");
    assert.equal(trial.stateAt(p(2, 1, 3)), null);
  }
});

test("redstone drives a piston from above, links tripwire hooks, rails and sounding notes", () => {
  const trial = new RedstoneTrial([
    piston, cobble(2), block(0, 2, 2, "redstone_block"),
    block(0, 1, 5, "tripwire_hook[facing=east]"), block(1, 1, 5, "tripwire"),
    block(2, 1, 5, "tripwire"), block(3, 1, 5, "tripwire_hook[facing=west]"),
    block(4, 1, 5, "redstone_lamp[lit=false]"), block(4, 1, 6, "daylight_detector"),
    block(0, 1, 8, "redstone_block"), ...Array.from({length: 10}, (_, i) => block(i + 1, 1, 8, "powered_rail[shape=east_west]")),
    block(8, 0, 2, "gold_block"), block(8, 1, 2, "note_block[note=6,powered=false]"), block(9, 1, 2, "lever[powered=false]"),
  ]);
  trial.advanceGameTicks(4);
  assert.match(trial.stateAt(p(1,1,2)), /extended=true/u);
  assert.match(trial.stateAt(p(9,1,8)), /powered=true/u);
  assert.match(trial.stateAt(p(10,1,8)), /powered=false/u);
  assert.equal(trial.use(p(3,1,5)), false);
  trial.setDaylight(0);
  trial.advanceGameTicks(4);
  assert.match(trial.stateAt(p(4,1,5)), /lit=false/u);
  trial.hold("1,1,5", true);
  assert.match(trial.stateAt(p(3,1,5)), /attached=true,.*powered=true/u);
  assert.match(trial.stateAt(p(4,1,5)), /lit=true/u);
  trial.hold("1,1,5", false);
  trial.advanceGameTicks(14);
  assert.match(trial.stateAt(p(3,1,5)), /attached=true,.*powered=false/u);
  trial.use(p(8,1,2));
  assert.match(trial.stateAt(p(8,1,2)), /note=6/u);
  assert.deepEqual(trial.drainSounds().map(event => event.cell), [p(8,1,2)]);
  trial.use(p(9,1,2));
  assert.match(trial.stateAt(p(8,1,2)), /powered=true/u);
  assert.deepEqual(trial.drainSounds().map(event => event.cell), [p(8,1,2)]);
});
