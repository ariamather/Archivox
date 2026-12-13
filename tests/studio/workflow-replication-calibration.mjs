import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { button, expect } from "../agent/browser-harness.mjs";

const requireStudio = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
const { Vector3, PerspectiveCamera } = requireStudio("three");

// Draw an independent photograph with Three's actual review projection. Embed the
// 640 × 400 film in a larger source so full-source and crop coordinates differ.
export async function calibrationPhoto(page) {
  const camera = new PerspectiveCamera(38, 640 / 400, 0.025, 1000);
  camera.position.set(18, 12, 37);
  camera.lookAt(6, 3.75, 4.5);
  camera.updateMatrixWorld();
  const points = Array.from({ length: 8 }, (_, i) => {
    const p = new Vector3((i & 1) * 12, (i >> 1 & 1) * 7.5, (i >> 2 & 1) * 9).project(camera);
    return { x: (p.x + 1) / 2, y: (1 - p.y) / 2 };
  });
  const url = await page.evaluate(points => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 800, height: 500 });
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#b2cace"; ctx.fillRect(0, 0, 800, 500);
    for (const [color, ...ids] of [["#948576", 1, 3, 7, 5], ["#ddd9ce", 2, 3, 7, 6], ["#b69b86", 4, 5, 7, 6]]) {
      ctx.beginPath();
      for (const i of ids) ctx.lineTo(80 + points[i].x * 640, 50 + points[i].y * 400);
      ctx.closePath(); ctx.fillStyle = color; ctx.fill(); ctx.stroke();
    }
    return canvas.toDataURL();
  }, points);
  return { points, file: { name: "calibration.png", mimeType: "image/png", buffer: Buffer.from(url.split(",")[1], "base64") } };
}

export async function cropCalibrationPhoto(page, board) {
  await board.getByText("预览与裁切", { exact: true }).click();
  const image = board.getByAltText("待上传照片");
  await image.scrollIntoViewIfNeeded();
  const r = await image.boundingBox();
  await page.mouse.move(r.x + 10, r.y + 10); await page.mouse.down();
  await page.mouse.move(r.x + r.width - 10, r.y + r.height - 10); await page.mouse.up();
  const fields = board.getByRole("group", { name: "照片裁切框（0–1）" });
  for (const [name, value] of [["宽", ".8"], ["高", ".8"], ["左", ".1"], ["顶", ".1"]]) {
    await fields.getByLabel(name, { exact: true }).fill(value);
  }
}

export async function pickCalibration(page, board, points, { manual = true } = {}) {
  await board.getByLabel("每米方块数").fill("0");
  await board.getByLabel("角点校准照片").selectOption({ index: 1 });
  await expect(board).toContainText("请先填写有效的基准原点和每米方块数");
  await expect(board.getByRole("img", { name: "可旋转的校准白模与参考照片" })).toHaveCount(0);
  await board.getByLabel("每米方块数").fill("1.5");
  await board.getByLabel("角点校准照片").selectOption({ index: 1 });
  const scene = board.getByRole("img", { name: "可旋转的校准白模与参考照片" });
  await expect(scene).toHaveAttribute("viewBox", "0 0 640 400");
  const slider = board.getByLabel("参考图不透明度");
  await slider.fill("80");
  await expect(scene.locator("image")).toHaveAttribute("opacity", "0.8");
  await board.getByLabel("参考叠图", { exact: true }).uncheck();
  await expect(scene.locator("image")).toHaveCount(0);
  await board.getByLabel("参考叠图", { exact: true }).check();
  await slider.fill("42");

  await scene.scrollIntoViewIfNeeded();
  const c = scene.locator('[data-world-corner="7"]');
  const before = await c.getAttribute("cx");
  const drag = await scene.boundingBox();
  await page.mouse.move(drag.x + 35, drag.y + 35); await page.mouse.down();
  await page.mouse.move(drag.x + 28, drag.y + 38, { steps: 4 }); await page.mouse.up();
  assert.notEqual(await c.getAttribute("cx"), before);
  await expect(board).toContainText("已配对 0/8");
  for (const [n, i] of [4, 5, 7, 6, 3, 1].entries()) {
    await scene.scrollIntoViewIfNeeded();
    const r = await scene.boundingBox();
    if (n === 2) {
      await page.mouse.click(r.x + points[4].x * r.width, r.y + points[4].y * r.height);
      const target = await scene.locator(`[data-world-corner="${i}"]`).boundingBox();
      await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);
      await expect(board.getByRole("alert")).toContainText("角点重复或间距太小");
      await expect(button(board, manual ? "应用机位并批准参考" : "采用机位草案")).toBeDisabled();
      await button(board, "撤销上一点").click();
      await scene.scrollIntoViewIfNeeded();
    }
    const rect = await scene.boundingBox();
    await page.mouse.click(rect.x + points[i].x * rect.width, rect.y + points[i].y * rect.height);
    await expect(board).toContainText("请点对应的白模角点");
    await expect(scene.locator("text").nth(n)).toHaveText(String(n + 1));
    if (n === 0) {
      await page.mouse.click(r.x + 4, r.y + 4);
      await expect(board).toContainText("请点击白模上可见的角点");
    }
    const corner = await scene.locator(`[data-world-corner="${i}"]`).boundingBox();
    await page.mouse.click(corner.x + corner.width / 2, corner.y + corner.height / 2);
    await expect(board).toContainText(`已配对 ${n + 1}/8`);
    if (n >= 2) await expect(board.getByLabel("校准重投影误差").getByRole("listitem")).toHaveCount(n + 1);
  }
  await expect(button(board, "保存参考草案")).toBeDisabled();
  const error = board.getByLabel("校准重投影误差");
  await expect(error.getByRole("listitem")).toHaveCount(6);
  return await error.textContent();
}

export async function readCalibration(page) {
  return page.evaluate(async () => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try {
      const rows = await read(db.transaction("workflowRuns").objectStore("workflowRuns").getAll());
      const { run } = rows.find(row => row.run?.preset === "replication");
      const referenceId = run.graph?.instances?.find(instance => instance.typeId === "reference")?.id;
      const artifact = run.artifacts[referenceId];
      const pack = artifact.reference;
      return { approved: artifact.approved, fit: pack.calibrations[0], datum: pack.datum,
        reference: pack.references[0], camera: run.replication.camera, approval: run.replication.layoutApproval };
    } finally { db.close(); }
  });
}
