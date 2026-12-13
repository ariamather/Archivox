import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "红石专项验收";
const p = (x,y,z) => ({x,y,z});
const block = (x,y,z,state) => ({...p(x,y,z),state:"minecraft:"+state});
const trigger = p(2,2,2), sensor = p(5,2,2), distant = p(11,2,2);
const detonator = p(2,2,14), charge = p(3,2,14), chain = p(3,2,17);
const rubble = p(6,2,14), outside = p(7,2,14), shield = p(5,2,14);
const gold = p(1,2,25), muted = p(2,2,25), head = p(3,2,25);
const blocks = [
  block(2,2,2,"lever[powered=false]"),block(5,2,2,"sculk_sensor"),block(11,2,2,"sculk_sensor"),
  block(2,2,14,"lever[powered=false]"),block(3,2,14,"tnt"),block(3,2,17,"tnt"),
  block(6,2,14,"cobblestone"),block(7,2,14,"cobblestone"),block(5,2,14,"obsidian"),
  block(1,1,25,"gold_block"),block(1,2,25,"note_block[note=9]"),
  block(2,2,25,"note_block[note=7]"),block(2,3,25,"stone"),
  block(3,2,25,"note_block[note=4]"),block(3,3,25,"creeper_head"),
];
const snapshot = new SceneHistory(blocks).exportSnapshot();
const fixture = encodeProjectFile({sourceProjectId:"circuit-effects",sourceRevision:1,
  title, size:{width:32,height:10,length:32}, snapshot, assets:[]});

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport:{ width:1440,height:900 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.addInitScript(() => {
      const setValue = AudioParam.prototype.setValueAtTime;
      window.circuitFrequencies = [];
      AudioParam.prototype.setValueAtTime = function(value,time) {
        if (value >= 30) window.circuitFrequencies.push(value);
        return setValue.call(this,value,time);
      };
    });
    await page.goto(base);
    await saved(page);
    await page.getByLabel("选择蓝图或工程包").setInputFiles({name:"redstone-effects.voxelproj",
      mimeType:"application/octet-stream", buffer:Buffer.from(fixture)});
    await button(page,"作为独立副本打开").click();
    await expect(page.getByRole("heading",{name:title,exact:true})).toBeVisible();
    const api = await authorizeWorkspace(page,base,title);
    const projectBefore = await api.read("scene_state");
    const scopeBefore = await api.read("scene_context");
    const run = (action, args = {}) => api.read("domain_call", { domain: "navigation", action: "redstone", args: {
      ...(action === "status" ? {} : { opId: crypto.randomUUID(), guards: scopeBefore.guards }), action, ...args,
    } });
    const step = (ticks,cells) => run("step",{ticks,cells});
    const inspect = (...cells) => run("status",{cells});
    await run("pause");
    await run("reset");
    const pressed = await run("use",{cell:trigger,cells:[sensor,distant]});
    assert.equal(pressed.status.tick,2);
    assert.deepEqual(pressed.cells.map(({state})=>state), [
      "sculk_sensor[power=0,sculk_sensor_phase=active]", "sculk_sensor[power=0,sculk_sensor_phase=inactive]",
    ]);
    const vibrating = await step(2,[sensor]);
    assert.deepEqual(vibrating.cells[0].sensor,{phase:"active",power:10,frequency:10});
    assert(vibrating.active.some(entry=>entry.cell.x===sensor.x && entry.cell.z===sensor.z && entry.power===10));
    assert.deepEqual((await step(30,[sensor])).cells[0].sensor,{phase:"cooldown",power:0,frequency:10});
    assert.equal((await step(10,[sensor])).cells[0].sensor.phase,"inactive");
    assert.equal((await run("use",{cell:sensor})).used,false);

    await run("reset");
    const ignited = await run("use",{cell:detonator,cells:[charge,chain,rubble]});
    assert.equal(ignited.status.damaged,false);
    assert.equal(ignited.cells[0].state,"air");
    assert.equal(ignited.cells[0].fuseTicks,80);
    assert.equal(ignited.cells[1].state,"tnt");
    const preBlast = await step(79,[charge,chain,rubble]);
    assert.equal(preBlast.cells[0].fuseTicks,1);
    assert.equal(preBlast.cells[2].state,"cobblestone");
    const blast = await step(1,[charge,chain,rubble,shield,outside]);
    assert.equal(blast.status.damaged,true);
    assert.deepEqual(blast.cells.map(({state})=>state),["air","air","air","obsidian","cobblestone"]);
    assert.equal(blast.cells[0].fuseTicks,undefined);
    assert.equal(blast.cells[1].fuseTicks,27);
    const chained = await step(27,[chain]);
    assert.equal(chained.cells[0].fuseTicks,undefined);

    await page.evaluate(() => { window.circuitFrequencies.length = 0; });
    for (const cell of [gold,muted,head]) assert.equal((await run("use",{cell})).used,true);
    const notes = await inspect(gold,muted,head);
    assert.deepEqual(notes.cells.map(({noteBlock})=>noteBlock),[
      {note:9,instrument:"bell",tunable:true,muted:false},
      {note:7,instrument:null,tunable:false,muted:true},
      {note:4,instrument:"creeper",tunable:false,muted:false},
    ]);
    assert.deepEqual(notes.cells.map(({state})=>state),[9,7,4].map(note=>`note_block[note=${note},powered=false]`));
    const tones = await page.evaluate(() => window.circuitFrequencies);
    assert.equal(tones.length,2);
    assert(Math.abs(tones[0]-185*2**(9/12+2))<1e-6);
    assert(Math.abs(tones[1]-185*2**(4/12))<1e-6);
    assert.deepEqual(await exportSnapshot(page),snapshot);
    assert.deepEqual(await api.read("scene_state"),projectBefore);
    const scopeAfter = await api.read("scene_context");
    assert.equal(scopeAfter.contextRevision,scopeBefore.contextRevision);
    assert.equal(scopeAfter.restricted,scopeBefore.restricted);
    const reset = await run("reset",{cells:[charge,chain,rubble,sensor]});
    assert.equal(reset.status.damaged,false);
    assert.deepEqual(reset.cells.map(({state})=>state),["tnt","tnt","cobblestone","sculk_sensor[power=0,sculk_sensor_phase=inactive]"]);
    console.log("Chrome OAuth MCP: measured sculk phases, TNT fuse and chain, scheduled note pitches, and no change to saved voxels, revision or access scope.");
  } finally { await context.close(); }
});

await writeVerifyMarker(import.meta.url);
