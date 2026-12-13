import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { workflowEdgeKey } from "../../packages/core/src/workflowGraph.ts";
import { authoredShellGraph } from "./workflow-semantic-fixtures.mjs";
import { authorizeWorkspace, button, expect, openWorkflow, saved, withStudioBrowser } from "../agent/browser-harness.mjs";

const proof = process.env.WORKFLOW_GRAPH_PROOF;
if (proof) await mkdir(proof, { recursive: true });

await withStudioBrowser(async (browser, base) => {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(base);
  await saved(page);
  await button(page, "新建建筑").click();
  await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("流程节点与建筑验收");
  await button(page, "创建工程").click();
  await saved(page);

  const client = await authorizeWorkspace(page, base, "流程节点与建筑验收");
  const graph = authoredShellGraph({ roles: true });
  await openWorkflow(client, graph);

  const nav = page.getByRole("navigation", { name: "工作室导航" });
  const buildMode = button(nav, "建筑");
  const graphMode = button(nav, "工作流画板");
  const board = page.getByRole("complementary", { name: "工作流画板" });
  const canvas = board.getByRole("region", { name: "工作流节点画布" });
  const building = page.getByRole("region", { name: "三维建筑画布" });
  const stage = id => board.locator(`[data-workflow-node="${id}"]`);
  const heading = id => stage(id).locator(".workflow-node-heading");
  const stages = board.locator("[data-workflow-node]");
  const status = (id, value) => expect(stage(id)).toHaveAttribute("data-workflow-status", value);
  const wires = board.locator("[data-workflow-edge]");
  const wire = (from, to, type) => board.locator(`[data-workflow-edge="${from}:${to}:${type}"]`);
  const socket = (node, type, direction) =>
    board.locator(`[data-workflow-socket][data-node-id="${node}"][data-port-type="${type}"][data-port-direction="${direction}"]`);
  const jump = () => button(board.getByRole("group", { name: "画布视图" }), "跳到当前阶段").click();
  const screenshot = name => proof ? page.screenshot({ path: join(proof, name + ".png") }) : undefined;
  const ids = ["plan.brief", "palette.roles", "plan.shell", "build.shell", "review.shell", "plan.rooms", "build.interior", "review.interior"];

  async function bounds(element) {
    const rect = await element.boundingBox();
    assert.ok(rect, "an element from the actual workbench has visible geometry");
    return rect;
  }
  const center = async element => {
    const { x, y, width, height } = await bounds(element);
    return { x: x + width / 2, y: y + height / 2 };
  };
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const fit = async () => {
    await button(board, "适应画布").click();
    await frame();
  };
  async function drag(from, to) {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, { steps: 10 });
    await page.mouse.up();
    await frame();
  }
  const roundRect = rect => Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, Math.round(value)]));
  const getCamera = async () => roundRect(await bounds(heading("plan.brief")));
  const getViewOffset = async () => {
    const card = await bounds(heading("plan.brief"));
    const viewport = await bounds(canvas);
    return roundRect({ x: card.x - (viewport.x + viewport.width / 2),
      y: card.y - (viewport.y + viewport.height / 2), width: card.width, height: card.height });
  };
  const getLayout = async () => {
    const first = await bounds(heading("plan.brief"));
    return Promise.all(ids.map(async id => {
      const { x, y, width } = await bounds(heading(id));
      return [Math.round((x - first.x) / width * 100), Math.round((y - first.y) / width * 100)];
    }));
  };
  const checkWires = edges => expect.poll(async () => (await wires.evaluateAll(elements => elements
    .map(element => element.getAttribute("data-workflow-edge")))).sort())
    .toEqual(edges.map(workflowEdgeKey).sort());
  const viewportPoint = element => element.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    for (let row = .88; row >= .5; row -= .08) for (let col = .5; col <= .9; col += .07) {
      const px = x + width * col;
      const py = y + height * row;
      const target = document.elementFromPoint(px, py);
      if (target && el.contains(target) && !target.closest("button, [data-workflow-node], [data-workflow-edge]")) return { x: px, y: py };
    }
    throw Error("No unobstructed graph background to pan.");
  });

  const navigationText = await nav.getByRole("button").allTextContents();
  assert.deepEqual(navigationText.map(label => label.trim()), ["建筑", "工作流画板", "工程库"]);
  const before = await bounds(building);
  await expect(buildMode).toHaveAttribute("aria-current", "page");
  await graphMode.click();
  await expect(graphMode).toHaveAttribute("aria-current", "page");
  await expect(board).toBeVisible();
  await expect(building).toBeHidden();
  await expect(stages).toHaveCount(8);
  assert.deepEqual(await stages.evaluateAll(cards => cards.map(card => card.dataset.workflowNode).sort()), ids.toSorted());
  for (const id of ids) await status(id, "ready");
  await expect(button(board, "创建工作流")).toHaveCount(0);
  await checkWires(graph.edges);
  for (const [from, to] of [["review.shell", "build.shell"], ["review.interior", "build.interior"]]) {
    await expect(wire(from, to, "INSPECTION_REPORT")).toHaveAttribute("d", /\bC\b/);
  }
  const firstView = await bounds(canvas);
  for (const id of ids) {
    const rect = await bounds(heading(id));
    assert.ok(rect.x >= firstView.x && rect.x + rect.width <= firstView.x + firstView.width + 1 &&
      rect.y >= firstView.y && rect.y + rect.height <= firstView.y + firstView.height + 1, id + " is in the opening view");
  }
  const initialLayout = await getLayout();
  assert.ok(new Set(initialLayout.map(([, y]) => y)).size > 1);
  await screenshot("workflow-graph-before-create");

  const beforePan = await getCamera();
  const empty = await viewportPoint(canvas);
  await drag(empty, { x: empty.x + 75, y: empty.y - 62 });
  const afterPan = await getCamera();
  assert.ok(afterPan.x > beforePan.x + 65 && afterPan.y < beforePan.y - 52);
  assert.equal(afterPan.width, beforePan.width);
  await jump();
  await expect(heading("plan.brief")).toBeInViewport();
  assert.notDeepEqual(await getCamera(), afterPan);

  await fit();
  const target = await viewportPoint(canvas);
  const afterFit = await getCamera();
  await page.mouse.move(target.x, target.y);
  await page.mouse.wheel(0, -160);
  await frame();
  const afterWheel = await getCamera();
  assert.ok(afterWheel.width > afterFit.width);
  const ratio = afterWheel.width / afterFit.width;
  assert.ok(Math.abs(afterWheel.x - (target.x + (afterFit.x - target.x) * ratio)) < 8, "wheel zoom anchored at pointer X");
  assert.ok(Math.abs(afterWheel.y - (target.y + (afterFit.y - target.y) * ratio)) < 8, "wheel zoom anchored at pointer Y");
  await page.mouse.wheel(0, -10000);
  await frame();
  const largest = await getCamera();
  await expect(canvas).toHaveAttribute("data-workflow-zoom", "1.5");
  await page.mouse.wheel(0, -10000);
  await frame();
  assert.equal((await getCamera()).width, largest.width);
  await page.mouse.wheel(0, 20000);
  await frame();
  const smallest = await getCamera();
  await expect(canvas).toHaveAttribute("data-workflow-zoom", "0.5");
  await page.mouse.wheel(0, 20000);
  await frame();
  assert.equal((await getCamera()).width, smallest.width);
  assert.ok(Math.abs(largest.width / smallest.width - 3) < .04, "0.5–1.5 zoom range");

  await fit();
  const defaultN3 = await center(heading("plan.shell"));
  const defaultN4 = await center(heading("build.shell"));
  await drag(defaultN3, { x: defaultN3.x + 42, y: defaultN3.y + 38 });
  const movedN3 = await center(heading("plan.shell"));
  const staticN4 = await center(heading("build.shell"));
  assert.ok(movedN3.x - defaultN3.x > 36 && movedN3.y - defaultN3.y > 32);
  assert.ok(Math.abs(staticN4.x - defaultN4.x) < 2);
  assert.notEqual((await getLayout())[2][0], initialLayout[2][0]);
  await button(board, "重置布局").click();
  assert.deepEqual(await getLayout(), initialLayout);

  const feedback = wire("review.shell", "build.shell", "INSPECTION_REPORT");
  const disconnect = await feedback.evaluate(path => {
    const point = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
    return { x: point.x, y: point.y };
  });
  await page.mouse.click(disconnect.x, disconnect.y);
  await button(board, "断开连线").click();
  await expect(feedback).toHaveCount(0);
  const withoutFeedback = graph.edges.filter(({ from, type }) => from !== "review.shell" || type !== "INSPECTION_REPORT");
  await checkWires(withoutFeedback);
  for (const id of ids) await status(id, "ready");
  await screenshot("workflow-graph-disconnected");

  const source = await center(socket("build.shell", "CANDIDATE_SCENE", "output"));
  const incompatible = await center(socket("build.interior", "INTERIOR_GUIDES", "input"));
  await drag(source, incompatible);
  await expect(board.getByText(/端口.*不兼容|不兼容.*端口|工作流连接无效|无法连接|already|duplicate|paired/i)).toBeVisible();
  await checkWires(withoutFeedback);
  await expect(wire("build.shell", "build.interior", "CANDIDATE_SCENE")).toHaveCount(0);

  const activeLayout = await center(heading("plan.shell"));
  await drag(activeLayout, { x: activeLayout.x + 33, y: activeLayout.y + 29 });
  const changedLayout = await getLayout();
  const beforeReload = await getViewOffset();
  await page.reload();
  await saved(page);
  if (!(await board.isVisible())) await graphMode.click();
  await checkWires(withoutFeedback);
  await expect.poll(getLayout).toEqual(changedLayout);
  await expect.poll(getViewOffset).toEqual(beforeReload);
  await screenshot("workflow-graph-configured");

  const unsplitGraph = await bounds(canvas);
  await button(board, "并排预览").click();
  await expect(board).toBeVisible();
  await expect(building).toBeVisible();
  const split = await bounds(building);
  const graphViewport = await bounds(canvas);
  assert.ok(split.height > before.height * .75 && split.width > before.width * .28, "split preview remains a full-height 3D viewport");
  assert.ok(graphViewport.height > unsplitGraph.height * .85 && graphViewport.width > before.width * .28, "the node canvas still has editing room");
  assert.ok(split.x + split.width <= graphViewport.x + 2 || graphViewport.x + graphViewport.width <= split.x + 2, "the 3D and graph views have independent space");
  await expect(building.locator("canvas.build-gl")).toBeVisible();
  await screenshot("workflow-graph-3d-split");

  await buildMode.click();
  await expect(buildMode).toHaveAttribute("aria-current", "page");
  await expect(board).toBeHidden();
  await expect(building).toBeVisible();
  const returned = await bounds(building);
  assert.ok(returned.width > split.width * 1.4 && returned.height >= split.height - 2);
  await screenshot("workflow-graph-build-return");
  assert.deepEqual(errors, []);
  await context.close();
});

console.log("Workflow graph UI passed for navigation, eight named instances, viewport gestures, graph edits and persistence, and full-height split.");
