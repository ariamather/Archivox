import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { localWorkspace, button, expect, exportSnapshot, saved } from "../agent/browser-harness.mjs";
import { calibrationPhoto, cropCalibrationPhoto, pickCalibration } from "./workflow-replication-calibration.mjs";

const actor = { kind: "system", actorId: "workflow-auto" };
const fixture = name => fileURLToPath(new URL(`../../packages/core/test/fixtures/workflow-replication/${name}`, import.meta.url));
const point = (x, y, z) => ({ x, y, z });
const box = (x, y, z, X, Y, Z) => ({ min: point(x, y, z), max: point(X, Y, Z) });
const guides = [
  { guideId: "annex", kind: "mass", name: "Interior exhibit", boxes: [box(6, 0, 4, 8, 3, 5)] },
  { guideId: "tower", kind: "mass", name: "Tower", boxes: [box(2, 0, 2, 5, 12, 5)] },
  { guideId: "stairs", kind: "stair", name: "Stair", layoutFeature: "stair_edge", boxes: [box(7, 0, 3, 9, 4, 3)] },
  { guideId: "cover", kind: "shell", name: "Stair cover", boxes: [box(9, 0, 3, 10, 4, 3)] },
];
const authorStages = ["plan.brief", "palette.roles", "plan.macro", "build.shell"];

function authoredInput(run, nodeId, obstructionHeight) {
  if (nodeId === "plan.brief") return { plan: { brief: "Build the brick tower and rear exhibit, with an accessible stair.",
    style: "Brick civic architecture", components: ["tower", "annex", "stairs"], roles: ["@wall"] } };
  if (nodeId === "palette.roles") return { bindings: { "@wall": "minecraft:bricks" } };
  if (nodeId === "plan.macro") return { macro: { front: "+z", storeys: [], guides } };
  assert.equal(nodeId, "build.shell");
  const stale = run.nodes[nodeId].stalePartIds;
  const jobs = [
    { partId: "tower-brick", guideId: "tower", code: 'voxel.box(2,0,2,5,12,5,"@wall")' },
    { partId: "stone-stair", guideId: "stairs", code: 'voxel.block(8,0,3,"stone"); voxel.block(8,1,3,"minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]"); voxel.box(9,0,3,9,1,3,"stone");' +
      (obstructionHeight ? "" : 'voxel.block(7,0,3,"stone");') },
    { partId: "stair-cover", guideId: "cover", code: 'voxel.box(10,0,3,10,3,3,"@wall");' +
      (obstructionHeight ? `voxel.block(9,${obstructionHeight},3,"@wall");` : "") },
  ];
  return { jobs: stale ? jobs.filter(job => stale.includes(job.partId)) : jobs };
}

async function withAuthor(base, mode, scenario) {
  const requests = [];
  let failure;
  const endpoint = createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", base);
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Private-Network", "true");
    if (request.method === "OPTIONS") return response.writeHead(204).end();
    try {
      assert.equal(request.url, "/v1/chat/completions");
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const { messages, tools } = JSON.parse(Buffer.concat(chunks));
      assert.equal(messages.filter(message => Array.isArray(message.content)).length, 0, "image consent is disabled");
      assert.ok(tools.some(tool => tool.function.name === "domain_call"));
      assert.ok(tools.every(tool => tool.function.name !== "scene_render"));
      const { nodeId, context, workflow } = JSON.parse(messages.find(message => message.role === "user").content);
      const { run, revision, contextRevision } = workflow;
      assert.equal(run.humanApproval, false);
      assert.equal(run.currentInstance, nodeId);
      assert.equal(run.nodeContract.nodeId, nodeId);
      assert.equal(context.projectId, run.projectId);
      assert.equal(context.revision, revision);
      assert.equal(context.contextRevision, contextRevision);
      assert.deepEqual(context.authorCommands, [{ nodeId, action: "execute" }]);
      const stale = run.nodes[nodeId].stalePartIds;
      const priorBuilds = requests.filter(request => request.nodeId === "build.shell").length;
      const obstructionHeight = mode === "exhaust" ? [3, 2, 3][priorBuilds] : mode === "repair" && !stale ? 3 : undefined;
      if (mode === "exhaust" && nodeId === "build.shell") assert.ok(obstructionHeight, "the saved repair budget must bound author calls");
      const input = authoredInput(run, nodeId, obstructionHeight);
      requests.push({ nodeId, revision, runVersion: run.runVersion, ...(stale && { stale }), input });
      const args = { guards: { projectId: context.projectId, revision, contextRevision },
        runId: run.runId, expectedRunVersion: run.runVersion, opId: randomUUID(), nodeId, action: "execute", input };
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{
        finish_reason: "tool_calls", message: { role: "assistant", content: null,
          tool_calls: [{ id: randomUUID(), type: "function", function: { name: "domain_call", arguments: JSON.stringify({ domain: "workflow", action: "step", args: args }) } }] },
      }] }));
    } catch (error) { failure = error; response.writeHead(500).end(); }
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  try {
    await scenario("http://127.0.0.1:" + endpoint.address().port + "/v1", requests);
    assert.equal(failure, undefined);
  } catch (error) { throw failure ?? error; }
  finally { endpoint.closeAllConnections(); await new Promise(resolve => endpoint.close(resolve)); }
}

async function upload(page, board, facing, label, file, crop = false) {
  await board.getByLabel("照片朝向").selectOption(facing);
  await board.getByLabel("参考照片", { exact: true }).setInputFiles(file);
  if (crop) await cropCalibrationPhoto(page, board);
  await button(board, "上传照片").click();
  await expect(board.getByRole("img", { name: label + "参考照片" })).toBeVisible();
}

async function openAutomatic(board, stage) {
  await button(board, "照片复刻").click();
  const approval = board.getByRole("checkbox", { name: "开启人工审批" });
  await expect(approval).not.toBeChecked();
  await button(board, "创建工作流").click();
  await expect(approval).toBeDisabled();
  await expect(approval).not.toBeChecked();
  await expect(stage("ref.photo")).toHaveAttribute("data-workflow-status", "ready");
}

async function configureAuthor(page, url) {
  await button(page, "模型 API").click();
  await page.getByLabel("API 基础网址").fill(url);
  await page.getByLabel("模型标识").fill("replica-author-fixture");
  await button(page, "保存模型设置").click();
  const panel = page.getByRole("region", { name: "实时协作", exact: true });
  await panel.locator("textarea").fill("复刻参考照片的砖塔、台阶和展厅，确保台阶净空。");
  await expect(page.getByLabel("允许模型查看建筑截图")).not.toBeChecked();
}

async function readStorage(page, projectId) {
  return page.evaluate(async projectId => {
    const read = request => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const db = await read(indexedDB.open("archivox-2-projects"));
    try {
      const tx = db.transaction(["projects", "workflowRuns", "workflowReceipts", "workflowViews"]);
      const rows = await read(tx.objectStore("workflowRuns").getAll());
      const row = rows.find(row => projectId ? row.id === projectId : row.run.preset === "replication");
      const [head, receipts, views] = await Promise.all([read(tx.objectStore("projects").get(row.id)),
        read(tx.objectStore("workflowReceipts").getAll()),
        read(tx.objectStore("workflowViews").getAll())]);
      const owned = record => JSON.parse(record.id)[0] === row.id;
      return { row, size: head.summary.size, receipts: receipts.filter(owned), views: views.filter(owned) };
    } finally { db.close(); }
  }, projectId);
}

function assertGates({ row, size, receipts }, caller) {
  const { run, execution, strictShell } = row;
  const { replication, artifacts } = run;
  const { acceptance, camera, additionalCameras, evidence, layoutApproval, referenceApproval } = replication;
  assert.equal(run.humanApproval, false);
  assert.equal(run.currentInstance, null);
  assert.ok(Object.values(run.nodes).every(node => node.status === "succeeded"));
  assert.deepEqual(referenceApproval.actor, actor);
  assert.equal(referenceApproval.caller, caller);
  assert.ok(artifacts["ref.photo"].approved);
  assert.deepEqual(layoutApproval.approvedBy, actor);
  assert.equal(camera.refId, artifacts["ref.photo"].reference.references[0].refId);
  assert.deepEqual(additionalCameras.map(view => view.refId), [artifacts["ref.photo"].reference.references[1].refId]);
  assert.equal(additionalCameras[0].anchors.length, 0);
  assert.equal(acceptance.basis, "structural");
  assert.deepEqual(acceptance.actor, actor);
  assert.deepEqual(acceptance.hashes, evidence.receipt.hashes);
  assert.equal(acceptance.candidateId, strictShell.candidateId);
  assert.equal(acceptance.candidateId, execution.accepted["review.g2"].candidateId);
  assert.deepEqual(evidence.receipt.items.map(item => [item.observed.kind, item.verdict, item.candBoxSource]),
    [["unknown", "unknown", "full-panel"], ["unknown", "unknown", "full-panel"]]);
  assert.deepEqual(execution.history.map(({ nodeId, position, approval }) => [nodeId, position, approval.caller, approval.actor]),
    [["plan.macro", 1, caller, actor], ["review.g2", 2, caller, actor]]);
  assert.equal(size.height, 13);
  const finalReceipt = receipts.find(receipt => receipt.result?.run?.runVersion === run.runVersion);
  assert.deepEqual(finalReceipt.run.replication.acceptance, acceptance);
  assert.deepEqual(finalReceipt.result.run.replicationAcceptance, acceptance);
}

export async function boardReplicaAdvance({ page, board, stage, base }) {
  await openAutomatic(board, stage);
  const silhouette = await calibrationPhoto(page);
  await upload(page, board, "front", "正面", silhouette.file, true);
  await upload(page, board, "right", "右侧", fixture("ref-front.png"));
  await upload(page, board, "back", "背面", fixture("ref-114.png"));
  await board.getByLabel("使用背面照片").uncheck();
  await pickCalibration(page, board, silhouette.points, { manual: false });
  await button(board, "采用机位草案").click();
  await expect(stage("ref.photo")).toHaveAttribute("data-workflow-status", "ready");
  await withAuthor(base, "clean", async (url, requests) => {
    await button(page, "Agent").click();
    await configureAuthor(page, url);
    await button(board, "推进工作流").click();
    await expect(board).toContainText("已完成 6/6", { timeout: 60_000 });
    assert.deepEqual(requests.map(({ nodeId }) => nodeId), authorStages);
    assert.equal(requests.at(-1).revision, requests.at(-2).revision + 1, "G1 refreshed the model binding after expansion");
  });
  const record = await readStorage(page);
  assertGates(record, "user");
  const { replication, artifacts } = record.row.run;
  const pack = artifacts["ref.photo"].reference;
  assert.deepEqual(pack.references.map(ref => ref.facing), ["+z", "-x"]);
  assert.deepEqual(replication.camera, pack.calibrations[0].camera);
  assert.ok(replication.camera.anchors.length >= 6);
  const scene = await exportSnapshot(page);
  assert.deepEqual(scene.entryMeta.map(entry => entry.meta.author), ["agent", "agent"]);
  assert.equal(scene.edits.length, 2);
  const accepted = SceneHistory.fromSnapshot(scene);
  assert.equal(accepted.blockAt(point(2, 12, 2)).state, "minecraft:bricks");
  assert.equal(accepted.workflowState().scopeLock.baseMarker, record.row.strictShell.marker);
  await page.reload();
  await saved(page);
  await button(page, "工作流画板").click();
  await stage("review.g2").getByRole("heading").click();
  await expect(board).toContainText("规则体检通过");
  await button(board, "回退已提交外壳").click();
  await button(board, "确认回退已提交外壳").click();
  await expect(stage("review.g2")).not.toHaveAttribute("data-workflow-status", "succeeded");
  const rolled = await readStorage(page, record.row.id);
  assert.equal(rolled.row.run.replication.acceptance, undefined);
  assert.equal(rolled.row.strictShell, undefined);
  const snapshot = await exportSnapshot(page);
  assert.equal(snapshot.edits.length, 3);
  const restored = SceneHistory.fromSnapshot(snapshot);
  assert.deepEqual(restored.blocks(), []);
  assert.deepEqual(restored.workflowState().ownership, []);
  assert.deepEqual(restored.workflowState().guides, accepted.workflowState().guides);
  assert.equal(restored.workflowState().scopeLock, undefined);
  assert.deepEqual(rolled.size, record.size);
  console.log("One board invocation used two selected photos, the calibrated pose and a default pose, then wrote system G0–G2.");
}

function stepRequest({ run, guards }) {
  return { guards, expectedRunVersion: run.runVersion, runId: run.runId, opId: randomUUID() };
}

async function directMcpG0(client) {
  const initial = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  const nodeId = "ref.photo";
  const draftArgs = { ...stepRequest(initial), compact: false, nodeId, action: "configure", input: { operation: "reference" } };
  const draft = await client.read("domain_call", { domain: "workflow", action: "step", args: draftArgs });
  assert.equal(draft.run.nodes[nodeId].status, "awaiting_review");
  assert.equal(draft.run.runVersion, initial.run.runVersion + 1);
  assert.deepEqual(await client.read("domain_call", { domain: "workflow", action: "step", args: draftArgs }), draft);
  const pending = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  assert.deepEqual(pending.run.nodeContract.approve.exampleInput, { operation: "G0" });
  assert.ok(pending.run.availableCommands.some(command => command.operation === "G0"));
  const approve = { nodeId, action: "approve", input: { operation: "G0" } };
  const denied = await client.read("domain_call", { domain: "workflow", action: "step", args: { ...stepRequest(initial), ...approve } }, true);
  assert.match(denied.error.message, /stale|conflict|changed/i);
  const request = { ...stepRequest(pending), ...approve, compact: false };
  const locked = await client.read("domain_call", { domain: "workflow", action: "step", args: request });
  assert.equal(locked.run.runVersion, pending.run.runVersion + 1);
  assert.equal(locked.run.currentInstance, "plan.brief");
  assert.equal(locked.run.nodes["plan.brief"].status, "ready");
  assert.equal(locked.run.artifacts["plan.brief"], undefined);
  assert.deepEqual(await client.read("domain_call", { domain: "workflow", action: "step", args: request }), locked);
  return locked.run.projectId;
}

async function openMcp(page, base, title) {
  const agent = page.getByRole("complementary", { name: "建筑 Agent" });
  if (!await agent.isVisible()) await button(page, "Agent").click();
  if (!await agent.getByText("本机 MCP 已就绪", { exact: true }).isVisible()) await button(agent, "MCP").click();
  return localWorkspace(page, base, title);
}

async function coldSavedView({ page, base, title }, record) {
  const { run } = record.row;
  let client = await openMcp(page, base, title);
  const live = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  assert.deepEqual(live.run.replicationAcceptance, run.replication.acceptance);
  const { candidateId, views } = live.run.artifacts["review.g2"].report;
  const viewArgs = { runId: run.runId, candidateId, viewId: views[0].viewId };
  const rendered = await client.call("domain_call", { domain: "workflow", action: "view", args: viewArgs });
  assert.equal(rendered.content[0].type, "image");
  assert.equal(Buffer.from(rendered.content[0].data, "base64").subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const cached = await readStorage(page, run.projectId);
  assert.ok(cached.views.some(({ image }) => image.data === rendered.content[0].data));

  await page.reload();
  await saved(page);
  client = await openMcp(page, base, title);
  const cold = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
  const view = await client.call("domain_call", { domain: "workflow", action: "view", args: viewArgs });
  assert.deepEqual(view.content[0], rendered.content[0]);
  assert.deepEqual(cold.run.replicationAcceptance, run.replication.acceptance);
  assert.equal(cold.run.humanApproval, false);

  const denied = await client.read("domain_call", { domain: "workflow", action: "step", args: { ...stepRequest(cold), nodeId: "review.g2", action: "rollback" } }, true);
  assert.match(denied.error.message, /Studio user/);
  assert.deepEqual(await client.read("domain_call", { domain: "workflow", action: "get", args: {  } }), cold);
}

export async function providerReplicaAdvance({ page, board, stage, base, title }, mode) {
  await openAutomatic(board, stage);
  await upload(page, board, "front", "正面", fixture("ref-front.png"));
  await upload(page, board, "right", "右侧", fixture("ref-114.png"));
  let client, id;
  if (mode === "exhaust") {
    client = await openMcp(page, base, title);
    id = await directMcpG0(client);
  } else {
    await button(page, "Agent").click();
  }
  await withAuthor(base, mode, async (url, requests) => {
    await configureAuthor(page, url);
    await button(page, "用模型推进工作流").click();
    const notice = page.locator(".agent-result");
    await expect(notice).toContainText(mode === "repair" ? "工作流已完成" : /repair|retry|finding/i, { timeout: 60_000 });
    const record = await readStorage(page, id);
    const { run } = record.row;
    const repairs = requests.slice(authorStages.length);
    assert.deepEqual(requests.slice(0, authorStages.length).map(({ nodeId }) => nodeId), authorStages);
    assert.deepEqual(repairs.map(({ nodeId }) => nodeId), mode === "repair" ? ["build.shell"] : ["build.shell", "build.shell"]);
    assert.deepEqual(requests.at(-1).stale, ["stair-cover", "stone-stair"]);
    assert.deepEqual(requests.at(-1).input.jobs.map(job => job.partId), ["stone-stair", "stair-cover"]);
    assert.ok(requests.at(-1).runVersion > requests.at(-2).runVersion);
    assert.equal(requests.at(-1).revision, requests.at(-2).revision);
    if (mode === "repair") {
      assertGates(record, "provider");
      const candidates = record.receipts.map(receipt => receipt.run.artifacts["review.g2"]?.report).filter(Boolean);
      const failed = candidates.find(report => report.issues.some(issue => issue.rule === "stair_headroom" && issue.severity === "error"));
      assert.ok(failed);
      assert.notEqual(failed.candidateId, run.replication.acceptance.candidateId);
      await coldSavedView({ page, base, title }, record);
    } else {
      assert.deepEqual(run.replication.referenceApproval.actor, actor);
      assert.equal(run.replication.referenceApproval.caller, "mcp");
      assert.equal(run.currentInstance, "review.g2");
      assert.equal(run.replication.acceptance, undefined);
      assert.equal(run.replication.inspectionRetries.stair_headroom.automaticRounds, 2);
      assert.equal(record.row.execution.history.length, 1);
      const stopped = await client.read("domain_call", { domain: "workflow", action: "get", args: {  } });
      assert.equal(stopped.status, "waiting_for_user");
      assert.equal(stopped.stopReason.code, "retry_exhausted");
      assert.ok(!stopped.run.availableCommands.some(command => command.operation === "G2" || command.operation === "repair"));
      await stage("review.g2").getByRole("heading").click();
      await expect(button(board, "进入独立审图")).toBeVisible();
      await expect(button(board, "批准并提交外壳")).toHaveCount(0);
      await button(page, "用模型推进工作流").click();
      await expect(notice).toContainText(/repair|retry|finding/i);
      assert.equal(requests.length, 6);
      const resumed = await readStorage(page, id);
      assert.equal(resumed.row.run.runVersion, run.runVersion);
      assert.equal(resumed.receipts.length, record.receipts.length);
    }
  });
  console.log(`Provider strict replica ${mode} used the real author, review and workflow service with image consent disabled.`);
}
