import assert from "node:assert/strict";
import test from "node:test";
import { advanceWorkflow, workflowAdvanceTransport } from "../../apps/studio/src/workflowAdvance.ts";

const plot = "floor.retail", build = "artist.market", review = "check.market";
const members = [{ id: plot, typeId: "layout" }, { id: build, typeId: "build" }, { id: review, typeId: "review" }];
const candidateId = "frozen-candidate";
const command = (nodeId, action, operation) => ({ nodeId, action, ...(operation && { operation }) });
const approvePlot = command(plot, "approve"), executePlot = command(plot, "execute");
const executeBuild = command(build, "execute"), executeReview = command(review, "execute"), approveReview = command(review, "approve");

function run(nodeId, runVersion, { revision = 4, status = nodeId ? "ready" : "succeeded",
  commands = [], humanApproval = false, instances = members, typeContract = {}, ...extra } = {}) {
  return {
    status, revision, contextRevision: 2,
    run: {
      projectId: "p", runId: "run-test", runVersion, humanApproval, currentInstance: nodeId,
      instances, nodes: Object.fromEntries(instances.map(({ id }) => [id, { status: id === nodeId ? status : "ready", maxRetries: 2 }])),
      availableCommands: commands,
      nodeContract: { nodeId, action: "execute", required: [], ...typeContract },
      connections: [{ from: build, to: review, type: "CANDIDATE_SCENE" }],
      ...extra,
    },
  };
}

function transport(initial, transitions) {
  let live = initial;
  const writes = [], reads = [];
  return {
    writes, reads, current: () => live, change: state => { live = state; },
    read: async (...args) => { reads.push(args); return live; },
    step: async args => {
      writes.push(structuredClone(args));
      const next = transitions[writes.length - 1];
      assert.ok(next, "unexpected step");
      if (typeof next === "function") return next(args, value => { live = value; });
      live = next;
      return next;
    },
  };
}
const signal = () => new AbortController().signal;

test("automatically consumes frozen approvals, uses fresh guarded writes across generation changes and requests actual construction", async () => {
  const tasks = { jobs: [{ partId: "wall", code: 'voxel.block(0,0,0,"minecraft:stone")' }] };
  const service = transport(run(plot, 1, { commands: [executePlot] }), [
    run(plot, 3, { status: "awaiting_review", commands: [approvePlot] }),
    run(build, 4, { revision: 5, commands: [executeBuild], typeContract: { required: ["jobs[]"], exampleInput: { useExample: true } } }),
    run(review, 6, { revision: 5, commands: [executeReview] }),
    run(review, 8, { revision: 5, status: "awaiting_review", commands: [approveReview],
      typeContract: { approve: { allowedVerdicts: ["pass"], exampleInput: { candidateId } } } }),
    run(null, 9, { revision: 6 }),
  ]);
  const resolves = [];
  const outcome = await advanceWorkflow({ ...service, signal: signal(), resolveInput: async request => {
    if (request.defaultInput) return;
    resolves.push(request);
    return { command: executeBuild, input: tasks };
  } });
  assert.equal(outcome.reason, "completed");
  assert.equal(service.reads.length, 2, "initial read and revalidation after authored input");
  assert.deepEqual(resolves.map(({ nodeId, required }) => [nodeId, required]), [[build, ["jobs[]"]]]);
  assert.deepEqual(service.writes.map(({ nodeId, action, input, expectedRevision, expectedRunVersion }) =>
    [nodeId, action, input, expectedRevision, expectedRunVersion]), [
    [plot, "execute", {}, 4, 1], [plot, "approve", {}, 4, 3], [build, "execute", tasks, 5, 4],
    [review, "execute", {}, 5, 6], [review, "approve", { candidateId }, 5, 8],
  ]);
  assert.equal(new Set(service.writes.map(({ opId }) => opId)).size, 5);
  assert.ok(service.writes.every(write => write.expectedProjectId === "p" && write.expectedContextRevision === 2 && write.runId === "run-test"));
});

test("uses explicit prepared form input before the authorized empty runner default", async () => {
  const input = { macro: { front: "-x", storeys: [] } };
  const service = transport(run(plot, 1, { commands: [executePlot] }), [run(null, 3)]);
  const result = await advanceWorkflow({ ...service, signal: signal(), resolveInput: async request => {
    assert.deepEqual(request.defaultInput, {});
    assert.deepEqual(request.required, []);
    return { command: executePlot, input };
  } });
  assert.equal(result.reason, "completed");
  assert.deepEqual(service.writes.map(write => write.input), [input]);
});

test("reports missing authored input and never dispatches example programs or human command choices", async () => {
  const commands = [executeBuild, command(build, "execute", "nextGate"), command(build, "rollback"),
    command(build, "waive"), command(build, "configure", "critic"), command(build, "configure", "approveShellDiff")];
  const service = transport(run(build, 4, { commands, typeContract: { required: ["jobs[].code"], exampleInput: { jobs: ["sample"] } } }), []);
  const missing = await advanceWorkflow({ ...service, signal: signal() });
  assert.equal(missing.reason, "input_required");
  assert.deepEqual(missing.required, ["jobs[].code"]);
  assert.deepEqual(missing.commands, [executeBuild]);
  for (const selection of [
    { command: executeBuild, input: { useExample: true } },
    { command: commands[2], input: {} },
    { command: executeBuild, input: { operation: "nextGate" } },
  ]) {
    const result = await advanceWorkflow({ ...service, signal: signal(), resolveInput: async () => selection });
    assert.equal(result.reason, "error");
  }
  assert.deepEqual(service.writes, []);
});

test("stops at manual gates even when a user caller can approve them", async () => {
  const pending = run(plot, 2, { status: "awaiting_review", commands: [approvePlot], humanApproval: true });
  for (const legacy of [false, true]) {
    if (legacy) delete pending.run.humanApproval;
    const service = transport(pending, []);
    const result = await advanceWorkflow({ ...service, signal: signal() });
    assert.equal(result.reason, "human");
    assert.equal(result.status, "waiting_for_user");
    assert.deepEqual(service.writes, []);
  }
});

test("replays one ambiguous committed write with identical opId, input and guards", async () => {
  const final = run(null, 8, { revision: 5 });
  const service = transport(run(plot, 7, { status: "awaiting_review", commands: [approvePlot] }), [
    (_args, change) => { change(final); throw new TypeError("transport disconnected"); },
    () => final,
  ]);
  assert.equal((await advanceWorkflow({ ...service, signal: signal() })).reason, "completed");
  assert.deepEqual(service.writes[0], service.writes[1]);
});

test("a competing writer fences the next write derived from the previous receipt", async () => {
  const receipt = run(build, 8, { revision: 5, commands: [executeBuild] });
  const conflict = args => {
    assert.equal(args.expectedRunVersion, receipt.run.runVersion);
    throw Object.assign(new Error("Competing write won the CAS"), { code: "workflow_conflict" });
  };
  const service = transport(run(plot, 7, { status: "awaiting_review", commands: [approvePlot] }), [
    (_args, change) => { change(run(review, 9, { revision: 5, commands: [executeReview] })); return receipt; },
    conflict, conflict,
  ]);
  assert.equal((await advanceWorkflow({ ...service, signal: signal() })).reason, "conflict");
  assert.equal(service.reads.length, 1);
  assert.deepEqual(service.writes[1], service.writes[2]);
});

test("refuses stale model input and refuses a changed selection during a transport round trip", async () => {
  const initial = run(build, 7, { commands: [executeBuild], typeContract: { required: ["jobs"] } });
  const service = transport(initial, []);
  const stale = await advanceWorkflow({ ...service, signal: signal(), resolveInput: async () => {
    service.change(run(build, 7, { revision: 5, commands: [executeBuild] }));
    return { command: executeBuild, input: { jobs: [] } };
  } });
  assert.equal(stale.reason, "conflict");
  assert.deepEqual(service.writes, []);
  let selectionKey = "before";
  const adapters = workflowAdvanceTransport(async () => {
    selectionKey = "after";
    return initial;
  }, "user", () => ({ projectId: "p", contextRevision: 2, selectionKey }));
  assert.equal((await advanceWorkflow({ ...adapters, signal: signal() })).reason, "conflict");
});

test("cancellation stops a continuation after a committed step and a new driver resumes from the saved node", async () => {
  const abort = new AbortController();
  const waiting = run(plot, 3, { status: "awaiting_review", commands: [approvePlot] });
  const service = transport(run(plot, 1, { commands: [executePlot] }), [
    (_args, change) => { change(waiting); abort.abort(); return waiting; },
    run(null, 4, { revision: 5 }),
  ]);
  assert.equal((await advanceWorkflow({ ...service, signal: abort.signal })).reason, "cancelled");
  assert.equal(service.writes.length, 1);
  assert.equal((await advanceWorkflow({ ...service, signal: signal() })).reason, "completed");
  assert.deepEqual(service.writes.map(({ action, expectedRunVersion }) => [action, expectedRunVersion]), [["execute", 1], ["approve", 3]]);
});

test("reports no progress for an unchanged receipt and bounds a changing repair loop", async () => {
  const only = [{ id: review, typeId: "review" }];
  const state = run(review, 1, { commands: [executeReview], instances: only });
  const unchanged = transport(state, [state]);
  assert.equal((await advanceWorkflow({ ...unchanged, signal: signal() })).reason, "no_progress");
  let version = 1;
  const recheck = command(review, "rerun");
  const pending = () => run(review, version, { preset: "replication", instances: only, status: "awaiting_review", commands: [recheck],
    typeContract: { approve: { exampleInput: { operation: "G2" } } } });
  const bounded = await advanceWorkflow({ signal: signal(), read: async () => pending(), step: async () => {
    version++;
    return pending();
  } });
  assert.equal(bounded.reason, "budget");
  assert.equal(version, 13);
});

test("starts only a published paired producer fallback when hard failure has no feedback edge", async () => {
  const pending = run(review, 6, { status: "awaiting_review", commands: [approveReview, command("other.producer", "rerun"), command(build, "rerun")],
    typeContract: { approve: { allowedVerdicts: ["fail"], exampleInput: { candidateId } }, rerun: { required: [] } },
    reviewRepair: { ...command(build, "rerun"), input: {} } });
  const service = transport(pending, [run(build, 7)]);
  await advanceWorkflow({ ...service, signal: signal() });
  assert.deepEqual(service.writes.map(({ nodeId, action, input }) => [nodeId, action, input]), [[build, "rerun", {}]]);
});

test("pending ordinary review does not send an absent, unoffered or unbound repair to the author or service", async () => {
  const rerun = command(review, "rerun"), rebuild = command(build, "rerun");
  const feedback = { from: review, to: build, type: "INSPECTION_REPORT" };
  const part = { ...rerun, input: { partIds: ["beam"] } };
  const cases = [
    [undefined, [rerun]],
    [part, [rebuild]],
    [{ ...rebuild, input: {} }, [rebuild]],
    [{ ...rerun, input: { guideIds: ["plot"] } }, [rerun]],
    [{ ...rerun, input: { partIds: ["beam", "roof"] } }, [rerun]],
    [{ ...rerun, input: { ...part.input, operation: "waive" } }, [rerun]],
  ];
  for (const [reviewRepair, commands] of cases) {
    const pending = run(review, 6, { status: "awaiting_review", commands, reviewRepair,
      typeContract: { rerun: { required: [] } } });
    pending.run.connections.push(feedback);
    const service = transport(pending, []);
    const result = await advanceWorkflow({ ...service, signal: signal(), resolveInput: async () => { assert.fail("Author called"); } });
    assert.equal(result.reason, "blocked");
    assert.deepEqual(service.writes, []);
  }
});

test("executes a stale inspection after repair and stops on a stale project head", async () => {
  const stale = run(review, 12, { status: "stale", commands: [executeReview, command(build, "rerun")] });
  const service = transport(stale, [run(null, 14)]);
  assert.equal((await advanceWorkflow({ ...service, signal: signal() })).reason, "completed");
  assert.deepEqual(service.writes.map(({ nodeId, action }) => [nodeId, action]), [[review, "execute"]]);

  const staleHead = transport({ ...stale, stopReason: { code: "stale_workflow", message: "The project changed." } }, []);
  assert.equal((await advanceWorkflow({ ...staleHead, signal: signal() })).reason, "conflict");
  assert.deepEqual(staleHead.writes, []);
});
