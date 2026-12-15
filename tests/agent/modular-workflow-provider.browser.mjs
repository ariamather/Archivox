import { demoSize } from "../../apps/studio/src/scene.ts";
import { authoredShellGraph, houseExecutionInput } from "../studio/workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { authorizeWorkspace, button, captureTestClipboard, composePlannedWhole, openWorkflow, expect, exportSnapshot, saved, withStudioBrowser } from "./browser-harness.mjs";

await withStudioBrowser(async (browser, base) => {
  const log = [];
  const verdicts = [];
  const compactReviews = [];
  let rejectedRoom = false;
  let failure;
  const call = (name, args) => ({ id: randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } });
  const endpoint = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", base);
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    try {
      assert.equal(req.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages } = JSON.parse(Buffer.concat(chunks));
      const start = JSON.parse(messages.find(message => message.role === "user").content);
      const replies = messages.filter(message => message.role === "tool").map(message => JSON.parse(message.content));
      for (const reply of replies) assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      const latestReply = replies.findLast(result => result.run);
      const latest = latestReply?.run ?? start.workflow.run;
      const { nodeId } = start, { runId, runVersion } = latest;
      assert.ok(start.workflow.run.instances.some(instance => instance.id === nodeId));
      const guards = {
        guards: latestReply?.guards ?? { projectId: start.context.projectId, revision: start.context.revision, contextRevision: start.context.contextRevision },
        expectedRunVersion: runVersion, nodeId, runId, opId: randomUUID()
      };
      const freePlot = start.task.includes("验证自由地块");
      if (freePlot) {
        assert.equal(latest.preset, "standard");
        assert.deepEqual(latest.instances.map(({ id }) => id), (latest.instances.some(({ id }) => id === "plan.plot")
          ? ["plan.plot", "build.whole", "review.finish"] : ["build.whole", "review.finish"]));
        assert.equal(start.workflow.run.nodeContract.nodeId, nodeId);
      }
      const checked = latestReply?.review ?? latest.artifacts?.[nodeId]?.report;
      if (latestReply?.review) {
        assert.deepEqual(Object.keys(latest).sort(), ["availableCommands", "candidateId", "currentInstance", "currentNode", "graphFingerprint", "nodeContract", "runId", "runVersion"]);
        assert.equal(latestReply.protocol, undefined);
        assert.equal(latestReply.guidanceBinding, undefined);
        compactReviews.push(latestReply.review.candidateId);
      }
      let calls;
      if (checked && (latest.currentNode?.status ?? latest.nodes?.[nodeId]?.status) === "awaiting_review") {
        const images = messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(item => item.type === "image_url") : []);
        if (!latestReply?.review && ["review.shell", "review.interior"].includes(nodeId)) {
          assert.ok(latest.artifacts[nodeId].report);
          calls = [call("domain_call", { domain: "workflow", action: "get", args: { compact: true } })];
        } else if (!images.length) {
          const views = (checked.viewIds ?? checked.views.map(view => view.viewId)).slice(0, 2);
          assert.equal(views.length, 2);
          calls = views.map(viewId => call("domain_call", { domain: "workflow", action: "view", args: { runId, candidateId: checked.candidateId, viewId } }));
        } else {
          assert.equal(images.length, 2);
          for (const item of images) {
            const bytes = Buffer.from(item.image_url.url.split(",")[1], "base64");
            assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
            assert.ok(bytes.length > 1000);
          }
          const reject = nodeId === "review.interior" && !rejectedRoom;
          verdicts.push({ nodeId, candidateId: checked.candidateId, reject, images: images.length });
          if (reject) rejectedRoom = true;
          calls = [call("domain_call", { domain: "workflow", action: "step", args: { ...guards, action: reject ? "rerun" : "approve", input: reject ? { feedback: "将工作间的工作台改为书架，保留楼梯与阁楼。", partIds: ["ground-room"] }
              : { verdict: "pass", candidateId: checked.candidateId } } })];
        }
      } else {
        let input = houseExecutionInput(latest, nodeId, demoSize);
        if (freePlot && nodeId === "build.whole") {
          input = { jobs: [{ partId: "wall", code: 'voxel.block(0,0,0,"minecraft:stone")' }] };
        }
        if (nodeId === "build.interior" && rejectedRoom) {
          assert.deepEqual(start.workflow.run.nodeContract.stalePartIds, ["ground-room"]);
          input = { jobs: [{ partId: "ground-room", guideId: "ground-room", replacePart: true,
            code: 'voxel.scope("ground-room",()=>voxel.block(1,0,2,"minecraft:bookshelf"))' }] };
        }
        calls = [call("domain_call", { domain: "workflow", action: "step", args: {
          ...guards, action: "execute", ...(input && { input }),
        } })];
      }
      log.push([nodeId, ...calls.map(item => item.function.name)]);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: calls } }],
      }));
    } catch (error) { failure = error; res.writeHead(500).end(); }
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.route("https://piston-data.mojang.com/**", route => route.abort());
    await page.goto(base);
    await saved(page);
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("内置模型工作流验收");
    await button(page, "创建工程").click();
    await saved(page);
    const connection = page.getByRole("region", { name: "实时协作", exact: true });
    await expect(connection.locator("code.relay-address")).toHaveCount(1);
    await expect(connection.locator("code.relay-address")).toHaveText(base + "/mcp");
    await expect(connection.getByText("进阶接入地址")).toHaveCount(0);
    await captureTestClipboard(page);
    await button(connection, "生成配对码").click();
    const pairing = connection.getByLabel("配对码", { exact: true });
    await expect(pairing).toHaveText(/^[0-9A-F]{5}-[0-9A-F]{5}$/);
    assert.equal(await page.evaluate(() => window.testClipboard.writes), 0);
    await button(connection, "复制接入提示语").click();
    await expect.poll(() => page.evaluate(() => window.testClipboard.writes)).toBe(1);
    const handoff = await page.evaluate(() => window.testClipboard.text);
    for (const part of ["Streamable HTTP MCP", "Studio 显示的配对码", "核对工程和权限", "scene_state",
      "Antigravity", "serverUrl", "移除旧静态 Authorization", "Authenticate"]) {
      assert.ok(handoff.includes(part), `OAuth handoff should include ${part}`);
    }
    const urls = handoff.match(/https?:\/\/[^\s。]+/g) ?? [];
    assert.equal(urls.length, 1);
    assert.ok(urls[0] === base + "/mcp", "OAuth handoff uses the panel URL");
    assert.equal(handoff.includes(await pairing.textContent()), false, "OAuth handoff keeps the pairing code private");
    assert.equal(/oauth-callback|\/oauth\/callback|\blease\b|\bBearer\s+\S/i.test(handoff), false);
    await page.evaluate(() => { window.testClipboard.deny = true; });
    await button(connection, "复制接入提示语").click();
    const manual = connection.getByRole("textbox", { name: "接入提示语" });
    await expect.poll(async () => (await manual.inputValue()) === handoff).toBe(true);
    await manual.focus();
    assert.ok((await manual.evaluate(input => input.value.slice(input.selectionStart, input.selectionEnd))) === handoff);
    await page.evaluate(() => { window.testClipboard.deny = false; });
    await button(connection, "断开连接").click();
    const client = await authorizeWorkspace(page, base, "内置模型工作流验收");
    await openWorkflow(client, authoredShellGraph({ roles: true }), { humanApproval: true });
    await button(page, "模型 API").click();
    await page.getByLabel("API 基础网址").fill("http://127.0.0.1:" + endpoint.address().port + "/v1");
    await page.getByLabel("模型标识").fill("workflow-acceptance");
    await button(page, "保存模型设置").click();
    const region = page.getByRole("region", { name: "实时协作", exact: true });
    await region.locator("textarea").fill("建造两层小屋，检查外观和室内并按目视反馈修改工作间。");
    const board = page.locator("#workflow-board");
    async function advance(bp, approvalLabel = "继续") {
      await page.getByLabel("允许模型查看建筑截图").check();
      await button(page, "用模型推进工作流").click();
      const feedback = page.locator(".agent-result");
      await expect(feedback).toContainText(bp ? "等待你" : "工作流已完成", { timeout: 65_000 });
      if (bp) {
        await expect(page.getByLabel("允许模型查看建筑截图")).toBeChecked();
        await button(region, "前往画板查看并批准").click();
        await board.locator('[data-workflow-node="' + bp + '"]').getByRole("button", { name: approvalLabel, exact: true }).click();
        await expect(board.locator('[data-workflow-node="' + bp + '"]')).toContainText("已完成");
        await button(page, "收起工作流画板").click();
      }
    }
    await advance("plan.shell");
    await advance("plan.rooms");
    await advance();
    assert.equal(failure, undefined);
    assert.deepEqual(verdicts.map(v => [v.nodeId, v.reject, v.images]), [["review.shell", false, 2], ["review.interior", true, 2], ["review.interior", false, 2]]);
    assert.deepEqual([...new Set(compactReviews)], verdicts.map(verdict => verdict.candidateId));
    assert.notEqual(verdicts[1].candidateId, verdicts[2].candidateId);
    await saved(page);
    const history = SceneHistory.fromSnapshot(await exportSnapshot(page));
    const blocks = history.blocks();
    assert.equal(blocks.filter(b => b.state === "minecraft:bookshelf").length, 1);
    assert.equal(blocks.filter(b => b.state === "minecraft:crafting_table").length, 1);
    assert.ok(history.workflowState().shellLock.partIds.includes("shell"));
    const toolCalls = log.reduce((total, [, ...calls]) => total + calls.length, 0);
    console.log(JSON.stringify({ mode: "fixture", requests: log.length, toolCalls, stages: [...new Set(log.map(row => row[0]))], verdicts, committed: blocks.length }));

    // Select the draft in the board, leave without creating a run, then let BYOK start it.
    const startIndex = log.length;
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("模型地块起步");
    await button(page, "创建工程").click();
    await saved(page);
    await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
    const freePlotChoice = button(board, "整栋自由建");
    await freePlotChoice.click();
    await expect(freePlotChoice).toHaveAttribute("aria-pressed", "true");
    await composePlannedWhole(board);
    await board.getByRole("checkbox", { name: /人工审批/ }).check();
    await expect(button(board, "创建工作流")).toBeEnabled();
    await button(board, "收起工作流画板").click();
    await button(page, "模型 API").click();
    await region.locator("textarea").fill("验证自由地块，按结构交付单个 wall 部件。");
    await advance("plan.plot", "确认地块规划");
    assert.deepEqual(log.slice(startIndex).map(row => row[0]), ["plan.plot"]);
    await advance();
    assert.deepEqual([...new Set(log.slice(startIndex).map(row => row[0]))], ["plan.plot", "build.whole", "review.finish"]);
    await saved(page);
    const plot = SceneHistory.fromSnapshot(await exportSnapshot(page));
    const { ownership, shellLock } = plot.workflowState();
    assert.deepEqual(ownership.map(part => part.partId), ["wall"]);
    assert.equal(shellLock, undefined);
    assert.deepEqual(plot.blocks().map(block => block.state), ["minecraft:stone"]);
    assert.equal(failure, undefined);
    console.log("Whole-build provider run paused for plot approval and committed the reviewed wall.");

    await button(page, "MCP").click();
    const live = await authorizeWorkspace(page, base, "模型地块起步");
    const request = page.getByRole("textbox", { name: "给 Agent 的协作请求" });
    await request.fill("复核墙体，替换一个方块。");
    await button(page, "提交协作请求").click();
    await expect(request).toHaveValue("");
    assert.equal((await live.read("scene_context")).live, true);
    const workflowCall = (action, args) => live.read("domain_call", { domain: "workflow", action, args });
    const compactStep = (snapshot, nodeId, action, input) => {
      assert.ok(snapshot.run.availableCommands.some(command => command.nodeId === nodeId && command.action === action));
      return workflowCall("step", { guards: snapshot.guards, runId: snapshot.run.runId, expectedRunVersion: snapshot.run.runVersion,
        opId: randomUUID(), nodeId, action, input, compact: true });
    };
    const opening = await workflowCall("get", { compact: true });
    const restart = await compactStep(opening, "build.whole", "rerun", { partIds: ["wall"] });
    assert.deepEqual(restart.run.nodeContract.stalePartIds, ["wall"]);
    const replacement = await compactStep(restart, "build.whole", "execute", {
      jobs: [{ partId: "wall", replacePart: true, code: 'voxel.block(0,0,0,"minecraft:bricks")' }],
    });
    const inspection = await compactStep(replacement, "review.finish", "execute", {});
    const { candidateId, viewIds } = inspection.review;
    const view = await live.call("domain_call", { domain: "workflow", action: "view",
      args: { runId: inspection.run.runId, candidateId, viewId: viewIds[0] } });
    assert.equal(view.structuredContent.candidateId, candidateId);
    const applied = await compactStep(inspection, "review.finish", "approve", inspection.run.nodeContract.approve.exampleInput);
    assert.equal(applied.receipt.status, "committed");
    assert.equal(applied.guards.revision, inspection.guards.revision + 1);
    assert.equal(applied.guards.contextRevision, inspection.guards.contextRevision + 1);
    assert.deepEqual(applied.guards, (await live.read("scene_state")).guards);
    assert.equal((await compactStep(applied, "build.whole", "rerun", { partIds: ["wall"] })).run.currentInstance, "build.whole");

    // Real board, persisted service and model-authored input. The fixture only supplies the construction code.
    const autoStart = log.length;
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("画板自动推进");
    await button(page, "创建工程").click();
    await saved(page);
    await button(page, "模型 API").click();
    await region.locator("textarea").fill("验证自由地块，按结构交付单个 wall 部件。");
    await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
    const approval = board.getByRole("checkbox", { name: "开启人工审批" });
    await expect(approval).not.toBeChecked();
    await button(board, "推进工作流").click();
    await expect(board).toContainText("已完成 2/2", { timeout: 65_000 });
    await expect(approval).toBeDisabled();
    await expect(approval).not.toBeChecked();
    assert.deepEqual(log.slice(autoStart).map(row => row[0]), ["build.whole"]);
    await saved(page);
    const automatic = SceneHistory.fromSnapshot(await exportSnapshot(page));
    assert.deepEqual(automatic.workflowState().ownership.map(part => part.partId), ["wall"]);
    assert.deepEqual(automatic.blocks().map(block => block.state), ["minecraft:stone"]);
    console.log("One board click used connected model code and committed the automatic review.");

    // Empty author input stops at construction. The supplied form code resumes the same run.
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("画板手写输入");
    await button(page, "创建工程").click();
    await saved(page);
    await button(page.getByRole("navigation", { name: "工作室导航" }), "工作流画板").click();
    await button(board, "推进工作流").click();
    await expect(board).toContainText(/build.whole.*请在当前节点填写所需输入/);
    const build = board.locator('[data-workflow-node="build.whole"]');
    await build.getByLabel("部件 ID", { exact: true }).fill("handwritten");
    await build.getByLabel("施工代码").fill('voxel.block(1,0,1,"minecraft:oak_planks")');
    await button(build, "继续").click();
    await expect(board).toContainText("已完成 2/2", { timeout: 40_000 });
    const handwritten = SceneHistory.fromSnapshot(await exportSnapshot(page));
    assert.deepEqual(handwritten.workflowState().ownership.map(part => part.partId), ["handwritten"]);
    assert.deepEqual(handwritten.blocks().map(block => block.state), ["minecraft:oak_planks"]);
    assert.deepEqual(log.slice(autoStart).map(row => row[0]), ["build.whole"]);
    console.log("The board stopped for missing code and resumed with the submitted form input.");
  } catch (error) { throw failure ?? error; }
  finally { endpoint.closeAllConnections(); await new Promise(resolve => endpoint.close(resolve)); }
}, { hostedOAuth: true });

await import("./semantic-workflow-provider.browser.mjs");
