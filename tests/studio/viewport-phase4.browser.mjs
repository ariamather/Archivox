import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function exerciseViewport(page, url, saveArtifact, decodeVideo = video => decodeViewportVideo(page, video)) {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  const button = name => page.getByRole("button", { name, exact: true });
  const surface = page.getByRole("region", { name: "三维建筑画布" });
  const position = page.getByLabel("漫游位置", { exact: true });
  const selectedArea = page.locator(".area-section");
  const cameraPanel = page.getByRole("region", { name: "相机与导览" });
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const saved = () => page.locator(".save-status").filter({ hasText: "已存于本机" }).waitFor();

  if (url) await page.goto(url);
  await saved();
  await surface.waitFor();
  await button("顶视图").click();
  await settle();

  const viewport = await surface.boundingBox();
  const { x, y, width, height } = viewport;
  const unit = 0.81 / Math.max(19 / width, 17 / height);
  const address = (blockX, blockZ) => ({
    x: x + width / 2 + (blockX + 0.5 - 19 / 2) * unit,
    y: y + height / 2 + (blockZ + 0.5 - 17 / 2) * unit,
  });
  async function selectAt(blockX, blockZ) {
    const point = address(blockX, blockZ);
    await page.mouse.click(point.x, point.y);
  }
  async function download(action) {
    const download = page.waitForEvent("download", { timeout: 60000 });
    await action();
    return readFile(await (await download).path());
  }
  const screenshotFormat = saveArtifact ?? download;

  await button("框选").click();
  const start = address(9, 4), end = address(4, 13);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 16 });
  await page.mouse.up();
  assert.match(await selectedArea.textContent(), /X 4–9.*Y 4–9/);
  await button("命名部件").click();
  await page.getByRole("dialog").getByRole("textbox").fill("屋顶测试");
  await page.getByRole("dialog").getByRole("button", { name: "保存", exact: true }).click();
  await saved();
  await button("球形笔刷").click();
  await selectAt(9, 7);
  const sphere = Number((await selectedArea.textContent()).match(/已标记 (\d+) 格/)?.[1]);
  assert(sphere > 1 && sphere < 24, `Unexpected radius-2 brush result: ${sphere}`);
  await button("连续表面").click();
  await selectAt(9, 7);
  assert.match(await selectedArea.textContent(), /已标记 11 格/);
  await button("清空选区").click();
  assert.equal(await selectedArea.count(), 0);

  await button("相机与导览").click();
  const fullPng = await screenshotFormat(() => button("PNG 快照").click(), "png");
  assert.equal(fullPng.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  await button("切片").click();
  const xUpper = page.getByRole("slider", { name: "X 轴剖切上限" });
  const yUpper = page.getByRole("slider", { name: "Y 轴剖切上限" });
  const zLower = page.getByRole("slider", { name: "Z 轴剖切下限" });
  await xUpper.focus();
  await xUpper.press("End");
  for (let step = 0; step < 8; step++) await xUpper.press("ArrowLeft");
  await yUpper.focus();
  await yUpper.press("Home");
  for (let step = 0; step < 3; step++) await yUpper.press("ArrowRight");
  await zLower.focus();
  await zLower.press("Home");
  for (let step = 0; step < 8; step++) await zLower.press("ArrowRight");
  assert.equal(await xUpper.inputValue(), "10");
  assert.equal(await yUpper.inputValue(), "3");
  assert.equal(await zLower.inputValue(), "8");
  const cutPng = await screenshotFormat(() => button("PNG 快照").click(), "png");
  assert.notDeepEqual(cutPng, fullPng);
  assert.equal(cutPng.readUInt32BE(16), fullPng.readUInt32BE(16));
  assert.equal(cutPng.readUInt32BE(20), fullPng.readUInt32BE(20));
  await button("重置剖切").click();
  await button("切片").click();
  await button("隐藏 屋顶测试").click();
  const hiddenPng = await screenshotFormat(() => button("PNG 快照").click(), "png");
  await button("只看 屋顶测试").click();
  const isolatedPng = await screenshotFormat(() => button("PNG 快照").click(), "png");
  assert.notDeepEqual(hiddenPng, fullPng);
  assert.notDeepEqual(isolatedPng, fullPng);
  assert.notDeepEqual(isolatedPng, hiddenPng);
  await button("只看 屋顶测试").click();

  await button("步行").click();
  assert.match(await position.textContent(), /Y 0\.00 · Z 16\.50/);
  await page.keyboard.down("KeyW");
  await page.waitForTimeout(420);
  await page.keyboard.up("KeyW");
  const zAtWall = Number((await position.textContent()).match(/Z (\d+\.\d+)/)?.[1]);
  assert(zAtWall >= 16.28 && zAtWall < 16.32, `Player should stop at the path wall: ${zAtWall}`);
  await page.keyboard.down("KeyW");
  await page.keyboard.down("Space");
  await page.waitForTimeout(530);
  await page.keyboard.up("Space");
  await page.keyboard.up("KeyW");
  const zAfterJump = Number((await position.textContent()).match(/Z (\d+\.\d+)/)?.[1]);
  assert(zAfterJump < 15.95, `Player should jump onto the path: ${zAfterJump}`);
  await button("飞行").click();
  const heightBeforeFlight = Number((await position.textContent()).match(/Y (\d+\.\d+)/)?.[1]);
  await page.keyboard.down("Space");
  await page.waitForTimeout(320);
  await page.keyboard.up("Space");
  const heightAfterFlight = Number((await position.textContent()).match(/Y (\d+\.\d+)/)?.[1]);
  assert(heightAfterFlight > heightBeforeFlight + 0.5);
  await button("退出漫游").click();

  await button("查看全景").click();
  await button("保存当前镜头").click();
  await saved();
  await surface.focus();
  for (let turn = 0; turn < 4; turn++) await surface.press("ArrowLeft");
  await button("保存当前镜头").click();
  await saved();
  await cameraPanel.getByRole("button", { name: "前往 镜头 2" }).waitFor();
  await button("检查镜头路线").click();
  await cameraPanel.getByRole("status").filter({ hasText: "镜头路线畅通" }).waitFor();
  await button("播放导览").click();
  await button("停止导览").waitFor();
  await button("播放导览").waitFor({ timeout: 5000 });

  const video = await screenshotFormat(() => button("导出 MP4").click(), "mp4");
  assert.equal(video.subarray(4, 8).toString("ascii"), "ftyp");
  assert(video.includes(Buffer.from("avcC")), "Expected an AVC decoder configuration in the MP4");
  const decoded = await decodeVideo(video);
  assert.deepEqual([decoded.width, decoded.height], [1920, 1080]);
  assert(decoded.duration > 2.9 && decoded.duration < 3.1);
  assert(decoded.changing && decoded.colors > 10, `MP4 should show a rendered, moving building: ${JSON.stringify(decoded)}`);

  await page.reload();
  await saved();
  await button("相机与导览").click();
  await button("前往 镜头 1").waitFor();
  await button("前往 镜头 2").waitFor();

  assert.deepEqual(errors, []);
  return { decoded, pngBytes: fullPng.length, mp4Bytes: video.length };
}

export async function decodeViewportVideo(page, video) {
  return page.evaluate(async encoded => {
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    const video = document.createElement("video");
    const url = URL.createObjectURL(new Blob([bytes], { type: "video/mp4" }));
    video.preload = "auto";
    video.muted = true;
    video.style.cssText = "position:fixed;top:0;left:0;width:192px;height:108px;pointer-events:none";
    document.body.append(video);
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const frame = () => {
      const canvas = document.createElement("canvas");
      canvas.width = 48;
      canvas.height = 27;
      const context = canvas.getContext("2d");
      context.drawImage(video, 0, 0, 48, 27);
      return Array.from(context.getImageData(0, 0, 48, 27).data);
    };
    const loaded = new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error(video.error.message));
    });
    try {
      video.src = url;
      await loaded;
      await paint();
      const first = frame();
      await new Promise(resolve => { video.onseeked = resolve; video.currentTime = video.duration - 0.2; });
      await paint();
      const last = frame();
      return { width: video.videoWidth, height: video.videoHeight, duration: video.duration,
        changing: first.some((value, index) => Math.abs(value - last[index]) > 12),
        colors: new Set(first).size };
    } finally {
      video.remove();
      URL.revokeObjectURL(url);
    }
  }, video.toString("base64"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH ?? "playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ["--enable-unsafe-swiftshader"] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
    const result = await exerciseViewport(page, process.env.STUDIO_URL ?? "http://127.0.0.1:4186/");
    console.log(JSON.stringify({ browser: browser.version(), ...result }));
  } finally {
    await browser.close();
  }
}
