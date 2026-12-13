import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { button, expect } from "../agent/browser-harness.mjs";
import { startTestVite, viteFsUrl } from "../support/test-host.mjs";

const require = createRequire(import.meta.url);
const playwright = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
const studio = fileURLToPath(new URL("../../apps/studio/", import.meta.url));
const templateModule = viteFsUrl(new URL("../../packages/core/src/workflowTemplates.ts", import.meta.url));
const server = await startTestVite({ root: studio });
let browser;
try {
  const { port } = server.httpServer.address();
  browser = await playwright.chromium.launch({ executablePath: process.env.CHROME_PATH });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/__evidence_bulk__.html", route => route.fulfill({ contentType: "text/html",
    body: '<div id="probe" class="workflow-board"></div><script type="module" src="/__evidence_bulk__.mjs"></script>' }));
  await page.route("**/__evidence_bulk__.mjs", route => route.fulfill({ contentType: "text/javascript", body: `
    import { createTemplateGraph } from ${JSON.stringify(templateModule)};
    import React from "/@id/react";
    import ReactDOM from "/@id/react-dom/client";
    import { WorkflowReplicationWorkbench } from "/src/WorkflowReplicationWorkbench.tsx";

    const hashes = { candidateHash: "c".repeat(64), packHash: "a".repeat(64), cameraHash: "b".repeat(64), checklistHash: "d".repeat(64) };
    const referenceBox = { x: 0, y: 0, width: 1, height: 1 };
    const crop = { x: 0.1, y: 0.2, width: 0.4, height: 0.5 };
    const revisedCrop = { ...crop, x: 0.2 };
    const canvas = document.createElement("canvas");
    canvas.width = 200;
    canvas.height = 100;
    const image = { mimeType: "image/png", data: canvas.toDataURL().split(",")[1] };
    const graph = createTemplateGraph("photo_replica");
    const nodes = Object.fromEntries(graph.instances.map(({ id }) => [id, { nodeId: id, enabled: true, status: "succeeded", attempt: 1 }]));
    nodes["plan.macro"].status = "succeeded";
    nodes["review.g2"].status = "awaiting_review";
    const refs = { refId: "front", sha256: "1".repeat(64), width: 100, height: 100, facing: "+z" };
    const datum = { origin: { x: 0, y: 0, z: 0 }, front: "+z", blocksPerMeter: 1 };
    function makeRow(checkId, { geometry, priority = "P1", candBox = crop, verdict = "pass", independent } = {}) {
      const expected = geometry ? { kind: "count", value: 4 } : { kind: "enum", value: "brick" };
      const observed = verdict === "unknown" ? { kind: "unknown" } : verdict === "pass" ? expected : { kind: "enum", value: "stone" };
      const item = { checkId, label: checkId, refId: "front", priority, layer: "build", guideIds: [], refBox: referenceBox,
        expected, ...(geometry && { geometry: { kind: "columnCount", columns: "columns" } }) };
      return { item, evidence: { checkId, priority, expected, observed, verdict, disposition: "checked", refBox: referenceBox,
        budget: { mode: "block-accurate" }, route: { kind: verdict === "pass" ? "none" : "Human" },
        ...((candBox || independent) && { candBox: candBox || crop }) },
        ...(independent && { critic: { checkId, observed, ...(candBox && { candBox }) } }) };
    }
    const mixed = [
      ...Array.from({ length: 24 }, (_, i) => makeRow("geometry-" + (i + 1), { geometry: true })),
      makeRow("independent-pass", { independent: true, priority: "P0" }),
      makeRow("missing-geometry-box", { geometry: true, candBox: null }),
      makeRow("bad-geometry-box", { geometry: true, candBox: { ...crop, x: 0.9 } }),
      makeRow("builder-pass"),
      makeRow("missing-p0", { priority: "P0", verdict: "unknown" }),
      makeRow("failed-p0", { priority: "P0", independent: true, verdict: "fail" }),
      makeRow("unknown-semantic", { independent: true, verdict: "unknown" }),
      makeRow("missing-critic-box", { independent: true, candBox: null }),
    ];
    const resolved = mixed.map(({ item }) => makeRow(item.checkId, { geometry: Boolean(item.geometry), priority: item.priority,
      independent: !item.geometry, verdict: item.checkId === "failed-p0" ? "fail" : "pass",
      candBox: item.checkId === "geometry-3" ? revisedCrop : crop }));
    let rows = mixed;
    let version = 1;
    let stale = false;
    let snapshotHashes = hashes;
    let gate = "G2";
    const calls = window.calls = [];
    const pack = { mode: "strict", datum, references: [refs], overrides: [], checklist: mixed.map(({ item }) => item) };
    const call = async (name, args) => {
      if (name === "workflow.view") {
        calls.push({ name, args });
        return { ...args, runVersion: version, revision: version, image };
      }
      const { offset, limit } = args.review;
      calls.push({ name, offset });
      return { runId: "bulk-run", runVersion: stale && offset ? version - 1 : version, revision: version,
        review: { scopeId: "root", gate, pack, hashes: snapshotHashes, total: rows.length, items: rows.slice(offset, offset + limit) } };
    };
    const change = async (node, action, args) => {
      calls.push({ node, action, args });
      if (args.operation === "G2") {
        gate = null;
        nodes["review.g2"].status = "succeeded";
        version++;
        render();
      }
      return true;
    };
    const root = ReactDOM.createRoot(document.getElementById("probe"));
    const readPhotos = async () => [];
    function render() {
      const run = { runId: "bulk-run", runVersion: version, preset: "replication", nodes, currentInstance: "review.g2",
        graph, artifacts: { "ref.photo": { nodeId: "ref.photo", approved: true, scopeId: "root", reference: pack } } };
      root.render(React.createElement(WorkflowReplicationWorkbench, { run, call, change, readPhotos, selectedNodeId: "review.g2",
        disabled: false, revision: version, size: { width: 19, height: 12, length: 17 } }));
    }
    window.updateReview = phase => {
      stale = phase === "stale";
      snapshotHashes = phase === "new-candidate" ? { ...hashes, candidateHash: "e".repeat(64) } : hashes;
      if (phase === "restore") rows = mixed.map(row => row.item.checkId === "geometry-3" ?
        { ...row, evidence: { ...row.evidence, candBox: revisedCrop } } : row);
      if (phase === "new-candidate") rows = mixed.map(({ item, evidence }) => ({ item,
        evidence: { ...evidence, candBox: undefined, ...(!item.geometry && { observed: { kind: "unknown" }, verdict: "unknown" }) } }));
      if (phase === "original") rows = mixed;
      if (phase === "resolved") rows = resolved;
      if (phase === "repaired") rows = resolved.map(row => row.item.checkId === "failed-p0" ?
        makeRow("failed-p0", { independent: true, priority: "P0" }) : row);
      version++;
      render();
    };
    render();
  ` }));
  await page.goto(`http://127.0.0.1:${port}/__evidence_bulk__.html`);
  const root = page.locator("#probe");
  const bulk = button(root, "批量采纳已验证项");
  const final = button(root, "批准并提交外壳");
  const submit = button(root, "提交本次审阅证据");
  const row = name => root.getByRole("button", { name: new RegExp(`^${name}( |$)`) });
  const count = (available, adopted) => expect(root.getByText(`可批量采纳 ${available} 项 · 已批量采纳 ${adopted} 项`)).toBeVisible();
  const reviewed = checked => expect(root.getByText(`已审阅 ${checked}/32 项`)).toBeVisible();
  const update = phase => page.evaluate(phase => window.updateReview(phase), phase);
  const actions = () => page.evaluate(() => window.calls.filter(call => call.action));
  const manualBox = root.getByRole("group", { name: "候选证据框（0–1）" }).getByLabel("左", { exact: true });
  async function editGeometry(left) {
    await button(root, "读取对照图").click();
    await button(root, "采纳所示证据框").click();
    await manualBox.fill(String(left));
  }

  await count(25, 0);
  assert.deepEqual(await page.evaluate(() => window.calls.filter(call => call.name === "workflow.get").map(call => call.offset)), [0, 8, 16, 24]);
  await expect(final).toBeDisabled();
  await editGeometry(0.15);
  await button(root, "确认本项审阅").click();
  await row("geometry-2").click();
  await editGeometry(0.18);
  await count(23, 0);
  await bulk.click();
  await count(0, 23);
  await reviewed(24);
  await expect(manualBox).toHaveValue("0.18");
  await expect(bulk).toBeDisabled();
  await expect(submit).toBeDisabled();
  await expect(final).toBeDisabled();
  assert.deepEqual(await actions(), []);
  await button(root, "确认本项审阅").click();
  await reviewed(25);
  for (const label of ["geometry-3", "geometry-24", "independent-pass"]) await expect(row(label)).toContainText("已批量采纳");
  for (const label of ["missing-geometry-box", "bad-geometry-box", "builder-pass", "missing-p0", "failed-p0", "unknown-semantic", "missing-critic-box"]) {
    await expect(row(label)).not.toContainText(/已批量采纳|已审阅/);
  }
  await expect(row("builder-pass")).toContainText("待审阅");
  await row("missing-p0").click();
  await button(root, "读取对照图").click();
  await button(root, "选取整个候选面板").click();
  await expect(button(root, "确认本项审阅")).toBeDisabled();

  await update("stale");
  await expect(root.getByRole("alert")).toContainText("审图数据已更新");
  await expect(bulk).toBeDisabled();
  await expect(submit).toBeDisabled();
  await expect(final).toBeDisabled();
  await update("restore");
  await count(1, 22);
  await reviewed(24);
  await row("geometry-1").click();
  await expect(manualBox).toHaveValue("0.15");
  await bulk.click();
  await reviewed(25);

  await update("resolved");
  await count(6, 23);
  await bulk.click();
  await reviewed(31);
  await expect(final).toBeDisabled();
  await row("failed-p0").click();
  await button(root, "读取对照图").click();
  await button(root, "使用独立审图证据框").click();
  await button(root, "确认本项审阅").click();
  await reviewed(32);
  await expect(final).toBeDisabled();
  assert.deepEqual(await actions(), []);
  await submit.click();
  let [submitted] = await actions();
  assert.equal(submitted.args.operation, "evidence");
  assert.equal(submitted.args.receipt.items.find(item => item.checkId === "failed-p0").verdict, "fail");

  await update("repaired");
  await expect(submit).toBeDisabled();
  await expect(final).toBeDisabled();
  await button(root, "更新本项审阅").click();
  await expect(final).toBeEnabled();
  assert.equal((await actions()).length, 1);
  await final.click();
  await expect(root.getByText("外壳已批准并提交。")).toBeVisible();
  const [, approved] = await actions();
  assert.equal(approved.args.operation, "G2");
  const receipt = approved.args.receipt;
  assert.equal(receipt.hashes.candidateHash, "c".repeat(64));
  assert.equal(receipt.items.length, 32);
  assert.ok(receipt.items.every(item => item.verdict === "pass"));
  assert.deepEqual(receipt.items.slice(0, 3).map(item => item.candBox.x), [0.15, 0.18, 0.2]);

  await page.reload();
  await count(25, 0);
  await bulk.click();
  await reviewed(25);
  await update("new-candidate");
  await count(0, 0);
  await reviewed(0);
  await expect(bulk).toBeDisabled();
  await expect(final).toBeDisabled();
  await update("original");
  await count(25, 0);
  await reviewed(0);
  assert.deepEqual(await actions(), []);
  assert.deepEqual(errors, []);
  console.log("G2 bulk adoption verified pagination, trusted mixed evidence, manual crops, stale review recovery and explicit approval.");
} finally {
  try { await browser?.close(); }
  finally { await server.close(); }
}
