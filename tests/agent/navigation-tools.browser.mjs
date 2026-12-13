import { writeVerifyMarker } from "../verify-marker.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

const title = "漫游、导览与红石验收";
const p = (x, y, z) => ({ x, y, z });
const block = (x, y, z, id) => ({ ...p(x, y, z), state: "minecraft:" + id });
const spawn = { ...p(3, 1, 5), facing: "east" };
const stops = [
  { position: p(3.5, 2.5, 5.5), target: p(3.5, 2.5, 7.5), hold: 0.4, fov: 44, label: "入口" },
  { position: p(3.5, 2.5, 7.5), target: p(6.5, 2.5, 7.5), travel: 0.7, hold: 0, fov: 65, label: "转角" },
  { position: p(6.5, 2.5, 7.5), target: p(7.5, 2.5, 8), travel: 0.7, hold: 0.4, label: "南厅" },
];
const lever = p(1, 1, 1), piston = p(2, 1, 1), head = p(3, 1, 1), moved = p(4, 1, 1);
const buttonCell = p(1,1,8), lamp = p(2,1,8);

function makeFixture() {
  const blocks = [];
  for (let x = 2; x <= 8; x++) for (let z = 2; z <= 8; z++) blocks.push(block(x, 0, z, "stone"));
  blocks.push(block(5, 1, 5, "stone_bricks"), block(5, 2, 5, "stone_bricks"), block(5, 3, 5, "stone_bricks"),
    block(1, 1, 1, "lever[powered=false]"), block(2, 1, 1, "sticky_piston[extended=false,facing=east]"),
    block(3, 1, 1, "cobblestone"), block(1,1,8,"stone_button[powered=false]"), block(2,1,8,"redstone_lamp[lit=false]"));
  const snapshot = new SceneHistory(blocks).exportSnapshot();
  const bytes = encodeProjectFile({ sourceProjectId: "nav-acceptance", sourceRevision: 1, title,
    size: { width: 10, height: 8, length: 10 }, snapshot, assets: [] });
  return { bytes: Buffer.from(bytes), snapshot };
}

const guard = ({ projectId, revision, contextRevision }) => ({
  projectId, revision, contextRevision,
});

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const sample = makeFixture();
    await page.goto(base);
    await saved(page);
    await page.getByLabel("选择蓝图或工程包").setInputFiles({
      name: "navigation-tools.voxelproj", mimeType: "application/octet-stream", buffer: sample.bytes,
    });
    await button(page, "作为独立副本打开").click();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const mcp = await authorizeWorkspace(page, base, title);
    const actions = (await mcp.read("domain_describe", { domain: "navigation" })).items.map(item => item.action);
    for (const name of ["set_spawn", "walk", "set_tour", "tour", "check_tour", "play_tour"]) assert(actions.includes(name));
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "tour", args: {  } })).stops, null);
    await mcp.read("domain_call", { domain: "navigation", action: "play_tour", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards } }, true);
    const initial = guard(await mcp.read("scene_context"));
    await mcp.read("domain_call", { domain: "navigation", action: "set_spawn", args: { opId: crypto.randomUUID(), guards: initial, spawn: { ...spawn, x: 0 } } }, true);
    const placed = await mcp.read("domain_call", { domain: "navigation", action: "set_spawn", args: { opId: crypto.randomUUID(), guards: initial, spawn } });
    assert.deepEqual(placed.spawn, spawn);
    assert.deepEqual(placed.feet, p(3.5, 1, 5.5));
    const crossing = [{ ...stops[0] }, { ...stops[1], position: p(6.5, 2.5, 5.5) }];
    const blocked = await mcp.read("domain_call", { domain: "navigation", action: "check_tour", args: { stops: crossing } });
    assert.equal(blocked.clear, false);
    assert(blocked.collisions.some(collision => collision.at.x === 5));
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "check_tour", args: { stops: [crossing[0], { ...crossing[1], travel: 0 }] } })).clear, true);
    await mcp.read("domain_call", { domain: "navigation", action: "set_tour", args: { opId: crypto.randomUUID(), guards: initial, stops } }, true);
    const savedRoute = await mcp.read("domain_call", { domain: "navigation", action: "set_tour", args: { opId: crypto.randomUUID(), guards: guard(await mcp.read("scene_context")), stops } });
    assert.equal(savedRoute.route.stops, 3);
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "check_tour", args: {  } })).clear, true);
    const route = await mcp.read("domain_call", { domain: "navigation", action: "tour", args: {  } });
    const normalizedStops = stops.map(stop => ({ ...stop, look: 0 }));
    assert.deepEqual(route.stops, normalizedStops);
    assert.equal(route.timeline[1].hold, undefined);
    assert.equal(route.timeline[1].arrival, route.timeline[1].end);

    const walk = await mcp.read("domain_call", { domain: "navigation", action: "walk", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards } });
    assert.equal(walk.source, "agent");
    assert.deepEqual(walk.feet, p(3.5, 1, 5.5));
    await mcp.read("domain_call", { domain: "navigation", action: "walk", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards } }, true);
    const location = page.getByLabel("漫游位置");
    await expect(location).toContainText("X 3.50");
    await page.keyboard.down("KeyW");
    const walkX = async () => Number((await location.textContent()).match(/X ([\d.]+)/u)[1]);
    try {
      await expect.poll(walkX).toBeGreaterThan(4.3);
      // Keep walking long enough to pass the wall if collision were disabled.
      await page.waitForTimeout(600);
    } finally { await page.keyboard.up("KeyW"); }
    const wallContact = await walkX();
    assert(wallContact > 4.5 && wallContact < 4.73, `walk stopped at x=${wallContact}`);
    await page.keyboard.press("Escape");
    await expect(location).toHaveCount(0);
    assert.deepEqual((await mcp.read("domain_call", { domain: "navigation", action: "walk", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards } })).feet, p(3.5,1,5.5));
    await expect(location).toContainText("X 3.50");
    await page.keyboard.press("Escape");
    await expect(location).toHaveCount(0);

    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "play_tour", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, kind: "route" } })).status, "playing");
    await expect(button(page, "停止导览")).toBeVisible();
    await button(page, "暂停导览").click();
    await expect(button(page, "继续导览")).toBeVisible();
    await page.getByRole("combobox", { name: "导览播放速度" }).selectOption("2");
    await expect(page.getByRole("slider", { name: "导览播放进度" })).toBeVisible();
    await button(page, "停止导览").click();
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "play_tour", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, kind: "cutaway", seconds: 4 } })).status, "playing");
    await expect(button(page, "停止导览")).toBeVisible();
    await button(page, "停止导览").click();
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "play_tour", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, kind: "reveal", seconds: 4 } })).status, "playing");
    await expect(button(page, "停止导览")).toBeVisible();
    await button(page, "停止导览").click();
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "play_tour", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, kind: "route", record: true } })).status, "rendering");
    await button(page, "取消导出").click();
    await expect(page.getByText("已取消 MP4 导出。")).toBeVisible();
    const download = page.waitForEvent("download", { timeout: 45000 });
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "play_tour", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, kind: "route", record: true } })).status, "rendering");
    const film = await readFile(await (await download).path());
    assert.equal(film.subarray(4, 8).toString(), "ftyp");
    assert(film.length > 1000);
    const tkhd = film.indexOf(Buffer.from("tkhd"));
    assert(tkhd > 0);
    const end = tkhd - 4 + film.readUInt32BE(tkhd - 4);
    assert.deepEqual([film.readUInt32BE(end - 8) / 65536, film.readUInt32BE(end - 4) / 65536], [1920, 1080]);
    const mdhd = film.indexOf(Buffer.from("mdhd")), stts = film.indexOf(Buffer.from("stts"));
    assert(mdhd > 0 && stts > 0);
    const timescale = film.readUInt32BE(mdhd + (film[mdhd + 4] === 1 ? 24 : 16));
    assert.equal(timescale / film.readUInt32BE(stts + 16), 30);

    const beforeTimer = await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { action: "status" } });
    assert.equal(beforeTimer.status.mode, "running");
    await expect.poll(async () => (await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { action: "status" } })).status.tick).toBeGreaterThan(beforeTimer.status.tick);
    const paused = await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "pause" } });
    assert.equal(paused.status.mode, "paused");
    assert(paused.status.components > 0);
    const initialTrial = await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "reset" } });
    assert.equal(initialTrial.status.mode, "paused");
    assert.equal(initialTrial.status.tick, 1);
    const used = await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "use", cell: lever, cells:[head] } });
    assert.equal(used.used, true);
    assert.equal(used.status.tick, 2);
    assert.match(used.cells[0].state, /^moving_piston/u);
    const dynamic = await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "step", ticks: 2, cells: [piston, head, moved] } });
    assert.equal(dynamic.status.tick, used.status.tick + 2);
    assert.equal(dynamic.status.mode, "paused");
    assert.match(dynamic.cells[0].state, /extended=true/u);
    assert.match(dynamic.cells[1].state, /piston_head/u);
    assert.equal(dynamic.cells[2].state, "cobblestone");
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "use", cell: buttonCell, cells:[lamp] } })).used, true);
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "use", cell: buttonCell } })).used, false);
    assert.equal((await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "start", tps: 40, cells:[lamp] } })).status.mode, "running");
    await expect.poll(async () => (await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { action: "status", cells:[lamp] } })).cells[0].state)
      .toMatch(/lit=false/u);
    await page.getByText("红石试运行", { exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "启用试运行" })).toBeChecked();
    assert.deepEqual(await exportSnapshot(page), sample.snapshot);
    await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "pause" } });
    const reset = await mcp.read("domain_call", { domain: "navigation", action: "redstone", args: { opId: crypto.randomUUID(), guards: (await mcp.read("scene_context")).guards, action: "reset", cells: [head, moved] } });
    assert.equal(reset.status.mode, "paused");
    assert.equal(reset.status.tick, 1);
    assert.equal(reset.cells[0].state, "cobblestone");
    assert.equal(reset.cells[1].state, null);

    await page.reload();
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    const reopened = await authorizeWorkspace(page, base, title);
    assert.deepEqual((await reopened.read("domain_call", { domain: "navigation", action: "tour", args: {  } })).stops, normalizedStops);
    assert.deepEqual((await reopened.read("domain_call", { domain: "navigation", action: "walk", args: { opId: crypto.randomUUID(), guards: (await reopened.read("scene_context")).guards } })).spawn, spawn);
    assert.deepEqual(await exportSnapshot(page), sample.snapshot);
    console.log("Chrome OAuth MCP: spawn and return, walk collision, authored and automatic tour, 1080p MP4, redstone timer and component linkage, unchanged snapshot and reload.");
  } finally { await context.close(); }
});

await writeVerifyMarker(import.meta.url);
