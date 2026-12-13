import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { createTemplateGraph } from "../../packages/core/src/workflowTemplates.ts";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { prepareReplicationReferenceInput } from "../../apps/studio/src/workflowReplicationInputs.ts";
import { authorizeDirectWorkspace, button, expect, saved, withStudioBrowser } from "./browser-harness.mjs";

const projectSize = { width: 12, height: 8, length: 12 };
const sizeOf = reply => Buffer.byteLength(JSON.stringify(reply), "utf8");
const jobs = (partId, code) => ({ jobs: [{ partId, code }] });
const foundation = 'voxel.box(3,0,4,7,0,8,"stone");voxel.box(3,1,4,3,3,8,"stone")';
const builtInTemplates = ["whole_build", "shell_then_interior", "imported_fitout", "photo_replica"];
const selfCheck = {
  whole_build: /at most 3 images.*isometric overview.*horizontal section.*eye-height/,
  shell_then_interior: /overview.*areas that will be locked/,
  imported_fitout: /2 images.*horizontal section.*eye-level.*one image for another level/,
  photo_replica: /at most 2 images.*reference camera and frame.*low oblique rear.*approximations.*occlusion.*rear support/,
};

async function openProject(browser, base, title, blocks = []) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  const page = await context.newPage();
  await page.goto(base);
  await saved(page);
  const bytes = encodeProjectFile({ sourceProjectId: randomUUID(), sourceRevision: 0, title, size: projectSize,
    snapshot: new SceneHistory(blocks).exportSnapshot(), assets: [] });
  await page.locator('input[type=file][accept*=".voxelproj"]').setInputFiles({
    name: "workflow-one-shot.voxelproj", mimeType: "application/octet-stream", buffer: Buffer.from(bytes),
  });
  await button(page, "作为独立副本打开").click();
  await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
  await saved(page);
  return { page, close: () => context.close(), client: await authorizeDirectWorkspace(page, base) };
}

async function attachStyle(page, call, state, cues = 1) {
  const crop = { x: 0.125, y: 0.125, width: 0.625, height: 0.625 };
  const base64 = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    canvas.getContext("2d").fillRect(3, 5, 20, 17);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  const { runId, runVersion } = state.run;
  const { asset, revision, contextRevision, runVersion: expectedRunVersion } = await call("attach_reference", {
    opId: randomUUID(), guards: state.guards, runId, expectedRunVersion: runVersion, image: { base64, facing: "back", crop },
  });
  const checklist = Array.from({ length: cues }, (_, index) => ({
    checkId: "appearance-" + index, label: cues === 1 ? "Dark rear masonry" : "饰面".repeat(100) + index,
    priority: "P1", layer: "build", refId: asset.refId, refBox: crop,
    expected: { kind: "enum", value: "brick" }, guideIds: [],
  }));
  return { guards: { projectId: state.guards.projectId, revision, contextRevision }, expectedRunVersion,
    input: prepareReplicationReferenceInput([asset], { strict: false, checklist }), asset };
}

function checkReply(reply, request, maximum) {
  assert.ok(sizeOf(reply) <= 12_288, "structuredContent with receipt is " + sizeOf(reply) + " bytes");
  maximum.bytes = Math.max(maximum.bytes, sizeOf(reply));
  assert.equal(reply.receipt.opId, request.opId);
  assert.equal(reply.receipt.projectId, request.guards.projectId);
  assert.equal(reply.receipt.status, "committed");
  assert.equal(reply.receipt.after, reply.revision);
  assert.deepEqual(reply.guards, { projectId: request.guards.projectId, revision: reply.revision, contextRevision: reply.contextRevision });
  assert.equal(reply.run.instances, undefined);
  assert.equal(reply.run.nodes, undefined);
  assert.match(reply.run.graphFingerprint, /^[a-f0-9]{64}$/u);
  assert.equal(reply.run.nodeContract?.nodeId ?? null, reply.run.currentInstance);
}

async function oneShot(browser, base, template, maximum) {
  const shell = [];
  if (template === "imported_fitout") {
    for (let x = 3; x <= 7; x++) for (let z = 4; z <= 8; z++) shell.push({ x, y: 0, z, state: "minecraft:stone" });
    for (let y = 1; y <= 3; y++) shell.push({ x: 3, y, z: 4, state: "minecraft:stone" });
  }
  const { page, client, close } = await openProject(browser, base, template, shell);
  try {
    const counts = { scene: 0, create: 0, step: 0, get: 0, attach_reference: 0 };
    const call = (action, args) => {
      counts[action]++;
      return client.read("domain_call", { domain: "workflow", action, args });
    };
    const { guards } = await client.read("scene_state");
    counts.scene++;
    const start = { opId: randomUUID(), guards, graph: { template } };
    let state = await call("create", start);
    checkReply(state, start, maximum);
    async function step(nodeId, action, input, from = {}) {
      assert.ok(state.run.availableCommands.some(command => command.nodeId === nodeId && command.action === action &&
        command.operation === input.operation), JSON.stringify(state));
      const request = { guards: state.guards, runId: state.run.runId, expectedRunVersion: state.run.runVersion,
        opId: randomUUID(), nodeId, action, input, ...from };
      const result = await call("step", request);
      checkReply(result, request, maximum);
      assert.equal(result.run.runId, state.run.runId);
      assert.ok(result.run.runVersion > request.expectedRunVersion);
      assert.equal(result.delta.fromRunVersion, request.expectedRunVersion);
      assert.equal(result.delta.toRunVersion, result.run.runVersion);
      state = result;
      return result;
    }
    async function buildAndReview(build, review, input) {
      const from = state.revision;
      const built = await step(build, "execute", input);
      assert.ok(built.run.candidateId);
      assert.equal(built.revision, from);
      const checked = await step(review, "execute", {});
      assert.equal(checked.run.candidateId, built.run.candidateId);
      assert.equal(checked.review.candidateId, built.run.candidateId);
      assert.equal(checked.review.coverage.complete, true);
      const { hint } = checked.run.nodeContract;
      assert.match(hint, /run\.candidateId.*scene_inspect\(\{candidateId,routes\}\).*scene_render\(\{source:"scene",candidateId,view\}\)/);
      assert.match(hint, review === "review.interior" ? selfCheck.imported_fitout : selfCheck[template]);
      assert.match(hint, /at most once.*latest run\.candidateId and allowedVerdicts/);
      if (review === "review.interior") assert.match(hint, /review\.shellConflictDiff.*nodeContract\.shellReview.*stopReason/);
      return checked;
    }
    async function approve(review) {
      assert.equal(state.review.verdict.eligible, true, JSON.stringify(state.review));
      const from = state.revision;
      await step(review, "approve", { candidateId: state.run.candidateId });
      assert.equal(state.run.candidateId, undefined);
      assert.equal(state.revision, from + 1);
    }
    if (template === "whole_build") {
      await buildAndReview("build.whole", "review.finish", jobs("house", foundation + ';voxel.block(9,5,9,"stone")'));
      assert.equal(state.review.verdict.eligible, false);
      assert.ok(state.review.issues.some(issue => issue.severity === "error"));
      await step("review.finish", "rerun", { partIds: ["house"] });
      assert.deepEqual(state.run.nodeContract.stalePartIds, ["house"]);
      assert.equal(state.run.candidateId, undefined);
      await buildAndReview("build.whole", "review.finish", jobs("house", foundation));
      await approve("review.finish");
      assert.deepEqual(counts, { scene: 1, create: 1, step: 6, get: 0, attach_reference: 0 });
    } else {
      if (template === "photo_replica") {
        const { input, asset, ...binding } = await attachStyle(page, call, state);
        await step("ref.photo", "configure", input, binding);
        assert.deepEqual(state.run.nodeContract.styleReference.cues, ["Dark rear masonry"]);
        assert.equal(state.run.nodeContract.styleReference.references[0].refId, asset.refId);
      }
      if (template !== "imported_fitout") {
        await buildAndReview("build.shell", "review.shell", jobs("shell", foundation));
        await approve("review.shell");
      } else {
        await step("base.shell", "execute", {});
      }
      if (template !== "photo_replica") {
        const { defaultGuideId, guides } = state.run.nodeContract.buildScope;
        assert.equal(defaultGuideId, "room");
        assert.deepEqual(guides[0].origin, { x: 3, y: 0, z: 4 });
        await buildAndReview("build.interior", "review.interior", jobs("desk", 'voxel.block(1,1,1,"bricks")'));
        await approve("review.interior");
      }
      assert.equal(counts.scene, 1);
      assert.equal(counts.create, 1);
      assert.equal(counts.get, 0);
      assert.equal(counts.step, template === "shell_then_interior" ? 6 : 4);
    }
    assert.equal(state.status, "succeeded");
    assert.equal(state.run.currentInstance, null);
    assert.equal(state.run.nodeContract, null);
    assert.equal(state.run.candidateId, undefined);
    console.log(template, JSON.stringify(counts));
  } finally { await close(); }
}

async function boundedReceipt(browser, base, maximum) {
  const { page, client, close } = await openProject(browser, base, "多字节回执");
  try {
    const call = (action, args, expectedError) => client.read("domain_call", { domain: "workflow", action, args }, expectedError);
    const { guards } = await client.read("scene_state");
    const graph = createTemplateGraph("photo_replica");
    for (let i = graph.instances.length; i < 256; i++) {
      const id = "z.brief." + String(i).padStart(3, "0") + "." + "a".repeat(48);
      graph.instances.push({ id, typeId: "brief", config: {} });
      graph.edges.push({ from: "ref.photo", to: id, type: "STYLE_REFERENCE" });
    }
    assert.equal(graph.instances.length, 256);
    const opening = { opId: "open-" + "a".repeat(123), guards, graph };
    const created = await call("create", opening);
    checkReply(created, opening, maximum);
    const { input, asset: _asset, ...binding } = await attachStyle(page, call, created, 48);
    const configure = { ...binding, opId: "write-" + "b".repeat(122), runId: created.run.runId,
      nodeId: "ref.photo", action: "configure", input };
    const reply = await call("step", configure);
    checkReply(reply, configure, maximum);
    assert.equal(reply.run.currentInstance, "build.shell");
    assert.equal(reply.truncated, true);
    assert.equal(reply.counts.styleCues, 48);
    assert.equal(reply.details.tool, "workflow.get");
    assert.ok(reply.run.nodeContract.required.some(rule => rule.startsWith("jobs")));
    assert.ok(reply.run.availableCommands.some(command => command.nodeId === "build.shell" && command.action === "execute"));
    assert.equal(reply.run.nodeContract.buildScope.defaultGuideId, "plot");

    const request = { guards: reply.guards, runId: reply.run.runId, expectedRunVersion: reply.run.runVersion,
      nodeId: "build.shell", action: "execute", opId: "preflight", input: {} };
    const declined = await call("step", request, true);
    assert.equal(declined.error.code, "invalid_workflow_input");
    assert.equal(declined.run.runVersion, reply.run.runVersion);
    assert.deepEqual(declined.guards, reply.guards);
    assert.ok(declined.run.nodeContract.required.length);
    assert.ok(sizeOf(declined) <= 12_288);
    assert.deepEqual(declined.error.recovery, {
      retryable: true, next: "correct_input", expectedRunVersion: reply.run.runVersion, opId: "new",
    });
    const invalidRequest = { ...request, opId: "invalid-operation", input: { operation: "unknown" } };
    const invalid = await call("step", invalidRequest, true);
    assert.equal(invalid.error.details.reason, "invalid_operation");
    assert.equal(invalid.error.details.path, "input.operation");
    assert.deepEqual(invalid.guards, reply.guards);
    assert.deepEqual(invalid.run.availableCommands, reply.run.availableCommands);
    assert.equal(invalid.receipt, undefined);
    assert.deepEqual(await call("step", invalidRequest, true), invalid);
    const reused = await call("step", { ...invalidRequest, input: {} }, true);
    assert.equal(reused.error.code, "op_id_conflict");
    const failedRequest = { ...request, opId: "failed", input: jobs("wall", 'voxel.block(100000,0,0,"stone")') };
    const failed = await call("step", failedRequest);
    checkReply(failed, failedRequest, maximum);
    assert.equal(failed.status, "failed");
    assert.equal(failed.inputError.code, "invalid_workflow_input");
    assert.equal(failed.inputError.details.stage, "program");
    assert.equal(failed.inputError.details.nodeId, "build.shell");
    assert.equal(failed.inputError.details.partId, "wall");
    assert.match(failed.inputError.message, /100000|range|coordinate/i);
    assert.deepEqual(failed.guards, reply.guards);
    assert.deepEqual(failed.inputError.recovery, {
      retryable: true, next: "rerun_then_execute", expectedRunVersion: failed.run.runVersion, opId: "new",
    });
    assert.ok(failed.run.availableCommands.some(command => command.action === "rerun"));
    assert.equal(failed.run.runVersion, reply.run.runVersion + 2);
    const retry = { ...request, opId: "rerun", expectedRunVersion: failed.run.runVersion, action: "rerun", compact: false };
    const full = await call("step", retry);
    assert.equal(full.run.instances.length, 256);
    assert.ok(full.run.nodes["build.shell"]);
    assert.equal(full.run.nodeContract.styleReference.cues.length, 48);
    const fixedRequest = { ...request, opId: "corrected", guards: full.guards, expectedRunVersion: full.run.runVersion,
      input: jobs("wall", foundation) };
    const fixed = await call("step", fixedRequest);
    checkReply(fixed, fixedRequest, maximum);
    assert.equal(fixed.run.currentInstance, "review.shell");
    assert.ok(fixed.run.candidateId);
    for (const [action, original, expected] of [["create", opening, created], ["step", configure, reply], ["step", failedRequest, failed]]) {
      const replay = await call(action, original);
      assert.deepEqual({ ...replay, receipt: { ...replay.receipt, replayed: expected.receipt.replayed } }, expected);
    }
    const stale = await call("step", { ...request, opId: "stale" }, true);
    assert.equal(stale.error.code, "project_conflict");
    assert.equal(stale.receipt, undefined);
    assert.equal(stale.error.recovery.next, "refresh");
    console.log("256-node graph with multibyte cues, preflight, committed failure, explicit full and replay");
  } finally { await close(); }
}

await withStudioBrowser(async (browser, base) => {
  const maximum = { bytes: 0 };
  for (const template of builtInTemplates) await oneShot(browser, base, template, maximum);
  await boundedReceipt(browser, base, maximum);
  console.log("Largest default structuredContent including receipt:", maximum.bytes, "UTF-8 bytes");
});
