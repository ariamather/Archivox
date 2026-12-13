import { writeVerifyMarker } from "../verify-marker.mjs";
import { demoSize } from "../../apps/studio/src/scene.ts";
import { authoredShellGraph, houseExecutionInput } from "../studio/workflow-semantic-fixtures.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { authorizeWorkspace, button, openWorkflow, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const goodPlan = { brief: "Build a two-storey brick and oak workshop.", style: "Brick and oak",
  components: ["foundation", "walls", "floors", "roof", "hall", "stairs"], roles: ["@wall", "@floor", "@roof", "@window", "@furniture"] };
const model = "workflow-mock";

function inspectReplay(messages) {
  const [system, user, ...history] = messages;
  assert.equal(system.role, "system");
  assert.match(system.content, /run\.nodeContract/);
  assert.doesNotMatch(system.content, /\b(?:N[1-8]|ref.style)\b/);
  assert.doesNotMatch(system.content, /\b(?:scene_inspect|scene_render|materials\.support)\b/);
  assert.equal(user.role, "user");
  const prompt = JSON.parse(user.content);
  const turns = [];
  const ids = new Set();
  for (let index = 0; index < history.length;) {
    const assistant = history[index++];
    assert.equal(assistant.role, "assistant");
    const calls = assistant.tool_calls;
    const results = calls.map(call => {
      const result = history[index++];
      assert.equal(result.role, "tool");
      assert.equal(result.tool_call_id, call.id);
      assert.equal(ids.has(call.id), false);
      ids.add(call.id);
      return JSON.parse(result.content);
    });
    const imageCalls = calls.filter((_, index) => results[index].imageFollows);
    for (const call of imageCalls) {
      const image = history[index++];
      assert.equal(image.role, "user");
      assert.equal(image.content[0].text, "Candidate PNG for tool call " + call.id);
      const [type, data] = image.content[1].image_url.url.split(",");
      assert.equal(type, "data:image/png;base64");
      const bytes = Buffer.from(data, "base64");
      assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.ok(bytes.length > 1000);
    }
    turns.push({ calls, results, images: imageCalls.length });
  }
  return { prompt, turns };
}

async function mockProvider(base) {
  const seen = [];
  const failures = [];
  const server = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", base);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    res.setHeader("Access-Control-Allow-Private-Network", "true");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    try {
      assert.equal(req.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { messages, model: actual, tools } = JSON.parse(Buffer.concat(chunks));
      assert.equal(actual, model);
      const { prompt, turns } = inspectReplay(messages);
      const { task, nodeId, context, workflow } = prompt;
      assert.equal(workflow.run.currentInstance, nodeId);
      assert.equal(workflow.run.preset, "standard");
      const names = tools.map(tool => tool.function.name);
      assert.deepEqual(names, ["scene_state", "scene_context", "scene_read_blocks", "scene_parts", "domain_describe", "domain_call"]);
      assert.equal(prompt.step.action, "step");
      const tool = (name, args = {}, id = "t-" + randomUUID()) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
      const workflowTool = (action, args = {}, id) => tool("domain_call", { domain: "workflow", action, args }, id);
      const step = (state, action = "execute", input, targetNode = nodeId) => {
        if (action === "execute") input ??= houseExecutionInput(state.run, targetNode, demoSize);
        return workflowTool("step", {
          guards: { projectId: context.projectId, revision: state.revision, contextRevision: state.contextRevision },
          runId: state.run.runId, expectedRunVersion: state.run.runVersion, opId: randomUUID(), nodeId: targetNode, action, ...(input && { input }),
        });
      };
      seen.push({ nodeId, task, turns, initial: workflow });
      let tool_calls;
      if (task === "Reject mixed mutation") {
        if (seen.filter(item => item.task === task).length > 1) assert.equal(context.correction.error.code, "batch");
        tool_calls = [workflowTool("get"), step(workflow)];
      } else if (task === "Reject duplicate IDs") {
        tool_calls = [workflowTool("get", {}, "duplicate"), tool("scene_state", {}, "duplicate")];
      } else if (nodeId === "plan.brief") {
        const { nodeContract } = workflow.run;
        assert.equal(nodeContract.nodeId, "plan.brief");
        if (!turns.length) {
          const { roles, ...incomplete } = nodeContract.exampleInput.plan;
          tool_calls = [step(workflow, "execute", { plan: incomplete })];
        } else {
          assert.equal(turns.length, 1);
          const { error } = turns[0].results[0];
          assert.equal(error.code, "invalid_workflow_input");
          assert.match(error.message, /input\.plan\.roles/);
          assert.deepEqual(error.exampleInput, nodeContract.exampleInput);
          tool_calls = [step(workflow, "execute", { plan: { ...error.exampleInput.plan, ...goodPlan } })];
        }
      } else if (nodeId === "plan.shell") {
        if (!turns.length) tool_calls = [step(workflow, "approve")];
        else {
          assert.equal(turns[0].results[0].error.code, "waiting_for_user");
          tool_calls = [step(workflow)];
        }
      } else if (nodeId === "palette.roles" || nodeId === "build.shell" || nodeId === "plan.rooms" || nodeId === "build.interior") {
        assert.equal(turns.length, 0, "Each new node starts a separate transcript.");
        if (nodeId === "plan.rooms") assert.equal(workflow.run.nodes["review.shell"].status, "succeeded");
        if (nodeId === "build.interior") {
          assert.equal(workflow.run.nodes["plan.rooms"].status, "succeeded");
          assert.ok(workflow.run.artifacts["plan.rooms"].interior.guides.some(guide => guide.kind === "room"));
        }
        if (nodeId === "build.shell" && task === "Inspect with PNGs") {
          assert.deepEqual(workflow.run.nodes["build.shell"].stalePartIds, ["roof"]);
          assert.deepEqual(workflow.run.nodeContract.stalePartIds, ["roof"]);
          assert.equal(workflow.run.feedback["build.shell"], "Review the roof material.");
          const roof = workflow.run.artifacts["plan.shell"].macro.guides.find(guide => guide.guideId === "roof").boxes[0];
          const width = roof.max.x - roof.min.x + 1;
          const depth = roof.max.z - roof.min.z + 1;
          const code = "voxel.scope('roof', {}, () => { for (let x = 0; x < " + width +
            "; x++) for (let z = 0; z < " + depth + "; z++) voxel.block(x, 0, z, 'minecraft:spruce_planks'); });";
          tool_calls = [step(workflow, "execute", { partId: "roof", guideId: "roof", code, seed: 7 })];
        } else tool_calls = [step(workflow)];
      } else if (task === "No screenshot consent") {
        assert.equal(nodeId, "review.shell");
        assert.equal(turns.length, 0);
        tool_calls = [step(workflow)];
      } else if (["review.interior", "review.shell"].includes(nodeId) && !turns.length &&
          workflow.run.availableCommands.some(command => command.nodeId === nodeId && command.action === "execute")) {
        tool_calls = [step(workflow)];
      } else {
        const reads = turns.flatMap(turn => turn.calls).filter(call => JSON.parse(call.function.arguments).action !== "step");
        const reportState = turns.flatMap(turn => turn.results).find(result => result.run?.artifacts[nodeId]?.report) ?? workflow;
        const report = reportState.run.artifacts[nodeId].report;
        assert.equal(report.hardErrors, 0, JSON.stringify(report.issues));
        const readTool = index => index === 0 ? workflowTool("get") : tool(["scene_state", "scene_context"][index - 1]);
        const verdict = { candidateId: report.candidateId, verdict: "pass" };
        const attemptedBlindApproval = turns.some(turn => turn.calls.some(call => JSON.parse(call.function.arguments).args?.action === "approve"));
        if (!attemptedBlindApproval) {
          tool_calls = [step(reportState, "approve", verdict)];
        } else if (reads.length < 8) {
          tool_calls = Array.from({ length: Math.min(8 - reads.length, 3) }, (_, index) => readTool(index));
        } else if (reads.length === 8) {
          tool_calls = report.views.slice(0, 2).map(({ viewId }) => workflowTool("view", {
            runId: reportState.run.runId, candidateId: report.candidateId, viewId,
          }));
          assert.equal(tool_calls.length, 2);
        } else {
          assert.equal(reads.length, 10);
          assert.equal(turns.at(-1).images, 2);
          const errors = turns.flatMap(turn => turn.results).flatMap(result => result.error ? [result.error.code] : []);
          assert.deepEqual(errors, ["waiting_for_user"], "A candidate cannot be approved before reviewing its image.");
          if (nodeId === "review.shell" && workflow.run.nodes["build.shell"].attempt === 1) {
            tool_calls = [step(reportState, "rerun", { partIds: ["roof"], feedback: "Review the roof material." }, "build.shell")];
          } else {
            tool_calls = [step(reportState, "approve", verdict)];
          }
        }
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message: { tool_calls } }] }));
    } catch (error) {
      failures.push(error);
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", seen, failures, close: () => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }) };
}

await withStudioBrowser(async (browser, base) => {
  const mock = await mockProvider(base);
  const context = await browser.newContext({ viewport: { width: 1440, height: 930 } });
  try {
    await context.addInitScript(({ baseUrl, model }) => {
      localStorage.setItem("voxel:model-endpoint", JSON.stringify({ kind: "byok", baseUrl, model }));
    }, { baseUrl: mock.baseUrl, model });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    await page.route("https://piston-data.mojang.com/**", route => route.abort());
    await page.goto(base);
    await saved(page);
    await button(page, "新建建筑").click();
    await page.getByRole("dialog").getByRole("textbox", { name: "名称" }).fill("模型工作流验收");
    await button(page, "创建工程").click();
    await saved(page);
    const client = await authorizeWorkspace(page, base, "模型工作流验收");
    await openWorkflow(client, authoredShellGraph({ roles: true }), { humanApproval: true });
    await button(page, "模型 API").click();
    const region = page.getByRole("region", { name: "实时协作", exact: true });
    const wait = "工作流等待你在画板中查看并批准当前节点。";
    async function advance(task, feedback = wait, images = false) {
      const api = button(region, "模型 API");
      if (await api.getAttribute("aria-pressed") === "false") await api.click();
      if (images) await region.getByLabel("允许模型查看建筑截图").check();
      await region.getByRole("textbox", { name: "建筑任务", exact: true }).fill(task);
      await button(region, "用模型推进工作流").click();
      try {
        await expect(page.locator(".agent-result")).toHaveText(feedback, { timeout: 40_000 });
        assert.deepEqual(mock.failures, []);
      } catch (error) { throw mock.failures[0] ?? error; }
    }
    async function approve(node) {
      const card = page.locator('[data-workflow-node="' + node + '"]');
      const navigation = page.getByRole("navigation", { name: "工作室导航" });
      if (!await card.isVisible()) await button(navigation, "工作流画板").click();
      await card.getByRole("button", { name: /继续|批准/ }).click();
      await expect(card.getByText("已完成", { exact: true })).toBeVisible();
      await button(navigation, "建筑").click();
    }
    await advance("Reject mixed mutation", "模型返回的工作流工具调用无效。");
    await advance("Reject duplicate IDs", "模型返回的工作流工具调用无效。");
    await advance("Plan and wait at BP1");
    assert.deepEqual([...new Set(mock.seen.filter(item => item.task === "Plan and wait at BP1").map(item => item.nodeId))], ["plan.brief", "palette.roles", "plan.shell"]);
    assert.equal(mock.seen.find(item => item.task === "Plan and wait at BP1").initial.run.runVersion, 1);
    await approve("plan.shell");
    await advance("No screenshot consent");
    assert.deepEqual(mock.seen.filter(item => item.task === "No screenshot consent").map(item => item.nodeId), ["build.shell", "review.shell"]);
    await advance("Inspect with PNGs", wait, true);
    assert.deepEqual([...new Set(mock.seen.filter(item => item.task === "Inspect with PNGs").map(item => item.nodeId))], ["review.shell", "build.shell", "plan.rooms"]);
    await approve("plan.rooms");
    await advance("Finish rooms with PNGs", "工作流已完成。", true);
    assert.deepEqual([...new Set(mock.seen.filter(item => item.task === "Finish rooms with PNGs").map(item => item.nodeId))], ["build.interior", "review.interior"]);
    assert.deepEqual(pageErrors, []);
    console.log("Browser workflow with a scripted HTTP provider: plan.brief–review.interior, human guide approvals, consent, scoped roof repair, 10 reads and two PNGs per review, and unsafe tool batches rejected.");
  } finally {
    await context.close();
    await mock.close();
  }
});

await writeVerifyMarker(import.meta.url);
