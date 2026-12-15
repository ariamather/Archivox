import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { authorizeInBrowser, jsonPost } from "../agent/mcp-browser.cjs";
import { closeTestRelay, startTestWebRelay } from "../support/test-host.mjs";
import { openPage, sandbox } from "./workflow-service-harness.mjs";

async function readyRooms(page) {
  return page.evaluate(async () => {
    const { starterInterior } = await import("/src/workflowStarter.ts");
    const { workflowMacroDigest } = await import("/src/workflowRunState.ts");
    await seed();
    await create(preplannedShellGraph(), { humanApproval: true });
    await bindHousePalette();
    await step("plan.shell", "execute", { macro: starterMacro(read().size) });
    await approve("plan.shell");
    const state = scene();
    const interior = starterInterior(state, "standard", await workflowMacroDigest(state.macro));
    const edited = structuredClone(interior);
    const portal = edited.portals[0];
    portal.facing = "-z";
    return { request: await args("plan.rooms", "execute", { interior: edited }), portal, interior };
  });
}

const message = "interior.portals[0]: portal does not touch foyer on its facing axis";

function assertPortalError(error, portal, expectedMessage) {
  assert.equal(error.message, expectedMessage);
  assert.ok(error.exampleInput.interior);
  const { hint, ...details } = error.details;
  assert.ok(hint.length > 0);
  assert.deepEqual(details, {
    rule: "endpoint_not_touching", path: "input.interior.portals[0]",
    portalId: portal.portalId, position: portal.position, facing: "-z", endpoint: "from", guideId: "foyer",
    probes: [portal.position, { ...portal.position, z: portal.position.z + 1 }],
    nearestCell: { ...portal.position, z: portal.position.z - 1 }, distanceCells: 1, boxIndex: 0,
  });
}

test("pre-start portal errors are structured for every caller and leave no attempt or receipt", async t => {
  const { page } = await sandbox(t);
  const { request, portal } = await readyRooms(page);
  const outcome = await page.evaluate(async request => {
    const { WorkflowInputError } = await import("/src/workflowEndpoint.ts");
    const { workflowDigest } = await import("/src/workflowRunState.ts");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const storage = libraryStorage();
    const before = await persisted(), context = read();
    const errors = [], receipts = [];
    for (const caller of ["user", "mcp", "provider"]) for (const compact of [false, true]) {
      const opId = crypto.randomUUID();
      const result = await invoke("workflow.step", { ...request, opId, compact }, caller).catch(error => {
        if (caller === "user" && error instanceof WorkflowInputError) return error.response();
        throw error;
      });
      errors.push({ caller, result });
      const operation = await workflowDigest(opId);
      for (const phase of ["start", "final"]) {
        const id = JSON.stringify([context.projectId, `workflow-${phase}:${operation}`]);
        receipts.push(await storage.get("workflowReceipts", id));
      }
    }
    const malformed = structuredClone(request);
    const portal = malformed.input.interior.portals[0];
    portal.position = { ...portal.position, x: "invalid" };
    const generic = await invoke("workflow.step", malformed);
    return { errors, receipts, generic, before, after: await persisted(), context, finalContext: read() };
  }, request);
  for (const { caller, result } of outcome.errors) {
    assert.equal(result.error.code, "invalid_workflow_input");
    assertPortalError(result.error, portal, "input." + message);
    assert.equal(result.receipt, undefined);
    if (caller === "user") {
      assert.deepEqual(Object.keys(result), ["error"]);
    } else {
      assert.deepEqual(result.error.recovery, { retryable: true, next: "correct_input",
        expectedRunVersion: request.expectedRunVersion, opId: "new" });
      assert.equal(result.run.runId, request.runId);
      assert.equal(result.run.runVersion, request.expectedRunVersion);
      assert.equal(result.run.nodeContract.nodeId, request.nodeId);
    }
  }
  assert.ok(outcome.receipts.every(receipt => receipt === undefined));
  assert.equal(outcome.generic.error.code, "invalid_workflow_input");
  assert.equal(outcome.generic.error.message, "input.interior.portals[0].position.x: integer outside its range");
  assert.equal(Object.hasOwn(outcome.generic.error, "details"), false);
  assert.deepEqual(outcome.after, outcome.before);
  assert.deepEqual(outcome.finalContext, outcome.context);
});

test("full and compact approvals report edited portal errors without changing the run or scene", async t => {
  const { page } = await sandbox(t);
  const { request, portal, interior } = await readyRooms(page);
  const outcome = await page.evaluate(async ({ request, interior }) => {
    const { WorkflowInputError } = await import("/src/workflowEndpoint.ts");
    const { ProjectConflictError } = await import("/src/projectWriteSet.ts");
    const { loadProject } = await import("/src/storage.ts");
    const run = (await invoke("workflow.step", { ...request, compact: false, input: { interior } })).run;
    const approval = await args("plan.rooms", "approve", request.input);
    const snapshot = async () => ({ run: await persisted(), project: await loadProject(read().projectId), context: read() });
    const before = await snapshot();
    const reject = promise => promise.then(() => null, error => error instanceof WorkflowInputError ? error.response() : {
      message: error.message, conflict: error instanceof ProjectConflictError,
    });
    const errors = [];
    for (const compact of [false, true]) {
      errors.push(await reject(invoke("workflow.step", { ...approval, opId: crypto.randomUUID(), compact }, "user")));
    }
    const malformed = structuredClone(approval);
    const malformedPortal = malformed.input.interior.portals[0];
    malformedPortal.position = { ...malformedPortal.position, x: "invalid" };
    const generic = await reject(invoke("workflow.step", malformed, "user"));
    const denied = await invoke("workflow.step", approval, "mcp");
    const stale = await reject(invoke("workflow.step", { ...approval, expectedRunVersion: approval.expectedRunVersion - 1 }, "user"));
    const after = await snapshot();
    const approved = await invoke("workflow.step", { ...approval, input: { interior } }, "user");
    return { errors, generic, denied, stale, before, after, run, approved };
  }, { request, interior });
  assert.equal(outcome.run.nodes["plan.rooms"].status, "awaiting_review");
  for (const { error } of outcome.errors) {
    assert.equal(error?.code, "invalid_workflow_input");
    assertPortalError(error, portal, "input." + message);
  }
  assert.deepEqual(outcome.errors[0], outcome.errors[1]);
  assert.equal(outcome.generic.error.code, "invalid_workflow_input");
  assert.equal(outcome.generic.error.message, "input.interior.portals[0].position.x: integer outside its range");
  assert.equal(outcome.generic.error.details, undefined);
  assert.match(outcome.denied.error.message, /Only the Studio user can approve this guide breakpoint/u);
  assert.equal(outcome.denied.error.recovery.retryable, false);
  assert.equal(outcome.denied.stopReason.code, "human_gate");
  assert.equal(outcome.stale.conflict, true);
  assert.deepEqual(outcome.after, outcome.before);
  assert.equal(outcome.approved.run.runVersion, outcome.run.runVersion + 1);
  assert.equal(outcome.approved.run.nodes["plan.rooms"].status, "succeeded");
});

async function startInterruptedRooms(page, args, owner) {
  return page.evaluate(async ({ args, owner }) => {
    const { reduceWorkflowRun, workflowDigest } = await import("/src/workflowRunState.ts");
    const { workflowStepDigest } = await import("/src/workflowReplicationServiceExecution.ts");
    const { workflowDeltaOrigin } = await import("/src/workflowDeltaOrigin.ts");
    const { agentOperationKey } = await import("/src/agentOperations.ts");
    const { commitWorkflowExecution, executionReceipt, loadWorkflowProject, readWorkflowExecutionState } =
      await import("/src/workflowExecutionStorage.ts");
    const scope = read(), caller = "mcp";
    const saved = await readWorkflowExecutionState(scope.projectId);
    const row = saved.run;
    const project = loadWorkflowProject(saved, scope.projectId);
    if (owner) args.opId = await agentOperationKey({ projectId: scope.projectId, owner }, args.opId);
    const operation = await workflowDigest(args.opId);
    const digest = await workflowStepDigest(caller, owner, args, args.input);
    const nodeId = args.nodeId;
    // Seed the durable start of an interrupted attempt to exercise the production resume path.
    const started = await reduceWorkflowRun(row, { nodeId, opId: operation, expectedRunVersion: args.expectedRunVersion, action: "start" }, {
      caller, projectGeneration: project.generation, projectMode: "free", projectSize: project.summary.size,
    });
    started.execution = { ...row.execution, attempt: { nodeId, operation, caller } };
    const startId = JSON.stringify([scope.projectId, "workflow-start:" + operation]);
    const receipt = executionReceipt(startId, digest, started.run);
    if (args.compact) receipt.start = await workflowDeltaOrigin(row);
    await commitWorkflowExecution(host, scope, project, row, started, receipt);
    return { scope, startedVersion: started.run.runVersion, finalId: JSON.stringify([scope.projectId, "workflow-final:" + operation]) };
  }, { args, owner });
}

for (const compact of [false, true]) {
  test(`a committed portal failure survives ${compact ? "compact" : "full"} receipt replay`, async t => {
    const { page, context } = await sandbox(t);
    const { request, portal } = await readyRooms(page);
    const args = { ...request, compact };
    const { scope, startedVersion, finalId } = await startInterruptedRooms(page, args);
    const outcome = await page.evaluate(async ({ args, finalId }) => {
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const result = await invoke("workflow.step", args);
      const current = await invoke("workflow.get", args.compact ? { compact: true } : {});
      const receipt = await libraryStorage().get("workflowReceipts", finalId);
      return { result, current, receipt, finalScope: read(), persisted: await persisted() };
    }, { args, finalId });
    assert.equal(Object.hasOwn(outcome.result, "error"), false);
    assertPortalError(outcome.result.inputError, portal, message);
    assert.equal(outcome.result.run.runVersion, request.expectedRunVersion + 2);
    assert.equal(outcome.result.run.runVersion, startedVersion + 1);
    assert.deepEqual(outcome.result.inputError.recovery, { retryable: true, next: "rerun_then_execute",
      expectedRunVersion: startedVersion + 1, opId: "new" });
    assert.equal(outcome.result.status, outcome.current.status);
    assert.equal(outcome.persisted.nodes[request.nodeId].status, "failed");
    assert.equal(outcome.persisted.nodes[request.nodeId].error, message);
    assert.equal(Object.hasOwn(outcome.current, "inputError"), false);
    assert.deepEqual(outcome.finalScope, scope);
    assert.deepEqual(outcome.receipt.result, outcome.result);
    if (compact) {
      assert.equal(outcome.result.delta.fromRunVersion, request.expectedRunVersion);
      assert.equal(outcome.result.delta.toRunVersion, outcome.result.run.runVersion);
    }
    const reopened = await openPage(context);
    const replay = await reopened.evaluate(async args => {
      await reload();
      return invoke("workflow.step", args);
    }, args);
    assert.deepEqual(replay, outcome.result);
  });
}

async function portalMcp(t, context, page, projectId) {
  const relay = await startTestWebRelay({ hostedOAuth: true });
  t.after(() => closeTestRelay(relay));
  const lease = randomUUID(), session = randomUUID();
  const studio = (route, args, headers) => jsonPost("/studio/" + route, { lease, ...args }, { Origin: relay.base, ...headers }, relay.base);
  const projectTitle = "Portal diagnostics";
  const registration = await studio("connect", { protocol: 2, expectedMode: "oauth", projectId, projectTitle, sessionId: session });
  assert.equal(registration.status, 201);
  const { code } = await registration.json();
  const token = await authorizeInBrowser(context, code, projectTitle, relay.base);
  const owner = randomUUID();
  return { owner, async call({ expectedProjectId, expectedRevision, expectedContextRevision, ...args }, modern) {
    const guards = { projectId: expectedProjectId, revision: expectedRevision, contextRevision: expectedContextRevision };
    const name = "domain_call", method = "tools/call", version = modern ? "2026-07-28" : "2025-11-25";
    const params = { name, arguments: { domain: "workflow", action: "step", args: { ...args, guards } },
      ...(modern && { _meta: { "io.modelcontextprotocol/protocolVersion": version } }) };
    const reply = jsonPost("/mcp", { jsonrpc: "2.0", id: randomUUID(), method, params }, {
      Authorization: "Bearer " + token, "MCP-Protocol-Version": version,
      ...(modern && { "MCP-Method": method, "MCP-Name": name }),
    }, relay.base);
    const earlyReply = reply.then(response => {
      throw new Error(`MCP call completed before Studio dispatch (HTTP ${response.status}).`);
    });
    let call;
    do {
      const response = await Promise.race([studio("poll"), earlyReply]);
      assert.equal(response.status, 200);
      ({ call } = await response.json());
    } while (!call);
    assert.deepEqual(call.args, params.arguments);
    const result = await page.evaluate(async ({ owner, session, input }) => {
      const { bindings } = await import("/src/agent/router/bindings.ts");
      const call = { owner, session, operationWindowId: session, verify: () => ({ model: { buildContext: read() }, runWorkflowTool: invoke }) };
      return bindings["workflow.step"]({ call }, input);
    }, { owner, session, input: call.args.args });
    assert.equal((await studio("result", { id: call.id, result }, { "X-Voxel-Lease": lease, "X-Voxel-Call": call.id })).status, 204);
    const response = await reply;
    assert.equal(response.status, 200);
    return (await response.json()).result;
  } };
}

for (const compact of [false, true]) {
  test(`MCP preserves both ${compact ? "compact" : "full"} portal response forms in text and structured content`, async t => {
    const { page, context } = await sandbox(t);
    const { request, portal } = await readyRooms(page);
    const args = { ...request, compact };
    const client = await portalMcp(t, context, page, request.expectedProjectId);
    const preStartResults = [];
    for (const modern of [false, true]) {
      const { isError, structuredContent, content } = await client.call({ ...args, opId: randomUUID() }, modern);
      assert.equal(isError, true);
      assert.equal(structuredContent.error.code, "invalid_workflow_input");
      assertPortalError(structuredContent.error, portal, "input." + message);
      assert.deepEqual(JSON.parse(content[0].text), structuredContent);
      assert.equal(structuredContent.run.runVersion, request.expectedRunVersion);
      assert.equal(structuredContent.error.recovery.next, "correct_input");
      assert.equal(structuredContent.receipt, undefined);
      preStartResults.push(structuredContent.error);
    }
    assert.deepEqual(preStartResults[0], preStartResults[1]);
    await startInterruptedRooms(page, args, client.owner);
    for (const modern of [false, true]) {
      const { isError, structuredContent, content } = await client.call(args, modern);
      assert.equal(isError, undefined);
      assertPortalError(structuredContent.inputError, portal, message);
      assert.deepEqual(structuredContent.inputError.details, preStartResults[0].details);
      assert.equal(structuredContent.run.runVersion, request.expectedRunVersion + 2);
      assert.equal(structuredContent.receipt.status, "committed");
      assert.deepEqual(JSON.parse(content[0].text), structuredContent);
    }
  });
}
