import assert from "node:assert/strict";
import { authorizeWorkspace, button, expect, exportSnapshot, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, hasTouch: true });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  const starterTitle = await page.locator(".project-title").innerText();
  const { read } = await authorizeWorkspace(page, base, starterTitle);
  const toolbar = page.getByRole("group", { name: "画布操作" });
  const surface = page.getByRole("region", { name: "三维建筑画布" });
  const coordinates = page.getByLabel("相机坐标");
  const enter = button(page, "自由视角"), exit = button(page, "退出自由视角");
  const panel = page.getByRole("region", { name: "相机与导览" });
  const walkPosition = page.getByLabel("漫游位置");
  const readPosition = async (output = coordinates) => (await output.innerText()).match(/-?\d+\.\d+/g).map(Number);
  const baseline = await exportSnapshot(page);
  const closeNotice = button(page, "关闭消息");
  const dismissNotice = async () => { if (await closeNotice.isVisible()) await closeNotice.click(); };
  await dismissNotice();
  const rect = await surface.boundingBox();
  const x = Math.round(rect.x + rect.width / 2), y = Math.round(rect.y + rect.height / 2);
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const frame = async () => {
    await settle();
    return page.screenshot({ clip: { x: x - 60, y: y - 60, width: 120, height: 120 } });
  };
  const drag = async (mouseButton, dx, dy) => {
    await page.mouse.move(x, y);
    await page.mouse.down({ button: mouseButton });
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.mouse.up({ button: mouseButton });
  };
  const wheel = async delta => {
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, delta);
    await settle();
  };
  const hold = async (key, until) => {
    await page.keyboard.down(key);
    try { await until(); }
    finally { await page.keyboard.up(key); }
  };
  const expectFrame = async (expected, message) => assert.ok((await frame()).equals(expected), message);

  // Start with a real selection. Every edit tool must survive a preview round trip.
  await toolbar.getByRole("button", { name: "框选" }).click();
  await page.mouse.click(x, y);
  const selection = page.locator(".area-section");
  await expect(selection).toBeVisible();
  const initialSelection = await selection.innerText();
  for (const tool of ["框选", "放置", "擦除"]) {
    const toolButton = toolbar.getByRole("button", { name: tool, exact: true });
    await toolButton.click();
    const normal = await frame();
    await enter.click();
    await expect(exit).toHaveAttribute("aria-pressed", "true");
    await expect(toolButton).toBeDisabled();
    await expect(coordinates).toBeVisible();
    await expect(surface).toBeFocused();
    await surface.press("Home");
    const home = await readPosition();
    const before = await frame();
    await page.mouse.move(x, y);
    await page.mouse.click(x, y);
    assert.deepEqual(await frame(), before, "hover or click drew an edit overlay");
    await drag("left", 55, -10);
    assert.deepEqual(await readPosition(), home, "looking must keep the eye fixed");
    assert.notDeepEqual(await frame(), before, "drag should turn the view");
    await drag("right", -24, 16);
    assert.notDeepEqual(await readPosition(), home);
    await page.keyboard.down("Shift");
    const beforePan = await readPosition();
    await drag("left", 32, 0);
    await page.keyboard.up("Shift");
    assert.notDeepEqual(await readPosition(), beforePan);
    const beforeWheel = await readPosition();
    await page.mouse.wheel(0, -120);
    await expect.poll(readPosition).not.toEqual(beforeWheel);
    for (const key of ["ArrowUp", "e", "q"]) {
      const old = await readPosition();
      await hold(key, () => expect.poll(readPosition).not.toEqual(old));
    }
    await surface.press("Home");
    assert.deepEqual(await readPosition(), home);
    await surface.press("Escape");
    await expect(toolButton).toBeEnabled();
    await expect(toolButton).toHaveAttribute("aria-pressed", "true");
    await expectFrame(normal, `${tool}: Escape should restore the preview`);
  }
  await button(page, "结构").click();
  assert.equal(await selection.innerText(), initialSelection);

  await toolbar.getByRole("button", { name: "检查", exact: true }).click();
  const { projectId, revision, contextRevision } = await read("scene_state");
  const fov = 49;
  await read("domain_call", { domain: "construction", action: "set_view", args: { opId: crypto.randomUUID(), guards: { projectId: projectId, revision: revision, contextRevision: contextRevision }, fov } });
  const captureCameraFrame = async () => {
    await settle();
    const { cameraPose, camera, fov, focus, lighting, maxLayer, section, width, height, pose, view } =
      await read("scene_render", { revision: revision, source: "viewport", download: false });
    const { eye, target, scale } = cameraPose;
    assert.equal(view.panel, "3d");
    assert.equal(view.currentView, true);
    assert.ok([eye.x, eye.y, eye.z, target.x, target.y, target.z, scale, fov].every(Number.isFinite));
    assert.ok(scale > 0 && width > 0 && height > 0);
    assert.deepEqual(pose, { position: eye, target });
    return { cameraPose, camera, fov, focus, lighting, maxLayer, section, width, height };
  };
  const customizeOrbit = async () => {
    await surface.press("Home");
    await drag("left", 70, 24);
    await drag("right", 32, -12);
    await wheel(-250);
  };
  await button(page, "相机与导览").click();
  await customizeOrbit();
  const perspective = await frame();
  await drag("left", -45, 18);
  const orbited = await frame();
  const orbitedCamera = await captureCameraFrame();
  assert.ok(!orbited.equals(perspective), "normal mouse drag should orbit");
  await wheel(-200);
  const zoomed = await frame();
  const zoomedCamera = await captureCameraFrame();
  assert.ok(!zoomed.equals(orbited), "normal mouse wheel should zoom");
  assert.ok(zoomedCamera.cameraPose.scale < orbitedCamera.cameraPose.scale);
  await customizeOrbit();
  await expectFrame(perspective, "reference orbit must be repeatable");
  const beforeButton = await captureCameraFrame();
  assert.notDeepEqual(orbitedCamera.cameraPose.eye, beforeButton.cameraPose.eye, "normal mouse drag should move the orbit eye");
  assert.equal(beforeButton.camera, "perspective");
  assert.equal(beforeButton.cameraPose.projection, "perspective");
  assert.equal(beforeButton.cameraPose.fov, fov);
  assert.equal(beforeButton.fov, fov);

  await button(page, "步行").click();
  await expect(surface).toBeFocused();
  await panel.getByRole("button", { name: "自由视角预览" }).click();
  const walkEye = await readPosition();
  assert.deepEqual(walkEye, [9.5, 1.62, 16.5]);
  await expect(panel.getByRole("button", { name: "自由视角预览" })).toHaveAttribute("aria-pressed", "true");
  // Set the eye inside the height of the solid cobblestone at X = 9, Z = 15.
  await drag("right", 0, -56);
  assert.equal((await readPosition())[1], 0.5);
  await hold("w", () => expect.poll(async () => (await readPosition())[2]).toBeLessThan(14.75));
  const crossedWall = await readPosition();
  assert.deepEqual(crossedWall.slice(0, 2), [9.5, 0.5]);
  await hold("q", () => expect.poll(async () => (await readPosition())[1]).toBeLessThan(-0.5));
  const crossedFloor = await readPosition();

  await surface.press("Home");
  const turnEye = await readPosition();
  await wheel(-120);
  const beforeTurn = (await readPosition()).map((value, index) => value - turnEye[index]);
  await wheel(120);
  const beforeLook = await frame();
  await drag("left", 132, -30);
  assert.deepEqual(await readPosition(), turnEye, "looking should keep the eye fixed");
  assert.ok(!(await frame()).equals(beforeLook), "looking should visibly change the view");
  await wheel(-120);
  const afterTurn = (await readPosition()).map((value, index) => value - turnEye[index]);
  const dot = beforeTurn.reduce((sum, value, index) => sum + value * afterTurn[index], 0);
  const turnDegrees = Math.acos(dot / (Math.hypot(...beforeTurn) * Math.hypot(...afterTurn))) * 180 / Math.PI;
  assert.ok(turnDegrees > 25, `wheel should follow the new gaze (${turnDegrees.toFixed(1)}°)`);
  const beforeTravel = await readPosition();
  await hold("e", () => expect.poll(async () => (await readPosition())[1]).toBeGreaterThan(beforeTravel[1] + 18));
  const travelled = (await readPosition())[1] - beforeTravel[1];

  await button(page, "飞行").click();
  await expect(walkPosition).toBeVisible();
  await enter.click();
  await surface.press("Home");
  const beforeTouch = await readPosition();
  const touch = await context.newCDPSession(page);
  const fingers = (left, right) => [{ id: 1, x: left, y }, { id: 2, x: right, y }];
  await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: fingers(x - 20, x + 20) });
  await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: fingers(x - 40, x + 40) });
  await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect.poll(readPosition).not.toEqual(beforeTouch);
  const duringButton = await captureCameraFrame();
  assert.notDeepEqual(duringButton.cameraPose.eye, beforeButton.cameraPose.eye);
  assert.notDeepEqual(duringButton.cameraPose.target, beforeButton.cameraPose.target);
  await exit.click();
  await expect(coordinates).toHaveCount(0);
  await expect(toolbar.getByRole("button", { name: "擦除" })).toBeEnabled();
  const afterButton = await captureCameraFrame();
  assert.deepEqual(afterButton, beforeButton, "the exit button should restore the live perspective camera frame");
  await expectFrame(perspective, "the exit button should restore the frame from before walking");
  await drag("left", -45, 18);
  await expectFrame(orbited, "real mouse orbit should resume from the restored frame");
  assert.deepEqual(await captureCameraFrame(), orbitedCamera, "real mouse orbit should reproduce the reference camera frame");
  await wheel(-200);
  await expectFrame(zoomed, "the wheel should zoom from the restored orbit distance");
  assert.deepEqual(await captureCameraFrame(), zoomedCamera, "perspective wheel zoom should reproduce the reference camera frame");

  const customizeTop = async () => {
    await surface.press("Home");
    await button(page, "顶视图").click();
    await drag("right", -28, 16);
    await wheel(-160);
  };
  await customizeTop();
  const top = await frame();
  assert.ok(!top.equals(zoomed), "top projection should differ from perspective");
  await wheel(-180);
  const topZoomed = await frame();
  const topZoomedCamera = await captureCameraFrame();
  assert.ok(!topZoomed.equals(top), "orthographic wheel zoom should change the view");
  await customizeTop();
  const beforeEscape = await captureCameraFrame();
  assert.equal(beforeEscape.camera, "top");
  assert.equal(beforeEscape.cameraPose.projection, "orthographic");
  assert.equal(beforeEscape.cameraPose.fov, fov);
  assert.equal(beforeEscape.fov, fov);
  assert.ok(topZoomedCamera.cameraPose.scale < beforeEscape.cameraPose.scale);
  await enter.click();
  await surface.press("Home");
  await drag("left", 65, 35);
  const duringEscape = await captureCameraFrame();
  assert.equal(duringEscape.cameraPose.projection, "perspective");
  assert.notDeepEqual(duringEscape.cameraPose.eye, beforeEscape.cameraPose.eye);
  assert.notDeepEqual(duringEscape.cameraPose.target, beforeEscape.cameraPose.target);
  await panel.getByRole("button", { name: "飞行", exact: true }).press("Escape");
  await expect(coordinates).toHaveCount(0);
  const afterEscape = await captureCameraFrame();
  assert.deepEqual(afterEscape, beforeEscape, "Escape should restore the live orthographic camera frame");
  await expectFrame(top, "Escape outside the canvas should restore the panned orthographic frame");
  await wheel(-180);
  await expectFrame(topZoomed, "wheel zoom should keep the restored orthographic projection");
  assert.deepEqual(await captureCameraFrame(), topZoomedCamera, "orthographic wheel zoom should reproduce the reference camera frame");

  await button(page, "步行").click();
  await button(page, "飞行").click();
  await button(page, "退出漫游").click();
  await expectFrame(topZoomed, "exiting roam should restore the original frame across walk and fly");

  await enter.click();
  await surface.press("Home");
  await wheel(-240);
  await button(page, "分层视图").click();
  await expect(surface).toHaveCount(0);
  await button(page, "三维视图").click();
  await expect(enter).toBeVisible();
  await expectFrame(topZoomed, "remounting should remember the normal 3D frame");

  // A held pointer may span the transition, for example when a second finger toggles preview.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await enter.evaluate(element => element.click());
  await page.mouse.up();
  await page.mouse.down();
  await exit.evaluate(element => element.click());
  await page.mouse.up();
  assert.deepEqual(await exportSnapshot(page), baseline);
  await dismissNotice();
  await toolbar.getByRole("button", { name: "放置" }).click();
  await surface.press("Home");
  await page.mouse.click(x, y);
  await saved(page);
  assert.notDeepEqual(await exportSnapshot(page), baseline, "editing resumes after leaving preview");

  await dismissNotice();
  await enter.click();
  await wheel(-250);
  await button(page, "切换工程").click();
  await button(page, "新建工程").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("相机切换测试");
  await button(page, "创建工程").click();
  await saved(page);
  await expect(button(page, "相机切换测试")).toBeVisible();
  await expect(enter).toBeVisible();
  await expect(coordinates).toHaveCount(0);
  const newProjectFrame = await frame();
  await surface.press("Home");
  await expectFrame(newProjectFrame, "a different project should start with its own default frame");
  await enter.click();
  await drag("left", 120, 60);
  await exit.click();
  await expectFrame(newProjectFrame, "the next movement session should restore its own project");

  await enter.click();
  await wheel(-250);
  await button(page, "切换工程").click();
  await page.getByRole("dialog").getByRole("button", { name: starterTitle, exact: true }).click();
  await saved(page);
  await expect(page.locator(".project-title")).toHaveText(starterTitle);
  await expect(enter).toBeVisible();
  const reopenedFrame = await frame();
  assert.ok(!reopenedFrame.equals(newProjectFrame));
  await surface.press("Home");
  await expectFrame(reopenedFrame, "reopening the starter should fit its own scene again");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ base, walkEye, crossedWall, crossedFloor, turnDegrees, travelled,
    cameraFrames: { exitButton: { before: beforeButton, during: duringButton, after: afterButton },
      escape: { before: beforeEscape, during: duringEscape, after: afterEscape } },
    restored: ["free-exit", "roam-exit", "escape", "viewport-remount", "project-switch"],
    controls: ["mouse-orbit", "wheel-perspective", "wheel-orthographic"] }));
  await page.close();
});
