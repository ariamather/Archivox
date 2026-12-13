import assert from "node:assert/strict";
import test from "node:test";
import { RedstoneTrial } from "../../apps/studio/src/redstone.ts";
import { noteFrequency } from "../../packages/schematic/src/note-instruments.ts";

const p = (x,y,z) => ({x,y,z});
const block = (x,y,z,state) => ({...p(x,y,z),state:"minecraft:"+state});

test("a vibration reserves the sensor while travelling, then produces power, cooldown and inactivity on the measured game ticks", () => {
  const input = [block(2,2,2,"lever[powered=false]"),block(5,2,2,"sculk_sensor"),block(11,2,2,"sculk_sensor")];
  const saved = structuredClone(input);
  const trial = new RedstoneTrial(input);
  const source = p(2,2,2), sensor = p(5,2,2), distant = p(11,2,2);
  assert.match(trial.previewWorld().find(block => block.x === sensor.x).state, /phase=inactive/);
  trial.advanceGameTicks(1);
  assert.equal(trial.use(sensor), false);
  assert.equal(trial.use(source), true);
  const checks = [[1,0,"active"], [3,0,"active"], [4,10,"active"], [33,10,"active"],
    [34,0,"cooldown"], [43,0,"cooldown"], [44,0,"inactive"]];
  for (const [tick,power,phase] of checks) {
    trial.advanceGameTicks(tick-trial.gameTick);
    assert.deepEqual(trial.sensorAt(sensor), {phase,power,frequency:tick >= 4 ? 10 : 0});
    assert.equal(trial.stateAt(sensor), `minecraft:sculk_sensor[power=${power},sculk_sensor_phase=${phase}]`);
    assert.equal(trial.previewWorld().find(block => block.x === sensor.x).state, trial.stateAt(sensor));
    assert.deepEqual(trial.sensorAt(distant), {phase:"inactive",power:0,frequency:0});
  }
  assert.deepEqual(input,saved);
});

test("calibration accepts the powered rear filter, reads vibration frequency, and rejects a different nearby action", () => {
  const calibrated = p(10,2,2), cmp = p(11,2,2);
  const trial = new RedstoneTrial([block(9,2,2,"daylight_detector"),block(10,2,2,"calibrated_sculk_sensor[facing=east]"),
    block(11,2,2,"comparator[facing=west,mode=compare]"),block(17,2,2,"target"),block(18,2,2,"lever[powered=false]")]);
  trial.setDaylight(10);
  trial.advanceGameTicks(1);
  trial.use(p(17,2,2));
  assert.equal(trial.sensorAt(calibrated).phase,"inactive");
  trial.use(p(18,2,2));
  trial.advanceGameTicks(8);
  assert.deepEqual(trial.sensorAt(calibrated), {phase:"active",power:8,frequency:10});
  trial.advanceGameTicks(4);
  assert.equal(trial.levels.get("11,2,2"), 10);
  assert.match(trial.stateAt(cmp), /powered=true/);
  trial.advanceGameTicks(6);
  assert.equal(trial.sensorAt(calibrated).phase,"cooldown");
});

test("a powered TNT cell turns to air while fusing, explodes after 80 game ticks and starts a deterministic chain fuse", () => {
  const input = [block(2,2,2,"lever[powered=false]"), block(3,2,2,"tnt"), block(6,2,2,"cobblestone"),
    block(7,2,2,"cobblestone"),block(5,2,2,"obsidian"),block(3,2,5,"tnt")];
  const saved = structuredClone(input);
  const trial = new RedstoneTrial(input);
  const source = p(3,2,2), chain = p(3,2,5);
  trial.advanceGameTicks(1);
  const initial = trial.previewWorld();
  trial.use(p(2,2,2));
  trial.advanceGameTicks(1);
  assert.equal(trial.stateAt(source), "minecraft:air");
  assert.equal(trial.fuseTicksAt(source), 80);
  assert.equal(trial.damaged, false);
  assert(trial.previewWorld().some(({x,y,z,state}) => x===3 && y===2 && z===2 && state==="minecraft:tnt"));
  const fusing = trial.previewWorld();
  assert.notStrictEqual(fusing, initial);
  assert.deepEqual(trial.drainSounds().map(event=>event.kind), ["fuse"]);
  trial.advanceGameTicks(79);
  assert.equal(trial.fuseTicksAt(source), 1);
  assert.strictEqual(trial.previewWorld(), fusing);
  assert.equal(trial.stateAt(p(6,2,2)), "minecraft:cobblestone");
  assert.equal(trial.stateAt(chain), "minecraft:tnt");
  trial.advanceGameTicks(1);
  assert.equal(trial.fuseTicksAt(source), undefined);
  assert.equal(trial.fuseTicksAt(chain), 18);
  assert.equal(trial.stateAt(chain), "minecraft:air");
  assert.equal(trial.stateAt(p(6,2,2)), "minecraft:air");
  assert.equal(trial.stateAt(p(7,2,2)), "minecraft:cobblestone");
  assert.equal(trial.stateAt(p(5,2,2)), "minecraft:obsidian");
  assert.equal(trial.damaged, true);
  const exploded = trial.previewWorld();
  assert.notStrictEqual(exploded, fusing);
  assert.equal(exploded.filter(({state}) => state === "minecraft:tnt").length, 1);
  assert.deepEqual(trial.drainSounds().map(event=>event.kind), ["explode","fuse"]);
  trial.advanceGameTicks(18);
  assert.equal(trial.fuseTicksAt(chain), undefined);
  assert(!trial.previewWorld().some(({state}) => state === "minecraft:tnt"));
  assert.deepEqual(trial.drainSounds().map(event=>event.kind), ["explode"]);
  assert.deepEqual(input,saved);
});

test("piston motion invalidates the preview through breakage, extension, and settled retraction", () => {
  const input = [block(0,1,0,"lever[powered=false]"), block(1,1,0,"sticky_piston[facing=east,extended=false]"),
    block(2,1,0,"sand"), block(3,1,0,"redstone_wire")];
  const trial = new RedstoneTrial(input);
  const initial = trial.previewWorld();
  const at = (preview, x) => preview.find(block => block.x === x)?.state;
  trial.trigger("0,1,0");
  trial.step();
  const moving = trial.previewWorld();
  assert.notStrictEqual(moving, initial);
  assert.match(at(moving, 2), /moving_piston/);
  assert.match(at(moving, 3), /moving_piston/);
  assert.equal(trial.damaged, true);
  trial.step();
  const extended = trial.previewWorld();
  assert.match(at(extended, 2), /piston_head/);
  assert.equal(at(extended, 3), "minecraft:sand");
  trial.trigger("0,1,0");
  trial.step();
  assert.match(at(trial.previewWorld(), 2), /moving_piston/);
  trial.step();
  const retracted = trial.previewWorld();
  assert.match(at(retracted, 1), /extended=false/);
  assert.equal(at(retracted, 2), "minecraft:sand");
  assert.equal(at(retracted, 3), undefined);
});

test("note events use material, mute under solid cover, honor a mob head override and leave the selected pitch intact", () => {
  const input = [block(1,1,1,"gold_block"),block(1,2,1,"note_block[note=9]"),
    block(2,2,1,"note_block[note=7]"),block(2,3,1,"stone"),block(3,2,1,"note_block[note=4]"),
    block(3,3,1,"creeper_head"),block(0,2,1,"lever[powered=false]")];
  const original = structuredClone(input);
  const trial = new RedstoneTrial(input);
  const gold = p(1,2,1), muted = p(2,2,1), head = p(3,2,1);
  for (const cell of [gold,muted,head]) assert.equal(trial.use(cell), true);
  assert.deepEqual(trial.noteAt(gold), {note:9,instrument:"bell",tunable:true,muted:false});
  assert.deepEqual(trial.noteAt(muted), {note:7,instrument:null,tunable:false,muted:true});
  assert.deepEqual(trial.noteAt(head), {note:4,instrument:"creeper",tunable:false,muted:false});
  assert.deepEqual(trial.drainSounds(), [
    {cell:gold,kind:"note",note:9,instrument:"bell",tunable:true},
    {cell:head,kind:"note",note:4,instrument:"creeper",tunable:false},
  ]);
  assert.equal(noteFrequency(12,"bell"),1480);
  assert.equal(noteFrequency(12,"bass"),92.5);
  assert.equal(trial.stateAt(gold),"minecraft:note_block[note=9,powered=false]");
  trial.use(p(0,2,1));
  assert.deepEqual(trial.drainSounds(), [{cell:gold,kind:"note",note:9,instrument:"bell",tunable:true}]);
  assert.equal(trial.stateAt(gold),"minecraft:note_block[note=9,powered=true]");
  assert.deepEqual(input,original);
});
