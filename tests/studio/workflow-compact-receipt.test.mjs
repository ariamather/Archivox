import assert from "node:assert/strict";
import test from "node:test";
import { workflowCompactDelta, workflowCompactDto } from "../../apps/studio/src/workflowCompactDto.ts";

test("compact receipts budget escaped project IDs, maximal opIds, multibyte fields and 256 changed nodes together", () => {
  const projectId = '"\\\r\t'.repeat(100) + "界".repeat(32);
  const opId = "workflow-" + "a".repeat(119);
  const receipt = { projectId, opId, action: "workflow.step", before: 83, after: 84, changed: 0,
    scope: "durable", status: "committed", resultRef: "run-saved", replayed: false };
  assert.equal(opId.length, 128);
  const nodes = Array.from({ length: 256 }, (_, i) => ({ id: "build." + String(i).padStart(3, "0") + "a".repeat(48), state: "changed" }));
  const origin = { runVersion: 10, graphFingerprint: "a".repeat(64), nodes: [] };
  const after = { runVersion: 12, graphFingerprint: "b".repeat(64), nodes };
  const nodeId = nodes[0].id;
  const delta = workflowCompactDelta({ nodeId, action: "execute", input: {} }, origin, after,
    id => ({ id, status: "stale", attempt: 1 }));
  const styleReference = { references: [{ refId: "photo", facing: "+z" }], cues: Array(96).fill("蓝色屋面".repeat(45)) };
  const availableCommands = [{ nodeId, action: "execute" }, { nodeId: "repair.roof", action: "rerun" }];
  const nodeContract = { nodeId, action: "execute", required: ["jobs[]"], optional: ["字段".repeat(5000)],
    exampleInput: { jobs: [{ partId: "roof", code: "屋".repeat(5000) }] }, styleReference };
  const review = { nodeId: "review", verdict: { eligible: false, reasons: ["error_issue"] }, issueCount: 17,
    issues: [{ rule: "floating", severity: "error", repairNode: "repair.roof" }], coverage: { complete: true, visited: 12 },
    viewIds: ["roof"], shellConflictDiff: { baseMarker: "marker", baseGeneration: 84, diffDigest: "hash" } };
  const details = { reason: "protected_position", stage: "program", partId: "roof", position: { x: 1, y: 2, z: 3 } };
  const recovery = { retryable: true, next: "rerun_then_execute", expectedRunVersion: after.runVersion };
  const reply = workflowCompactDto(projectId, 84, 5, "failed", {
    runId: receipt.resultRef, runVersion: after.runVersion, graphFingerprint: after.graphFingerprint,
    currentInstance: nodeId, candidateId: "candidate", current: {
      instance: { id: nodeId, typeId: "build", config: { partPrefix: "local.", guideSelector: Array(128).fill("指引".repeat(100)) } },
      state: { status: "failed", attempt: 1 },
    }, availableCommands, nodeContract,
  }, { delta, review, inputError: { code: "invalid_workflow_input", message: "请修复", details, recovery, exampleInput: nodeContract.exampleInput } }, receipt);

  const sized = JSON.stringify({ ...reply, receipt });
  assert.ok(Buffer.byteLength(sized, "utf8") <= 12_288);
  assert.ok(Buffer.byteLength(sized, "utf8") > sized.length, "Measure bytes instead of JavaScript code units");
  assert.deepEqual(JSON.parse(sized).receipt, receipt);
  assert.deepEqual(reply.guards, { projectId, revision: 84, contextRevision: 5 });
  assert.equal(reply.run.candidateId, "candidate");
  assert.deepEqual(reply.run.availableCommands, availableCommands);
  assert.deepEqual(reply.run.nodeContract.required, ["jobs[]"]);
  assert.equal(reply.run.nodeContract.exampleInput, undefined);
  assert.equal(reply.run.nodeContract.styleReference.references[0].refId, "photo");
  assert.equal(reply.delta.fromRunVersion, 10);
  assert.equal(reply.delta.toRunVersion, 12);
  assert.deepEqual(reply.review, review);
  assert.deepEqual(reply.inputError, { code: "invalid_workflow_input", message: "请修复", details, recovery });
  assert.equal(reply.counts.changedNodes, 256);
  assert.equal(reply.counts["config.guideSelector"], 128);
  assert.equal(reply.counts.styleCues, 96);
  assert.equal(reply.truncated, true);
  assert.equal(reply.details.tool, "workflow.get");
});

test("compact pressure trims long UTF-8 messages after dropping examples and keeps shell summary and recovery", () => {
  const nodeId = "review.interior";
  const message = "位置(1,2,3)存在受保护方块。";
  const recovery = { retryable: false, next: "studio", expectedRunVersion: 9, studioAction: "Decide the current shell difference in Studio." };
  const error = { code: "invalid_workflow_input", message: message + '🧱外壳"\\'.repeat(4000),
    details: { reason: "shell_conflict", nodeId }, recovery, exampleInput: { parts: Array(256).fill("外壳".repeat(40)) } };
  const shellConflictDiff = { baseMarker: "fixed", baseGeneration: 8, diffDigest: "c".repeat(64), cellCount: 250_000, clusterCount: 10,
    samples: [{ position: { x: 1, y: 2, z: 3 }, cellCount: 1500 }], details: { tool: "workflow.get" } };
  const availableCommands = [{ nodeId, action: "execute" }];
  const nodeContract = { nodeId, action: "execute", required: [], hint: "请".repeat(5000) };
  const receipt = { projectId: "batch", opId: "x".repeat(128), resultRef: "run", status: "committed", replayed: false };
  const response = workflowCompactDto("batch", 8, 3, "waiting_for_user", {
    runId: "run", runVersion: 9, graphFingerprint: "a".repeat(64), currentInstance: nodeId, current: null,
    availableCommands, nodeContract,
  }, { review: { shellConflictDiff }, error, stopReason: { code: "shell_conflict", message: error.message } }, receipt);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...response, receipt })) <= 12_288);
  assert.doesNotMatch(response.error.message, /\uFFFD/u);
  assert.ok(response.error.message.startsWith(message));
  assert.ok(response.error.message.endsWith("…"));
  assert.deepEqual(response.error.details, error.details);
  assert.deepEqual(response.error.recovery, recovery);
  assert.deepEqual(response.review.shellConflictDiff, shellConflictDiff);
  assert.deepEqual(response.details, { tool: "workflow.get", scope: "snapshot" });
  assert.deepEqual(response.run.availableCommands, availableCommands);
  assert.deepEqual(response.run.nodeContract.required, []);
});

test("compact repair receipts publish the whole part selection or explicitly require a full read", () => {
  const nodeId = "build.wing";
  const run = { runId: "active", runVersion: 7, graphFingerprint: "a".repeat(64), currentInstance: nodeId,
    current: null, availableCommands: [{ nodeId, action: "execute" }] };
  const receipt = { opId: "rerun-" + "x".repeat(122), resultRef: run.runId, status: "committed" };
  const project = stalePartIds => workflowCompactDto("workshop", 2, 3, "ready", {
    ...run, nodeContract: { nodeId, action: "execute", required: ["jobs[]"], stalePartIds,
      exampleInput: { jobs: stalePartIds.map(partId => ({ partId, code: "屋".repeat(80) })) } },
  }, {}, receipt);
  const small = ["wing.stair", "wing.roof"];
  assert.deepEqual(project(small).run.nodeContract.stalePartIds, small);
  const large = Array.from({ length: 256 }, (_, i) => "wing." + i + "界".repeat(28));
  const compact = project(large);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...compact, receipt })) <= 12_288);
  assert.equal(compact.run.nodeContract.stalePartIds, undefined);
  assert.equal(compact.run.nodeContract.exampleInput, undefined);
  assert.equal(compact.counts.stalePartIds, large.length);
  assert.equal(compact.truncated, true);
  assert.deepEqual(compact.details.args, { compact: false });
  assert.match(compact.details.instructions, /run\.nodeContract\.stalePartIds/);
  assert.deepEqual(compact.run.availableCommands, run.availableCommands);
});
