import { writeVerifyMarker } from "../verify-marker.mjs";
import { authoredShellGraph } from "../studio/workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import { vanillaUrl } from "../../apps/studio/src/resourceLibrary.ts";
import { parseBlockState } from "../../packages/mod-resources/src/index.ts";
import { authorizeWorkspace, button, openWorkflow, expect, saved, withStudioBrowser } from "./browser-harness.mjs";
import { guards } from "./create-agent-fixture.mjs";

const { VANILLA_JAR, VOXEL_DECORATIVE_BLOCKS_JAR, VOXEL_ANOTHER_FURNITURE_JAR } = process.env;
const archives = [VOXEL_DECORATIVE_BLOCKS_JAR, VOXEL_ANOTHER_FURNITURE_JAR];
assert(VANILLA_JAR && archives.every(Boolean), "Pass the official vanilla, Decorative Blocks and Another Furniture fixtures.");

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const vanilla = await readFile(VANILLA_JAR);
  await context.route(vanillaUrl, route => route.fulfill({ body: vanilla, headers: { "Access-Control-Allow-Origin": "*" } }));
  try {
    const page = await context.newPage();
    await page.goto(base);
    await saved(page);
    const title = "本地模组目录验收";
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill(title);
    await button(page, "创建工程").click();
    await saved(page);
    await button(page, "材料").click();
    const library = page.locator(".mod-resources");
    await library.locator("summary").click();
    await expect(library.locator(".mod-catalog-file")).toContainText("Minecraft Java 1.20.1", { timeout: 45_000 });
    await page.getByLabel("选择模组 JAR").setInputFiles(archives);
    for (const archive of archives) await expect(library.locator(".mod-catalog-file")).toContainText(basename(archive), { timeout: 45_000 });

    const client = await authorizeWorkspace(page, base, title);
    const tools = (await client.rpc("tools/list", {})).tools;
    assert(tools.some(tool => tool.name === "domain_call"));
    assert((await client.read("domain_describe", { domain: "materials" })).items.some(action => action.action === "search"));
    assert((await client.read("domain_describe", { domain: "workflow" })).items.some(action => action.action === "step"));
    const samples = [
      { id: "decorative_blocks:oak_support", en: "Oak Support", zh: "橡木支架", category: "wood", form: "support" },
      { id: "another_furniture:oak_table", en: "Oak Table", zh: "橡木木桌", category: "detail", form: "table" },
    ];
    const rows = [];
    for (const { id, en, zh, category, form } of samples) {
      const result = await client.read("domain_call", { domain: "materials", action: "search", args: { query: id, category, tags: ["wood"], limit: 1 } });
      const [row] = result.blocks;
      assert.equal(row.id, id);
      assert.equal(row.status, "asset");
      assert.equal(row.writable, true);
      assert.equal(row.nameEn, en);
      assert.equal(row.nameZh, zh);
      assert.equal(row.form, form);
      assert.match(row.tone, /^#[0-9a-f]{6}$/);
      assert.match(row.topTone, /^#[0-9a-f]{6}$/);
      assert(row.states.facing.includes(row.defaults.facing));
      const labeled = await client.read("domain_call", { domain: "materials", action: "search", args: { query: zh, tone: row.tone, limit: 1 } });
      assert.equal(labeled.blocks[0].id, id);
      assert.equal(labeled.blocks[0].distance, 0);
      rows.push(row);
    }
    const initial = await client.read("scene_state");
    const joinLeg = { ...rows[1].defaults, leg_1: "false" };
    assert.deepEqual(rows[1].states.leg_1, ["false", "true"]);
    const placed = await client.read("domain_call", { domain: "construction", action: "preview_operations", args: { opId: crypto.randomUUID(), guards: guards(initial), label: "本地模组默认状态", operations: [...rows.map((row, x) => ({ type: "set", from: { x, y: 1, z: 1 }, block: row.id })),
        { type: "set", from: { x: 2, y: 1, z: 1 }, block: rows[1].id + "[leg_1=false]" }] } });
    assert.equal(placed.diff.changed, 3);
    const committed = await client.read("edit_commit", { opId: "asset-catalog-commit", previewId: placed.previewId });
    const result = await client.read("scene_read_blocks", { revision: committed.receipt.after, box: { from: { x: 0, y: 1, z: 1 }, to: { x: 2, y: 1, z: 1 } } });
    for (const [x, , , state] of result.blocks) assert.deepEqual(parseBlockState(state), x === 2 ? { id: rows[1].id, properties: joinLeg }
      : { id: rows[x].id, properties: rows[x].defaults });

    await page.reload();
    await saved(page);
    const scoped = await authorizeWorkspace(page, base, title);
    assert((await scoped.read("domain_describe", { domain: "workflow" })).items.some(action => action.action === "step"));
    for (const row of rows) assert.deepEqual((await scoped.read("domain_call", { domain: "materials", action: "search", args: { query: row.id, limit: 1 } })).blocks[0], row);
    const created = await openWorkflow(scoped, authoredShellGraph({ roles: true, interior: false }));
    async function step(run, nodeId, input) {
      return scoped.read("domain_call", { domain: "workflow", action: "step", args: { guards: guards(await scoped.read("scene_state")), runId: run.runId, expectedRunVersion: run.runVersion, opId: randomUUID(), nodeId, action: "execute", input, compact: false } });
    }
    const plan = await step(created.run, "plan.brief", { plan: { brief: "Add a wooden brace and table", style: "Wood",
      components: ["Brace", "Table"], roles: ["@brace", "@table"] } });
    const binding = await step(plan.run, "palette.roles", { bindings: { "@brace": rows[0].id, "@table": rows[1].id } });
    assert.equal(binding.run.nodes["palette.roles"].status, "succeeded");
    console.log("Chrome OAuth MCP verified bilingual catalog metadata, real tones, default state writes and scoped workflow role binding after reload.");
  } finally { await context.close(); }
});

await writeVerifyMarker(import.meta.url);
