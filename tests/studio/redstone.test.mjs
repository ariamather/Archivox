import { test } from "node:test";
import assert from "node:assert/strict";
import { overlayPageScene } from "../../apps/studio/src/editor/viewportPageScene.ts";
import { RedstoneTrial, scanCircuit } from "../../apps/studio/src/redstone.ts";
import { ScenePageIndex } from "../../packages/core/src/index.ts";
import { arrayPageScene } from "../../apps/studio/src/projectSceneProjection.ts";
const block=(x,state,z=0)=>({x,y:1,z,state:"minecraft:"+state});
const queryToken = { projectId: "query-redstone", confirmedGeneration: 4, confirmedRevision: 7,
  draftRevision: 8, blockRevision: 3, cursor: 2 };

test("a 589,824-cell trial only scans the lever page and publishes sparse previews", () => {
  const lever = { x: 16, y: 1, z: 16, state: "minecraft:lever[powered=false]" };
  const base = new ScenePageIndex({ forEachBlock(visit) {
    for (let x = 0; x < 192; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 192; z++) {
      visit(x === lever.x && y === lever.y && z === lever.z ? lever : { x, y, z, state: "minecraft:stone" });
    }
  } }, queryToken).handle();
  const scans = new Set();
  let ids = 0, paletteReads = 0, pageBlockReads = 0, pointReads = 0;
  const noWorldScan = () => assert.fail("unexpected full-world traversal");
  const query = { ...base, forEachBlock: noWorldScan, forEachInBounds: noWorldScan, exportSnapshot: noWorldScan,
    blockAt(...coords) { pointReads++; return base.blockAt(...coords); },
    pageAt(px, py, pz) {
      const page = base.pageAt(px, py, pz);
      return page && { ...page,
        stateForId(id) { paletteReads++; return page.stateForId(id); },
        stateIdAt(index) { ids++; scans.add(`${px},${py},${pz}`); return page.stateIdAt(index); },
        blockAt(index) { pageBlockReads++; return page.blockAt(index); },
      };
    },
  };
  const trial = new RedstoneTrial(query);
  assert.equal(trial.nodes.size, 1);
  assert.equal(trial.world.size, 589_824);
  assert.deepEqual([...scans], ["1,0,1"]);
  assert.equal(paletteReads, 145);
  assert.equal(ids, 4_096);
  assert.equal(pageBlockReads, 1);
  assert.deepEqual(trial.previewViewport(), []);
  trial.trigger("16,1,16");
  const lit = trial.previewViewport();
  assert.deepEqual(lit, [{ ...lever, state: "minecraft:lever[powered=true]" }]);
  trial.advanceGameTicks(120);
  assert.strictEqual(trial.previewViewport(), lit);
  assert.equal(pageBlockReads, 1);
  assert.ok(pointReads < 20);
  assert.equal(base.blockAt(16, 1, 16).state, lever.state);
});

test("query-backed piston previews preserve project pages and restore their sparse changes", () => {
  const blocks = [block(14, "lever[powered=false]"), block(15, "piston[facing=east,extended=false]"),
    block(16, "stone"), block(48, "gold_block")];
  const source = arrayPageScene(blocks, queryToken);
  const trial = new RedstoneTrial(source.query);
  const arrayTrial = new RedstoneTrial(blocks);
  const comparable = rows => [...rows].sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
  assert.deepEqual(comparable(trial.previewWorld()), comparable(arrayTrial.previewWorld()));
  trial.world.set("alias", blocks[3]);
  assert.equal(trial.previewWorld().length, 5);
  assert.deepEqual(trial.previewViewport(), []);
  trial.world.delete("alias");
  assert.equal(trial.previewWorld().length, 4);
  const off = overlayPageScene(source, trial.previewViewport());
  assert.strictEqual(off, source);
  trial.trigger("14,1,0");
  arrayTrial.trigger("14,1,0");
  trial.advanceGameTicks(2);
  arrayTrial.advanceGameTicks(2);
  const moving = overlayPageScene(source, trial.previewViewport(), off);
  assert.equal(moving.query.blockCount, 5);
  assert.equal(moving.query.layerCount(1), 5);
  assert.deepEqual([...moving.effectsSince(off).dirtyPages].sort(), ["0,0,-1", "0,0,0", "1,0,-1", "1,0,0"]);
  assert.strictEqual(moving.query.pageAt(3, 0, 0), source.query.pageAt(3, 0, 0));
  assert.match(moving.query.blockAt(16, 1, 0).state, /moving_piston/);
  assert.equal(source.query.blockAt(16, 1, 0).state, "minecraft:stone");
  trial.advanceGameTicks(2);
  arrayTrial.advanceGameTicks(2);
  const settled = overlayPageScene(source, trial.previewViewport(), moving);
  assert.equal(settled.query.blockAt(17, 1, 0).state, "minecraft:stone");
  assert.deepEqual(comparable(trial.previewWorld()), comparable(arrayTrial.previewWorld()));
  const rows = [];
  settled.query.forEachInBounds({ minX: 14, minY: 1, minZ: 0, maxX: 48, maxY: 1, maxZ: 0 }, row => rows.push(row));
  assert.deepEqual(comparable(rows), comparable(trial.previewWorld()));

  const restored = overlayPageScene(source, [], settled);
  assert.equal(restored.query.blockAt(17, 1, 0), undefined);
  assert.equal(restored.query.blockAt(16, 1, 0).state, "minecraft:stone");
  assert.equal(restored.effectsSince(settled).removed, 1);

  trial.world.delete("48,1,0");
  const withoutGold = overlayPageScene(source, trial.previewViewport(), settled);
  assert.equal(withoutGold.query.pageAt(3, 0, 0), undefined);
  assert.deepEqual([...withoutGold.query.pageKeys()], ["0,0,0", "1,0,0"]);
  assert.equal(withoutGold.effectsSince(settled).removed, 1);
  assert.equal(trial.world.delete("48,1,0"), false);
  trial.world.set("48,1,0", block(48, "diamond_block"));
  assert.equal(trial.previewWorld().find(row => row.x === 48).state, "minecraft:diamond_block");
  trial.levels.set("14,1,0", 0);
  assert.equal(trial.previewViewport().some(row => row.x === 14), false);
  trial.world.clear();
  assert.equal(trial.world.size, 0);
  assert.deepEqual(trial.previewWorld(), []);
});
test("flat redstone trial propagates directional signals, respects repeater/lamp delay and preserves the project",()=>{
  const blocks=[block(0,"lever[powered=false]"),block(1,"redstone_wire"),block(2,"redstone_wire"),
    block(3,"repeater[facing=west,delay=2,powered=false]"),block(4,"redstone_lamp[lit=false]"),block(3,"redstone_lamp[lit=false]",1)];
  const initial=structuredClone(blocks); const t=new RedstoneTrial(blocks);
  t.trigger("0,1,0");assert.equal(t.levels.get("1,1,0"),15);assert.equal(t.levels.get("2,1,0"),14);
  t.step();assert.match(t.preview(blocks[4]).state,/lit=false/);t.step();assert.match(t.preview(blocks[4]).state,/lit=true/);
  assert.match(t.preview(blocks[5]).state,/lit=false/);t.trigger("0,1,0");t.step();t.step();t.step();
  assert.match(t.preview(blocks[4]).state,/lit=true/);t.step();assert.match(t.preview(blocks[4]).state,/lit=false/);
  assert.deepEqual(blocks,initial);
});
test("subtraction comparator reads its sides independently of its rear input",()=>{
  const trial=new RedstoneTrial([block(0,"redstone_block"),block(1,"redstone_wire"),block(2,"comparator[facing=west,mode=subtract]"),
    block(3,"redstone_lamp"),block(2,"light_weighted_pressure_plate",1)]);
  trial.step();assert.equal(trial.levels.get("2,1,0"),15);trial.trigger("2,1,1");trial.step();assert.equal(trial.levels.get("2,1,0"),14);
});

test("preflight agrees with the trial on interactive states and the last block at each cell", () => {
  const inert = [block(0, "stone"), block(1, "moving_piston"), block(2, "piston[facing=east,facing=west]"),
    block(3, "note_block\n"), { ...block(4, "stone"), state: "mod:oak_pressure_plate" },
    { ...block(5, "stone"), state: "mod:tripwire" }, block(6, "not_a_pressure_plate[malformed]")];
  const negative = scanCircuit(inert);
  assert.equal(negative.hasCandidates, false);
  assert.equal(negative.stepCells.size, 0);
  assert.strictEqual(scanCircuit(inert), negative);
  assert.equal(new RedstoneTrial(inert).nodes.size, 0);

  for (const state of ["oak_door", "trapped_chest", "note_block", "piston", "bell", "daylight_detector", "tnt"]) {
    const input = [...inert, block(7, state)];
    assert.equal(scanCircuit(input).hasCandidates, true, state);
    assert.equal(new RedstoneTrial(input).nodes.size, 1, state);
  }
  const replaced = [block(7, "lever"), ...inert, block(7, "stone")];
  assert.equal(scanCircuit(replaced).hasCandidates, false);
  const walking = [...inert, block(7, "stone_pressure_plate"), block(8, "tripwire[attached=false]"),
    block(9, "tripwire"), block(9, "tripwire_hook")];
  assert.deepEqual([...scanCircuit(walking).stepCells], ["7,1,0", "8,1,0"]);
});

test("steady powered dust and game-only changes preserve the preview without walking the world", () => {
  const input = [block(0, "redstone_block"), block(1, "redstone_wire"), block(2, "redstone_wire"),
    block(3, "chest"), block(4, "note_block")];
  const trial = new RedstoneTrial(input);
  const initial = trial.previewWorld();
  const viewport = trial.previewViewport();
  const iterator = trial.world[Symbol.iterator];
  let iterations = 0;
  trial.world[Symbol.iterator] = function () { iterations++; return iterator.call(this); };
  assert.equal(trial.use(input[3]), true);
  assert.equal(trial.itemsAt(input[3]), 1);
  assert.equal(trial.use(input[4]), true);
  trial.advanceGameTicks(120);
  assert.equal(trial.gameTick, 120);
  assert.strictEqual(trial.previewWorld(), initial);
  assert.strictEqual(trial.previewViewport(), viewport);
  assert.equal(iterations, 0);
});

test("a single lever shares all unchanged ordinary blocks with the original scene", () => {
  const input = [block(0, "lever[powered=false]"), ...Array.from({ length: 256 }, (_, i) => block(i + 1, "stone"))];
  const trial = new RedstoneTrial(input);
  const first = trial.previewWorld();
  const viewport = trial.previewViewport();
  for (const [index, original] of input.entries()) {
    assert.strictEqual(trial.preview(original), original);
    assert.strictEqual(trial.world.get(`${index},1,0`), original);
    assert.strictEqual(first[index], original);
    assert.strictEqual(viewport[index], original);
    assert.equal(Object.isFrozen(original), false);
  }

  trial.trigger("0,1,0");
  const powered = trial.previewWorld();
  const poweredViewport = trial.previewViewport();
  assert.notStrictEqual(powered, first);
  assert.notStrictEqual(trial.preview(input[0]), input[0]);
  assert.match(powered[0].state, /powered=true/);
  assert.strictEqual(powered[1], input[1]);
  assert.strictEqual(poweredViewport[1], input[1]);
  trial.trigger("0,1,0");
  trial.trigger("0,1,0");
  assert.strictEqual(trial.previewWorld(), powered);
  assert.strictEqual(trial.previewViewport(), poweredViewport);
});

test("public preview projections remain writable without changing viewport projections or entity bytes", () => {
  const input = [{ ...block(0, "lever"), entity: Uint8Array.of(1) }, { ...block(1, "chest"), entity: Uint8Array.of(2) }];
  const trial = new RedstoneTrial(input);
  const rawChest = trial.world.get("1,1,0");
  assert.strictEqual(trial.preview(rawChest), rawChest);
  const direct = trial.preview(trial.world.get("0,1,0"));
  direct.entity[0] = 9;
  assert.equal(trial.world.get("0,1,0").entity[0], 1);

  const first = trial.previewWorld();
  const viewport = trial.previewViewport();
  first[0].state = "minecraft:dirt";
  first[1].entity = Uint8Array.of(3);
  viewport[1].entity[0] = 4;
  input[1].entity[0] = 5;
  assert.equal(rawChest.entity[0], 2);
  assert.match(viewport[0].state, /powered=false/);
  assert.equal(viewport[1].entity[0], 2);
  assert.strictEqual(trial.previewViewport(), viewport);
  const repaired = trial.previewWorld();
  assert.notStrictEqual(repaired, first);
  assert.match(repaired[0].state, /powered=false/);
  assert.equal(repaired[1].entity[0], 2);
  assert.strictEqual(trial.previewWorld(), repaired);
});

test("public world and level Map writes invalidate both previews", () => {
  const lever = block(0, "lever[powered=false]");
  const trial = new RedstoneTrial([lever, block(1, "stone")]);
  const { levels, world } = trial;
  const worldKey = "1,1,0", levelKey = "0,1,0";
  assert(levels instanceof Map && world instanceof Map);
  assert.strictEqual(trial.previewWorld()[0], lever);
  assert.strictEqual(levels.set(levelKey, 15), levels);
  assert.match(trial.previewViewport()[0].state, /powered=true/);
  assert.match(trial.previewWorld()[0].state, /powered=true/);
  assert.equal(levels.delete(levelKey), true);
  assert.match(trial.previewWorld()[0].state, /powered=false/);
  levels.set(levelKey, 15);
  trial.previewViewport();
  levels.clear();
  assert.match(trial.previewViewport()[0].state, /powered=false/);

  const dirt = block(1, "dirt");
  assert.strictEqual(world.set(worldKey, dirt), world);
  assert.strictEqual(trial.previewViewport()[1], dirt);
  assert.strictEqual(trial.previewWorld()[1], dirt);
  world.set("alias", lever);
  levels.set(levelKey, 15);
  assert.match(trial.previewWorld()[2].state, /powered=true/);
  assert.equal(world.delete(worldKey), true);
  assert.equal(trial.previewViewport().length, 2);
  world.clear();
  assert.deepEqual(trial.previewWorld(), []);
});
