import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createSchematic, encodeSchematic } from "../../packages/schematic/src/index.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { editTemplateBlock } from "../../packages/mod-resources/src/block-templates.ts";
import { decodeProjectCommit, planProjectCommit, projectCommitDigest, projectRowsFromSnapshot, projectSideKey, projectSnapshot }
  from "../../apps/studio/src/projectPersistenceProtocol.ts";
import { authorizeWorkspace, button, expect, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

const size = { width: 5, height: 5, length: 5 };
const origin = { x: 0, y: 0, z: 0 };
const panel = await editTemplateBlock({ ...origin, y: 1, state: "create:copycat_panel[facing=north]" }, {
  cells: { material: { material: "minecraft:oak_log[axis=x]" } },
});
const blocks = [
  { ...origin, state: "minecraft:stone" }, panel,
  { ...panel, x: 1, entity: undefined }, { ...origin, y: 2, state: "minecraft:glass" },
];
const parts = ["东部件", "西部件"].map((name, index) => ({ id: `part-${index}`, name, min: origin, max: origin }));
const record = (id, title, updated, options = {}) => ({ id, title, generation: 1, updated, size,
  snapshot: new SceneHistory(blocks, parts).exportSnapshot(), ...options });
const older = record("first", "最近选择", 1);
const newer = record("second", "最近更新", 2);
const summary = ({ snapshot: _, ...metadata }) => metadata;
const storedAsset = (projectId, title) => ({ id: projectId + "-asset", title, projectId, updated: 1,
  versions: [1, 2].map(version => ({ version, size, blocks: [blocks[0]], created: version })) });

async function open(browser, base, scenario, routeViewport) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  if (routeViewport) await page.route("**/assets/BuildViewport-*.js", routeViewport);
  await page.exposeFunction("phase1PlanCommit", async (encoded, data) => {
    const request = decodeProjectCommit(encoded);
    return planProjectCommit(request, await projectCommitDigest(encoded), {
      current: data.projects.find(head => head.id === request.projectId) ?? null,
      receipt: data.receipts.find(receipt => receipt.projectId === request.projectId && receipt.opId === request.opId),
      projectIds: new Set(data.projects.map(head => head.id)), baseIds: new Set(data.bases.map(base => base.baseId)),
      nodeIds: new Set(data.edits.map(edit => edit.nodeId)), payloadKinds: new Map(data.payloads.map(payload => [payload.id, payload.kind])),
      history: data.edits.filter(edit => edit.baseId === request.expected?.baseId),
      sideVersions: new Map(data.side.map(row => [projectSideKey(row), row.value?.run?.runVersion ?? null])),
    });
  });
  await page.addInitScript(({ rows, listed, preferred, heldProject, rejectProject, holdList, rejectList, assets = [], sources = {}, fileChoices = [] }) => {
    localStorage.setItem("voxel:last-project", preferred);
    localStorage.setItem("voxel:model-endpoint", JSON.stringify({ kind: "byok", baseUrl: "http://127.0.0.1:11434/v1", model: "phase1" }));
    const db = new Map(rows.map(({ head }) => [head.id, head]));
    const bases = new Map(rows.map(({ base }) => [base.baseId, base]));
    const edits = new Map(rows.flatMap(({ edits }) => edits.map(edit => [edit.nodeId, edit])));
    const payloads = new Map(Object.entries(sources).map(([id, value]) => [`${id}-source`, { id: `${id}-source`, kind: "source", value }]));
    const receipts = new Map();
    const side = new Map();
    const sideRow = (store, id) => side.get(JSON.stringify([store, id]))?.value;
    const runGuard = id => {
      const row = sideRow("workflowRuns", id);
      return row && { runId: row.run.runId, runVersion: row.run.runVersion, archived: row.archived === true };
    };
    const stores = { projects: db, projectPayloads: payloads, projectCommitReceipts: receipts };
    const keyedRow = ({ store, id }) => {
      if (store === "workflowRunGuard") return runGuard(id);
      return stores[store] ? stores[store].get(id) : sideRow(store, id);
    };
    const summary = ({ id, generation, summary }) => ({ id, generation, ...summary });
    const history = id => {
      const head = db.get(id);
      return head ? { head, base: bases.get(head.baseId), edits: [...edits.values()].filter(edit => edit.baseId === head.baseId) } : null;
    };
    const calls = [];
    const openGates = {};
    const heldLists = [];
    let listGateId = 0;
    let holdCommit = false;
    let failResends = 0;
    let commitGate;
    window.phase1 = { calls, openGates, history, read: id => summary(db.get(id)), holdNextCommit: () => { holdCommit = true; },
      finishCommit: result => commitGate(result), replace: row => {
        const head = db.get(row.id);
        db.set(row.id, { ...head, generation: row.generation, summary: { ...head.summary, title: row.title } });
      }, holdNextList: () => {
        const id = `held-list-${++listGateId}`;
        heldLists.push(id);
        return id;
      } };
    const wait = name => new Promise(resolve => { openGates[name] = resolve; });
    window.__TAURI__ = { core: { async invoke(command, args) {
      switch (command) {
        case "voxel_next_startup_resource": return null;
        case "relay_start": return null;
        case "provider_credential_status": return true;
        case "provider_propose": calls.push("model"); throw new Error("Unexpected model call");
        case "voxel_open_file":
          calls.push("pick:" + args.kind);
          return fileChoices.shift() ?? null;
        case "voxel_save_file": calls.push("export"); return true;
        case "library_list": {
          if (args.store === "assets") return assets.filter(({ projectId }) => projectId === args.projectId);
          if (args.store !== "projects") return [];
          calls.push("list");
          const result = structuredClone(listed ?? [...db.values()].map(summary));
          if (holdList && calls.filter(call => call === "list").length === 1) await wait("list");
          const heldList = heldLists.shift();
          if (heldList) await wait(heldList);
          if (rejectList) throw new Error("测试工程列表读取失败");
          return result;
        }
        case "library_get": {
          // This fixture only creates projects through the UI, without keyed creation receipts.
          if (args.creationOpId) return null;
          if (args.workflowReadStamp) {
            const head = db.get(args.workflowReadStamp);
            if (!head || head.summary.archived) return null;
            const run = sideRow("workflowRuns", head.id)?.run;
            return structuredClone(run ? { head, runVersion: run.runVersion } : { head });
          }
          if (args.projectHistory) {
            const id = args.projectHistory;
            const data = history(id);
            const result = structuredClone(data && { ...data, payloads: (args.attachmentRefs ?? [])
              .map(ref => payloads.get(data.head[ref])).filter(Boolean) });
            calls.push(`open:${id}`);
            if (id === heldProject && !openGates[id]) await wait(id);
            if (id === rejectProject) throw new Error("测试工程读取失败");
            return result;
          }
          return structuredClone(args.keys.map(key => keyedRow(key) ?? null));
        }
        case "library_commit": {
          calls.push("commit");
          if (failResends && args.projectCommit) {
            failResends--;
            throw new Error("测试写入失败");
          }
          if (holdCommit && args.projectCommit) {
            holdCommit = false;
            window.phase1.commitPending = true;
            const result = await new Promise(resolve => { commitGate = resolve; });
            window.phase1.commitPending = false;
            if (result === "fail") { failResends = 1; throw new Error("测试写入失败"); }
          }
          if (args.projectCommit) {
            const plan = await window.phase1PlanCommit(args.projectCommit, { projects: [...db.values()], bases: [...bases.values()], edits: [...edits.values()],
              payloads: [...payloads.values()], receipts: [...receipts.values()], side: [...side.values()] });
            for (const { id, value } of plan.projects ?? []) value ? db.set(id, value) : db.delete(id);
            for (const base of plan.bases ?? []) bases.set(base.baseId, base);
            for (const edit of plan.edits ?? []) edits.set(edit.nodeId, edit);
            for (const payload of plan.payloads ?? []) payloads.set(payload.id, payload);
            for (const write of plan.writes ?? []) side.set(JSON.stringify([write.store, write.id]), write);
            if (plan.result.status === "committed") receipts.set(plan.result.receipt.id, plan.result.receipt);
            return plan.result;
          }
          throw new Error("Unexpected project commit arguments");
        }
        default: throw new Error(`Unexpected bridge command ${command}`);
      }
    } } };
  }, { ...scenario, rows: scenario.rows.map(({ id, generation, snapshot, ...summary }) => projectRowsFromSnapshot(snapshot, {
    id, generation, summary, baseId: `${id}-base`, sourceId: scenario.sources?.[id] ? `${id}-source` : null,
  }, position => `${id}-edit-${position}`)) });
  const url = new URL(base);
  if (scenario.perf) url.searchParams.set("perf", "1");
  await page.goto(url.href, { waitUntil: routeViewport ? "domcontentloaded" : "load" });
  return { page, errors };
}

const readCalls = page => page.evaluate(() => window.phase1.calls.filter(call => call === "list" || call.startsWith("open:")));
const heading = (page, name) => expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
const confirmUnload = page => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
const openStarts = page => page.evaluate(() => {
  const events = window.__VS_PERF_DATA__.snapshot().events;
  const ready = events.find(event => event.name === "openReady");
  return { projectId: ready?.projectId, startId: events.find(event => event.name === "openStart" && event.openId === ready?.openId)?.projectId,
    starts: events.filter(event => event.name === "openStart").map(event => event.projectId) };
});

async function startup(browser, base) {
  const parallel = await open(browser, base, { rows: [older, newer], preferred: older.id, holdList: true, heldProject: older.id });
  await expect.poll(() => readCalls(parallel.page)).toEqual(["open:first", "list"]);
  await parallel.page.evaluate(() => window.phase1.openGates.list());
  await parallel.page.evaluate(() => window.phase1.openGates.first());
  await heading(parallel.page, older.title);
  assert.deepEqual(await readCalls(parallel.page), ["open:first", "list"]);
  await parallel.page.context().close();

  for (const archived of [false, true]) {
    const listed = archived ? [{ ...summary(older), archived: true }, summary(newer)] : [summary(newer)];
    const stale = await open(browser, base, { rows: [older, newer], listed, preferred: older.id, heldProject: older.id, perf: true });
    await heading(stale.page, newer.title);
    await stale.page.evaluate(() => window.phase1.openGates.first());
    await stale.page.evaluate(() => new Promise(requestAnimationFrame));
    await heading(stale.page, newer.title);
    await stale.page.waitForFunction(() => localStorage.getItem("voxel:last-project") === "second");
    assert.deepEqual(await readCalls(stale.page), ["open:first", "list", "open:second"]);
    assert.deepEqual(await openStarts(stale.page), { projectId: newer.id, startId: newer.id, starts: [older.id, newer.id] });
    assert.deepEqual(stale.errors, []);
    await stale.page.context().close();
  }

  const broken = await open(browser, base, { rows: [older, newer], preferred: older.id, rejectProject: older.id });
  await heading(broken.page, newer.title);
  assert.deepEqual(await readCalls(broken.page), ["open:first", "list", "open:second"]);
  await broken.page.context().close();

  const currentPreferred = { ...older, generation: 2, title: "最近选择的新版本" };
  const outdated = await open(browser, base, { rows: [older, newer], listed: [summary(currentPreferred), summary(newer)],
    preferred: older.id, heldProject: older.id, perf: true });
  await expect.poll(() => readCalls(outdated.page)).toEqual(["open:first", "list"]);
  await outdated.page.evaluate(row => {
    window.phase1.replace(row);
    window.phase1.openGates.first();
  }, currentPreferred);
  await heading(outdated.page, currentPreferred.title);
  assert.deepEqual(await readCalls(outdated.page), ["open:first", "list", "open:first"]);
  assert.deepEqual(await openStarts(outdated.page), { projectId: older.id, startId: older.id, starts: [older.id] });
  await outdated.page.context().close();

  const listFailure = await open(browser, base, { rows: [older, newer], preferred: older.id, rejectList: true });
  await heading(listFailure.page, older.title);
  assert.deepEqual(await readCalls(listFailure.page), ["open:first", "list"]);
  await listFailure.page.context().close();
}

async function inspect(page, x, y, z) {
  const form = page.locator(".coordinate-form");
  if (!await form.isVisible()) await page.getByText("按坐标查看", { exact: true }).click();
  for (const [axis, value] of Object.entries({ x, y, z })) await form.locator(`[name=${axis}]`).fill(String(value));
  await button(form, "查看").click();
  await expect(page.locator(".inspect-section .section-heading")).toContainText(`X ${x} · Y ${y} · Z ${z}`);
}

async function editing(browser, base) {
  const { page, errors } = await open(browser, base, { rows: [older, newer], preferred: older.id,
    assets: [storedAsset(older.id, "已有方块素材"), storedAsset(newer.id, "另一工程的素材")], sources: { [newer.id]: "AQID" } });
  const status = page.locator(".save-status");
  const state = page.locator(".block-detail > code");
  const layerList = page.locator(".layer-list");
  const template = page.locator(".template-editor");
  const read = async id => SceneHistory.fromSnapshot(projectSnapshot(await page.evaluate(id => window.phase1.history(id), id)));
  const hold = () => page.evaluate(() => window.phase1.holdNextCommit());
  const finish = result => page.evaluate(result => window.phase1.finishCommit(result), result);
  await saved(page);
  await button(page, "导出").click();
  await expect(page.locator(".toast")).toContainText("已导出");
  await button(page, "关闭消息").click();
  assert.equal(await confirmUnload(page), false);
  const ledger = page.locator(".material-section");
  await button(page, "材料").click();
  await expect(ledger).toBeVisible();
  await expect(ledger.locator("li")).toHaveCount(3);
  await button(page, "详情").click();
  await expect(ledger.locator("li")).toHaveCount(0);
  await button(page, "详情").click();
  await button(page, "工作流画板").click();
  await expect(ledger.locator("li")).toHaveCount(0);
  await button(page, "建筑").click();
  await expect(ledger.locator("li")).toHaveCount(3);
  await button(page, "结构").click();
  await page.getByText("建筑层", { exact: true }).click();
  await expect(layerList.locator("li")).toHaveText(["Y = 01 方块", "Y = 12 方块", "Y = 21 方块"]);
  await inspect(page, 0, 1, 0);
  await expect(template.locator("[name=material]")).toHaveValue("minecraft:oak_log[axis=x]");
  await button(page, "详情").click();
  await button(page, "详情").click();
  await expect(template.locator("[name=facing]")).toHaveValue("north");
  const client = await authorizeWorkspace(page, base, older.title);

  const rotate = button(page, "绕 Y 轴顺时针旋转 90 度");
  await page.locator(".coordinate-form [name=x]").fill("1");
  await page.evaluate(() => {
    document.querySelector('.template-editor [aria-label="绕 Y 轴顺时针旋转 90 度"]').click();
    document.querySelector(".coordinate-form").requestSubmit();
  });
  await expect(page.locator(".inspect-section .section-heading")).toContainText("X 1 · Y 1 · Z 0");
  await page.evaluate(() => new Promise(requestAnimationFrame));
  assert.equal((await read(older.id)).version, 0);
  await inspect(page, 0, 1, 0);
  await hold();
  await rotate.click();
  await page.waitForFunction(() => window.phase1.commitPending);
  await expect(status).toHaveText("保存中 1 步");
  assert.equal(await confirmUnload(page), true);
  await expect(state).toContainText("facing=east");
  await expect(button(page, "撤销")).toBeEnabled();
  await expect(button(page, "导出")).toBeDisabled();
  await expect(button(page, "切换工程")).toBeEnabled();
  await expect(button(page, "新建建筑")).toBeDisabled();
  await expect(button(page.locator(".block-actions"), "放置")).toBeEnabled();
  const canvasActions = page.getByRole("group", { name: "画布操作" });
  await expect(button(canvasActions, "擦除")).toBeEnabled();
  await button(canvasActions, "放置").click();
  await button(page, "圆石").click();
  await expect(button(page, "圆石")).toHaveAttribute("aria-pressed", "true");
  await button(canvasActions, "检查").click();
  const blocked = await client.call("scene_selection", {  }, true);
  assert.match(JSON.stringify(blocked.structuredContent ?? blocked.content), /正在保存/);
  await button(page, "模型 API").click();
  await page.getByLabel("建筑任务").fill("测试保存锁");
  await button(page, "请求模型预览").click();
  await expect(page.locator(".agent-connections")).toContainText("工程正在保存");
  assert.equal(await page.evaluate(() => window.phase1.calls.includes("model")), false);

  await button(page, "工程库").click();
  const projects = page.getByRole("dialog", { name: "本机工程" });
  await projects.getByLabel("搜索工程").fill(newer.title);
  await expect(button(projects, newer.title)).toBeDisabled();
  await expect(button(projects, "归档 " + newer.title)).toBeDisabled();
  await expect(button(projects, "新建工程")).toBeDisabled();
  await expect(projects.locator(".project-row")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(projects).toBeHidden();
  await expect(status).toHaveText("保存中 1 步");

  await button(page, "东部件").click();
  await button(page, "素材库").click();
  const assets = page.getByRole("dialog", { name: "本机素材" });
  await expect(assets.getByRole("button", { name: /已有方块素材/ })).toBeVisible();
  await assets.getByLabel("搜索素材").fill("无匹配");
  await expect(assets).toContainText("没有匹配的素材");
  await assets.getByLabel("搜索素材").fill("已有方块");
  await assets.getByRole("combobox", { name: "版本", exact: true }).selectOption("1");
  await expect(button(assets, "放置此版本")).toBeEnabled();
  await expect(button(assets, "复制此版本")).toBeDisabled();
  await expect(button(assets, "保存选区")).toBeDisabled();
  await assets.getByLabel("素材来源").selectOption(newer.id);
  await expect(assets.getByRole("button", { name: /另一工程的素材/ })).toBeVisible();
  await expect(button(assets, "复制到当前工程")).toBeDisabled();
  await button(assets, "导入源").click();
  await assets.getByLabel("搜索素材").fill("源蓝图");
  await expect(assets.getByRole("heading", { name: newer.title + "-源蓝图.schem" })).toBeVisible();
  await expect(button(assets, "下载源蓝图")).toBeDisabled();
  await assets.getByLabel("素材来源").selectOption(older.id);
  await button(assets, "导出成果").click();
  await expect(assets.getByRole("heading", { name: older.title + ".schem" })).toBeVisible();
  await expect(button(assets, "另存副本")).toBeDisabled();
  await button(assets, "关闭").click();
  await expect(assets).toBeHidden();
  assert.deepEqual(await page.evaluate(() => window.phase1.calls.filter(call => call === "commit" || call === "export")), ["export", "commit"]);

  await button(page, "三维视图").click();
  await inspect(page, 0, 1, 0);
  await button(page, "相机与导览").click();
  await expect(button(page, "保存当前镜头")).toBeEnabled();
  await expect(button(page, "PNG 快照")).toHaveCount(0);
  await button(page, "飞行").click();
  await expect(page.getByLabel("漫游位置")).toBeVisible();
  await button(page, "退出漫游").click();
  await button(page, "工程历史").click();
  await expect(page.getByRole("dialog", { name: "工程历史" })).toBeVisible();
  await button(page, "关闭").click();
  await button(page, "分层视图").click();
  await button(page, "下一层（较高）").click();
  await expect(page.getByLabel("建筑层坐标")).toHaveValue("2");
  await expect(state).toHaveText("minecraft:glass");
  await button(page, "框选").click();
  await expect(button(page, "框选")).toHaveAttribute("aria-pressed", "true");
  await button(page.locator(".block-actions"), "放置").click();
  await expect(status).toHaveText("保存中 2 步");
  await page.keyboard.press("Control+z");
  await expect(status).toHaveText("保存中 3 步");
  await expect(state).toHaveText("minecraft:glass");
  await inspect(page, 1, 1, 0);
  await expect(template.locator("[name=facing]")).toHaveValue("north");
  await button(page, "工程库").click();
  await expect(projects).toBeVisible();
  const listsBeforeCommit = (await readCalls(page)).filter(call => call === "list").length;
  await finish("save");
  await saved(page);
  await expect.poll(async () => (await readCalls(page)).filter(call => call === "list").length).toBeGreaterThan(listsBeforeCommit);
  await expect(button(projects, newer.title)).toBeEnabled();
  await button(projects, "关闭").click();
  assert.equal(await confirmUnload(page), false);
  assert.match((await read(older.id)).blockAt(panel).state, /facing=east/);
  assert.match((await read(older.id)).blockAt({ ...panel, x: 1 }).state, /facing=north/);
  await expect(template.locator("[name=facing]")).toHaveValue("north");

  await button(page, "东部件").click();
  const original = await client.read("scene_selection");
  await button(page, "西部件").click();
  const changedPart = await client.read("scene_selection");
  assert.deepEqual(changedPart.range, original.range);
  assert.ok(changedPart.selectionRevision > original.selectionRevision);
  const edit = { kind: "cells", edits: [{ position: origin, state: "minecraft:oak_planks" }] };
  const stale = await client.call("edit_preview", {
    opId: crypto.randomUUID(), guards: { ...changedPart.guards, selectionRevision: original.selectionRevision },
    edit,
  }, true);
  assert.equal(stale.structuredContent.error.code, "stale_guards");
  const { previewId, diff } = await client.read("edit_preview", { opId: crypto.randomUUID(), guards: changedPart.guards, edit });
  assert.equal(diff.changed, 1);
  const { revision } = await client.read("scene_state");
  assert.equal((await client.read("scene_inspect", { revision, previewId })).previewId, previewId);
  await client.read("edit_discard", { opId: crypto.randomUUID(), previewId });
  await inspect(page, 0, 0, 0);
  assert.ok((await client.read("scene_selection")).selectionRevision > changedPart.selectionRevision);

  const erase = button(page.locator(".block-actions"), "擦除");
  await hold();
  await erase.click();
  await page.waitForFunction(() => window.phase1.commitPending);
  await finish("fail");
  await expect(status).toHaveText("失败或冲突");
  await expect(page.locator(".toast")).toContainText("测试写入失败");
  assert.equal(await confirmUnload(page), true);
  await expect(state).toHaveText("minecraft:air");
  await button(page, "工程库").click();
  await expect(projects.getByRole("alert")).toContainText("测试写入失败");
  await expect(button(projects, "复制当前工程")).toBeDisabled();
  await button(projects, "关闭").click();
  await button(page, "重试保存").click();
  await saved(page);
  await expect(state).toHaveText("minecraft:air");

  await inspect(page, 0, 2, 0);
  await hold();
  await erase.click();
  await page.waitForFunction(() => window.phase1.commitPending);
  await page.evaluate(id => {
    const row = window.phase1.read(id);
    window.phase1.replace({ ...row, title: "另一窗口已保存", generation: row.generation + 1 });
  }, older.id);
  await button(page, "工作流画板").click();
  await finish("save");
  await expect(page.locator(".toast")).toContainText("另一个窗口已更新该工程");
  await button(page, "另存副本").click();
  await saved(page);
  await heading(page, older.title + " · 副本");
  const copyId = await page.evaluate(() => localStorage.getItem("voxel:last-project"));
  assert.equal((await read(copyId)).blockAt({ ...origin, y: 2 }), undefined);
  assert.equal((await read(older.id)).blockAt({ ...origin, y: 2 }).state, "minecraft:glass");

  await inspect(page, 1, 1, 0);
  await hold();
  await erase.click();
  await page.waitForFunction(() => window.phase1.commitPending);
  await finish("fail");
  await button(page, "丢弃未保存改动").click();
  await saved(page);
  await inspect(page, 1, 1, 0);
  await expect(template.locator("[name=facing]")).toHaveValue("north");
  assert.equal(await confirmUnload(page), false);
  assert.deepEqual(errors, []);
  await page.context().close();
}

async function lateLibraryRead(browser, base) {
  const { page, errors } = await open(browser, base, { rows: [older, newer], preferred: older.id });
  const gate = () => page.evaluate(() => window.phase1.holdNextList());
  const waiting = id => page.waitForFunction(key => !!window.phase1.openGates[key], id);
  await saved(page);
  await inspect(page, 0, 0, 0);
  await page.evaluate(() => window.phase1.holdNextCommit());
  await button(page.locator(".block-actions"), "擦除").click();
  await page.waitForFunction(() => window.phase1.commitPending);
  const stale = await gate();
  await button(page, "工程库").click();
  const projects = page.getByRole("dialog", { name: "本机工程" });
  await waiting(stale);
  await expect(button(projects, "归档 " + older.title)).toBeDisabled();
  await button(projects, "关闭").click();
  await page.evaluate(() => window.phase1.finishCommit("save"));
  await saved(page);
  await page.evaluate(key => window.phase1.openGates[key](), stale);
  await page.evaluate(() => new Promise(requestAnimationFrame));

  const fresh = await gate();
  await button(page, "工程库").click();
  await waiting(fresh);
  // Archiving requires the current generation even before the new list response arrives.
  await button(projects, "归档 " + older.title).click();
  await expect(page.locator(".project-title")).toHaveText(newer.title);
  assert.equal(await page.evaluate(id => window.phase1.read(id).archived, older.id), true);
  await page.evaluate(key => window.phase1.openGates[key](), fresh);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(button(projects, "归档 " + older.title)).toHaveCount(0);
  assert.deepEqual(errors, []);
  await page.context().close();
}

async function viewportLoading(browser, base) {
  const gate = Promise.withResolvers();
  let requests = 0;
  const { page, errors } = await open(browser, base, { rows: [older, newer], preferred: older.id, holdList: true, heldProject: older.id }, async route => {
    requests++;
    await gate.promise;
    await route.continue();
  });
  await expect.poll(() => requests).toBe(1);
  await expect.poll(() => readCalls(page)).toEqual(["open:first", "list"]);
  await page.evaluate(() => { window.phase1.openGates.first(); window.phase1.openGates.list(); });
  await saved(page);
  const placeholder = page.getByText("正在加载三维视图…", { exact: true });
  await expect(placeholder).toBeVisible();
  await button(page, "分层视图").click();
  await expect(page.locator(".plan-canvas")).toBeVisible();
  await button(page, "工作流画板").click();
  await expect(page.locator("#workflow-board")).toBeVisible();
  await button(page, "建筑").click();
  await button(page, "三维视图").click();
  await expect(placeholder).toBeVisible();
  gate.resolve();
  await expect(page.getByRole("region", { name: "三维建筑画布" })).toBeVisible();
  assert.equal(requests, 1);
  assert.deepEqual(errors, []);
  await page.context().close();

  let allowViewport = false;
  let blocked = 0;
  let recovered = 0;
  const failed = await open(browser, base, { rows: [older, newer], preferred: older.id }, route => {
    if (!allowViewport) { blocked++; return route.abort(); }
    recovered++;
    return route.continue();
  });
  await saved(failed.page);
  await expect(failed.page.locator(".viewport-loading").getByRole("alert")).toContainText("三维视图加载失败");
  await button(failed.page, "分层视图").click();
  await expect(failed.page.locator(".plan-canvas")).toBeVisible();
  await button(failed.page, "三维视图").click();
  assert.ok(blocked > 0);
  allowViewport = true;
  await Promise.all([failed.page.waitForEvent("domcontentloaded"), button(failed.page, "重新加载工作台").click()]);
  await saved(failed.page);
  await expect(failed.page.getByRole("region", { name: "三维建筑画布" })).toBeVisible();
  assert.equal(recovered, 1);
  assert.deepEqual(failed.errors, []);
  await failed.page.context().close();
}

async function projectDialogFocusAndPicker(browser, base) {
  const blueprint = await encodeSchematic(createSchematic(size), [blocks[0]]);
  const file = { name: "原生选取建筑.schem", base64: Buffer.from(blueprint).toString("base64") };
  const { page, errors } = await open(browser, base, { rows: [older, newer], preferred: older.id, fileChoices: [null, file] });
  try {
    await saved(page);
    await page.setViewportSize({ width: 360, height: 640 });
    const library = button(page, "工程库");
    await library.click();
    const projectDialog = page.getByRole("dialog", { name: "本机工程" });
    await expect(projectDialog).toBeVisible();
    const footer = projectDialog.locator(".modal-footer");
    const box = await projectDialog.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 360 && box.y >= 0 && box.y + box.height <= 640);
    assert.equal(await footer.evaluate(element => getComputedStyle(element).display), "grid");
    assert.ok(await footer.evaluate(element => element.scrollWidth <= element.clientWidth));
    await button(projectDialog, "新建工程").click();
    const creation = page.getByRole("dialog", { name: "新建工程" });
    await expect(creation.getByLabel("名称")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(creation).toHaveCount(0);
    await expect(library).toBeFocused();
    assert.equal(await page.evaluate(() => window.phase1.calls.includes("commit")), false);

    const picker = button(page, "导入蓝图或工程包");
    await picker.click();
    const picks = () => page.evaluate(() => window.phase1.calls.filter(call => call.startsWith("pick:")));
    await expect.poll(picks).toEqual(["pick:either"]);
    await saved(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(picker).toBeFocused();
    await picker.click();
    const preview = page.getByRole("dialog", { name: "导入 Sponge v3 蓝图" });
    await expect(preview.getByText("原生选取建筑")).toBeVisible();
    assert.deepEqual(await picks(), ["pick:either", "pick:either"]);
    await expect(button(preview, "关闭")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(preview).toHaveCount(0);
    await expect(picker).toBeFocused();
    assert.equal(await page.evaluate(() => window.phase1.calls.includes("commit")), false);
    assert.deepEqual(errors, []);
  } finally { await page.context().close(); }
}

await withStudioBrowser(async (browser, base) => {
  await startup(browser, base);
  await editing(browser, base);
  await lateLibraryRead(browser, base);
  await viewportLoading(browser, base);
  await projectDialogFocusAndPicker(browser, base);
  console.log("Phase 1 startup, viewport loading and retry, read-only libraries, FIFO, recovery, native file picker, narrow dialog focus, templates and Agent selection passed.");
});
