import { createTemplateGraph } from "./workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { button, expect } from "../agent/browser-harness.mjs";
import { startTestVite } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const server = await startTestVite({ root: studio });
let browser;
try {
  browser = await playwright.chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const url = `http://127.0.0.1:${server.httpServer.address().port}/__replication_workbench__.html`;
  await page.route(request => request.pathname === "/__replication_workbench__.html", route => route.fulfill({ contentType: "text/html",
    body: '<link rel="stylesheet" href="/src/workflow-board.css"><div id="probe" class="workflow-board"></div><script type="module" src="/__replication_probe__.mjs"></script>' }));
  await page.route("**/__replication_probe__.mjs", route => route.fulfill({ contentType: "text/javascript", body: `
    import React from "/@id/react";
    import ReactDOM from "/@id/react-dom/client";
    import { WorkflowReplicationWorkbench } from "/src/WorkflowReplicationWorkbench.tsx";

    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 120;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "lightblue";
    ctx.fillRect(0, 0, 160, 120);
    ctx.fillStyle = "cornsilk";
    ctx.fillRect(160, 0, 160, 120);
    const image = { mimeType: "image/png", data: canvas.toDataURL().split(",")[1] };
    ctx.fillStyle = "coral";
    ctx.fillRect(0, 0, 160, 120);
    const sideImage = { ...image, data: canvas.toDataURL().split(",")[1] };
    const asset = { mimeType: "image/png", refId: "photo", facing: "front", sha256: "1".repeat(64),
      width: 320, height: 120, nodeId: "Reference" };
    const photo = { ...asset, base64: image.data };
    const sideAsset = { ...asset, refId: "side", facing: "right", sha256: "2".repeat(64) };
    const sidePhoto = { ...sideAsset, base64: sideImage.data };
    const graph = ${JSON.stringify(createTemplateGraph("photo_replica"))};
    const nodes = Object.fromEntries(graph.instances.map(({ id }) => [id, { nodeId: id, enabled: true, status: "ready", attempt: 0 }]));
    const hashes = { candidateHash: "c".repeat(64), packHash: "a".repeat(64), cameraHash: "b".repeat(64), checklistHash: "d".repeat(64) };
    const box = { x: 0, y: 0, width: 1, height: 1 };
    let review = { scopeId: "root", gate: "G0", mode: "strict_replication", total: 0, items: [], assets: [] };
    let version = 1;
    let locked = false;
    if (new URLSearchParams(location.search).has("multi")) {
      const worldPhoto = (asset, facing) => ({ refId: asset.refId, source: "asset:" + asset.refId, sha256: asset.sha256,
        width: asset.width, height: asset.height, facing });
      const checklist = [
        { checkId: "front-row", label: "正面材质", priority: "P0", layer: "build", refId: "photo",
          refBox: box, expected: { kind: "enum", value: "brick" }, guideIds: [] },
        { checkId: "side-row", label: "侧面柱数", priority: "P1", layer: "layout", refId: "side",
          refBox: box, expected: { kind: "count", value: 4 }, guideIds: ["columns"] },
      ];
      review = { ...review, gate: "G1", assets: [asset, sideAsset],
        pack: { mode: "strict", datum: { origin: { x: 0, y: 0, z: 0 }, front: "+z", blocksPerMeter: 1 },
          references: [worldPhoto(asset, "+z"), worldPhoto(sideAsset, "-x")], checklist, overrides: [] },
        items: [{ item: checklist[0] }, { item: checklist[1], waiverAudit: [{
          waiver: { waiverId: "retired-waiver", name: "旧柱数", reason: "先前照片遮挡" }, reason: "layout_changed", runVersion: 1,
        }] }] };
      locked = true;
      nodes["plan.macro"].status = "awaiting_review";
    }
    let root = ReactDOM.createRoot(document.getElementById("probe"));
    const requests = window.requests = [];
    const call = async (name, args) => {
      requests.push({ name, args });
      if (name === "workflow.view") return { ...args, runVersion: version, revision: version, image: args.refId === "side" ? sideImage : image };
      const { offset, limit, critic } = args.review;
      const rows = critic ? review.items.filter(row => !row.item.geometry && row.item.priority === "P0").map(({ item }) => ({ item })) : review.items;
      return { runVersion: version, revision: version, review: { ...review, ...(critic && { packetId: "packet",
        views: [{ refId: "photo", request: { runId: "run", stage: "Check-2", kind: "pair", refId: "photo", packetId: "packet" } }] }),
        total: rows.length, items: rows.slice(offset, offset + limit) } };
    };
    async function change(node, action, args) {
      requests.push({ node, action, args });
      if (args.operation === "reference") {
        review = { ...review, pack: args.pack, budgets: args.budgets, items: args.pack.checklist.map(item => ({ item })) };
      } else if (args.operation === "G0") {
        locked = true;
        review = { ...review, gate: "G1", requiredBounds: { width: 22, height: 13, length: 17 } };
      } else if (args.operation === "camera") {
        review = { ...review, camera: args.camera, additionalCameras: args.additionalCameras };
      } else if (args.operation === "G1") {
        nodes["plan.macro"].status = "succeeded";
        const extra = { item: { checkId: "P2", label: "P2 semantic", layer: "build", refId: "photo", refBox: box,
          expected: { kind: "count", value: 1 }, priority: "P2", guideIds: [] },
          evidence: { verdict: "fail", route: { kind: "Build", partIds: ["trim"] } } };
        const rows = review.items.map(row => row.item.geometry ? { ...row, evidence: { verdict: "fail",
          observed: { kind: "enum", value: "gable" }, route: { kind: "Build", partIds: ["roof"] } } } : row);
        review = { ...review, gate: "G2", camera: args.camera, additionalCameras: args.additionalCameras, hashes, items: [...rows, extra],
          escalation: [{ checkId: rows[1].item.checkId, reason: "unchanged_issue", route: { kind: "Build", partIds: ["roof"] } }] };
      } else if (args.operation === "critic") {
        const entry = args.receipt.items[0];
        review = { ...review, items: review.items.map(row => row.item.checkId === entry.checkId ? { ...row, critic: entry } : row) };
      } else if (args.operation === "waive") {
        review = { ...review, items: review.items.map(row => row.item.checkId === args.checkId ?
          { ...row, waiver: { name: args.name, reason: args.reason } } : row) };
      } else if (args.operation === "G2") {
        nodes["review.g2"].status = "succeeded";
        review = { ...review, gate: null };
      }
      version++;
      render();
      return true;
    }
    const attach = async input => {
      requests.push({ name: "attach", args: input });
      review = { ...review, assets: [asset] };
      version++;
      render();
      return true;
    };
    let selectedNodeId;
    window.selectWorkbenchNode = id => { selectedNodeId = id; render(); };
    function render() {
      const run = { runId: "run", runVersion: version, preset: "replication", nodes, currentInstance: review.gate === "G0" ? "ref.photo" : review.gate === "G1" ? "plan.macro" : "review.g2",
        ...(new URLSearchParams(location.search).has("automatic") && { humanApproval: false }),
        graph, artifacts: locked ? { "ref.photo": { nodeId: "ref.photo", approved: true, scopeId: "root", reference: review.pack } } : {} };
      root.render(React.createElement(WorkflowReplicationWorkbench, { run, call, change, attach, disabled: false, selectedNodeId: selectedNodeId ?? ({ G0: "ref.photo", G1: "plan.macro" })[review.gate] ?? "review.g2",
        readPhotos: async () => review.assets.map(asset => asset.refId === "side" ? sidePhoto : photo), revision: version,
        size: { width: 19, height: 12, length: 17 } }));
    }
    window.remountWorkbench = () => {
      root.unmount();
      root = ReactDOM.createRoot(document.getElementById("probe"));
      render();
    };
    render();
  ` }));
  await page.goto(url);
  await page.waitForFunction(() => Array.isArray(window.requests)).catch(error => {
    throw new Error(errors.join("\n") || "Unable to mount the replication workbench probe", { cause: error });
  });
  const root = page.locator("#probe");
  await expect(root.getByRole("group", { name: "人工门" })).toHaveCount(0);
  await expect(button(root, "批准并锁定参考")).toBeDisabled();
  const fixture = fileURLToPath(new URL("../../packages/core/test/fixtures/workflow-replication/ref-front.png", import.meta.url));
  await root.getByLabel("参考照片", { exact: true }).setInputFiles(fixture);
  await button(root, "上传照片").click();
  await expect(root.getByRole("img", { name: "正面参考照片" })).toBeVisible();
  await button(root, "添加检查项").click();
  await root.getByLabel("检查项名称").fill("立面材质");
  await root.getByLabel("核验层").selectOption("build");
  await root.getByRole("group", { name: "照片预期" }).getByLabel("类型").selectOption("enum");
  await root.getByRole("group", { name: "照片预期" }).getByLabel("值").fill("stone");
  await root.getByLabel("具名改编").check();
  await root.getByLabel("改编名称").fill("砖立面");
  await root.getByLabel("改编理由").fill("材料表达");
  await root.getByRole("group", { name: "改编后的预期" }).getByLabel("值").fill("brick");
  await button(root, "添加检查项").click();
  const roof = root.locator(".workflow-review-item").last();
  await roof.getByLabel("检查项名称").fill("屋顶形式");
  await roof.getByLabel("优先级").selectOption("P1");
  await roof.getByLabel("核验方式").selectOption("roofForm");
  await roof.getByLabel("屋顶导引 ID").fill("roof");
  await roof.getByRole("group", { name: "照片预期" }).getByLabel("值").selectOption("flat");
  await roof.getByLabel("精度").selectOption("approximated");
  await roof.getByRole("group", { name: "表征预算" }).getByLabel("理由").fill("允许方块级表达");
  await button(root, "保存参考草案").click();
  await button(root, "批准并锁定参考").click();

  await button(root, "添加对齐锚点").click();
  await root.getByLabel("参考图地面基线（0–1）").fill("0.8");
  const freeze = button(root, "冻结机位并批准布局");
  await expect(freeze).toBeDisabled();
  await button(root, "预览低模对照").click();
  await expect(root.getByRole("img", { name: "候选渲染" })).toBeVisible();
  await expect(freeze).toHaveAccessibleDescription("请先同意扩展工程。");
  await expect(freeze).toBeDisabled();
  await root.getByLabel(/同意将工程从/).check();
  await expect(freeze).toHaveAccessibleDescription("请先确认清单中的近似表达。");
  await expect(freeze).toBeDisabled();
  await root.getByLabel("确认清单中的近似表达").check();
  await freeze.click();

  const final = button(root, "批准并提交外壳");
  await expect(final).toBeDisabled();
  await button(root, "进入独立审图").click();
  const critic = root.getByRole("region", { name: "独立审图" });
  await button(critic, "读取对照图").click();
  await expect(critic.getByRole("img", { name: "候选渲染" })).toBeVisible();
  await button(critic, "选取整个候选面板").click();
  await critic.getByLabel("记录实测值").check();
  await critic.getByLabel("观察类别").fill("brick");
  await button(critic, "确认本项审阅").click();
  await button(critic, "提交独立审图").click();

  await button(root, "读取对照图").click();
  await button(root, "拉幕").click();
  await expect(root.getByLabel("拉幕位置")).toBeVisible();
  await button(root, "切换").click();
  await root.getByLabel("显示候选渲染").check();
  await button(root, "使用独立审图证据框").click();
  await button(root, "读取已存裁片").click();
  await expect(root.getByRole("img", { name: "参考与候选证据裁片" })).toBeVisible();
  await button(root, "确认本项审阅").click();
  await root.getByRole("button", { name: /屋顶形式/ }).click();
  await expect(root.getByText("升级人工处理")).toBeVisible();
  await root.getByText("具名豁免", { exact: true }).click();
  await root.getByLabel("豁免名称").fill("保留外壳");
  await root.getByLabel("豁免理由").fill("人工已审查 P1");
  await button(root, "记录豁免").click();
  for (const label of [/屋顶形式/, /P2 semantic/]) {
    await root.getByRole("button", { name: label }).click();
    await button(root, "读取对照图").click();
    await button(root, "选取整个候选面板").click();
    await button(root, "预览所选裁片").click();
    await expect(root.getByRole("img", { name: "所选候选裁片" })).toBeVisible();
    await button(root, "确认本项审阅").click();
  }
  await button(root, "按本项证据定向返工").click();
  await expect(final).toBeEnabled();
  await final.click();
  await expect(root.getByText("外壳已批准并提交。")).toBeVisible();
  const calls = await page.evaluate(() => window.requests);
  assert.equal(calls.find(call => call.args?.operation === "G1").args.confirmExpansion, true);
  assert.equal(calls.find(call => call.args?.operation === "G1").args.camera.anchors.length, 1);
  assert.equal(Object.hasOwn(calls.find(call => call.args?.operation === "G1").args, "additionalCameras"), false);
  assert.equal(calls.find(call => call.args?.operation === "reference").node, "ref.photo");
  assert.equal(calls.find(call => call.args?.operation === "G0").node, "ref.photo");
  assert.equal(calls.find(call => call.args?.operation === "repair").args.checkId, "P2");
  assert.ok(calls.some(call => call.name === "workflow.view" && call.args.packetId === "packet"));
  assert.equal(calls.find(call => call.args?.operation === "G2").args.receipt.items.length, 3);

  await page.goto(url + "?multi");
  const photoSelect = root.getByLabel("对照照片");
  const fov = root.getByLabel("垂直视角（度）");
  const baseline = root.getByLabel("参考图地面基线（0–1）");
  const axis = (label, name) => root.getByRole("group", { name: label, exact: true }).getByLabel(name, { exact: true });
  const checkOrientation = async (name, sign) => {
    const eye = Number(await axis("相机位置", name).inputValue());
    const target = Number(await axis("观察目标", name).inputValue());
    assert.ok((eye - target) * sign > 0);
  };
  const renderLowModel = () => button(root, "预览低模对照").click();
  const assertPreviewCount = count => expect(root.getByText(`已预览 ${count}/2 张检查照片`)).toBeVisible();

  await expect(photoSelect).toHaveValue("photo");
  await expect(freeze).toHaveAccessibleDescription("还需预览 2 张参考图。");
  await checkOrientation("Z", 1);
  await fov.fill("41");
  await baseline.fill("0.74");
  await button(root, "添加对齐锚点").click();
  await renderLowModel();
  await assertPreviewCount(1);
  await expect(freeze).toHaveAccessibleDescription("还需预览 1 张参考图。");
  await expect(freeze).toBeDisabled();
  await photoSelect.selectOption("side");
  await expect(photoSelect.locator("option:checked")).toHaveText(/右侧/);
  await checkOrientation("X", -1);
  await expect(fov).toHaveValue("35");
  await expect(root.getByText("锚点 1", { exact: true })).toHaveCount(0);
  await fov.fill("56");
  await baseline.fill("0.63");
  await photoSelect.selectOption("photo");
  await expect(fov).toHaveValue("41");
  await expect(baseline).toHaveValue("0.74");
  await expect(root.getByText("锚点 1", { exact: true })).toBeVisible();
  await page.evaluate(() => window.selectWorkbenchNode("ref.photo"));
  await page.evaluate(() => window.selectWorkbenchNode("plan.macro"));
  await expect(fov).toHaveValue("41");

  await photoSelect.selectOption("side");
  await expect(fov).toHaveValue("56");
  await expect(baseline).toHaveValue("0.63");
  await renderLowModel();
  await assertPreviewCount(2);
  await expect(freeze).toBeEnabled();
  const sideEyeX = await axis("相机位置", "X").inputValue();
  const sideTargetX = Number(await axis("观察目标", "X").inputValue());
  await axis("相机位置", "X").fill(String(sideTargetX + 10));
  await button(root, "保存待审机位").click();
  await expect(root.getByRole("alert")).toHaveText(/camera must face the reference side/);
  assert.ok(!(await page.evaluate(() => window.requests)).some(call => call.args?.operation === "camera"));
  await axis("相机位置", "X").fill(sideEyeX);
  await fov.fill("57");
  await assertPreviewCount(1);
  await expect(freeze).toHaveAccessibleDescription("还需预览 1 张参考图。");
  await expect(freeze).toBeDisabled();
  await button(root, "保存待审机位").click();
  await expect.poll(async () => (await page.evaluate(() => window.requests)).filter(call => call.args?.operation === "camera").length).toBe(1);
  await root.getByText(/P1 · 侧面柱数/).click();
  await expect(root.getByText(/豁免已失效 · 旧柱数 · 布局已变更 · 原理由 先前照片遮挡/)).toBeVisible();
  await button(root, "读取布局证据裁片").click();
  await expect(root.getByRole("img", { name: "布局证据裁片" })).toBeVisible();
  await page.evaluate(() => window.remountWorkbench());
  await expect(photoSelect).toHaveValue("photo");
  await expect(fov).toHaveValue("41");
  await expect(baseline).toHaveValue("0.74");
  await renderLowModel();
  await assertPreviewCount(1);
  await photoSelect.selectOption("side");
  await expect(fov).toHaveValue("57");
  await expect(baseline).toHaveValue("0.63");
  await renderLowModel();
  await assertPreviewCount(2);
  await freeze.click();
  await page.evaluate(() => window.selectWorkbenchNode("review.g2"));
  await expect(button(root, "批准并提交外壳")).toBeDisabled();
  await root.getByRole("button", { name: /侧面柱数/ }).click();
  await expect(root.getByText(/豁免已失效 · 旧柱数 · 布局已变更 · 原理由 先前照片遮挡/)).toBeVisible();
  const multiCalls = await page.evaluate(() => window.requests);
  const configured = multiCalls.find(call => call.args?.operation === "camera").args;
  const approved = multiCalls.find(call => call.args?.operation === "G1").args;
  assert.equal(configured.camera.refId, "photo");
  assert.equal(configured.camera.fov, 41);
  assert.deepEqual(configured.additionalCameras.map(camera => [camera.refId, camera.fov, camera.referenceBaseline]), [["side", 57, 0.63]]);
  assert.deepEqual(approved.camera, configured.camera);
  assert.deepEqual(approved.additionalCameras, configured.additionalCameras);
  assert.ok(multiCalls.some(call => call.name === "workflow.view" && call.args.refId === "side" && call.args.camera.eye.x < call.args.camera.target.x));
  assert.ok(multiCalls.some(call => call.name === "workflow.view" && call.args.kind === "crop" && call.args.refId === "side" && call.args.checkId === "side-row"));
  await page.goto(url + "?multi&automatic");
  await expect(photoSelect).toHaveValue("photo");
  await expect(freeze).toHaveCount(0);
  await expect(root.getByLabel(/同意将工程从|确认清单中的近似表达/)).toHaveCount(0);
  await renderLowModel();
  await assertPreviewCount(1);
  await expect(button(root, "保存待审机位")).toBeEnabled();
  assert.deepEqual(errors, []);
  console.log("Replication workbench verified all gates, independent evidence, two separate G1 poses, and waiver retirement.");
} finally {
  try { await browser?.close(); }
  finally { await server.close(); }
}
