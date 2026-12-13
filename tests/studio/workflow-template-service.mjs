import assert from "node:assert/strict";
import { test } from "node:test";
import { size, workflowFixture } from "../../packages/core/test/workflow-fixture.ts";
import { genericTools, sandbox } from "./workflow-service-harness.mjs";

for (const [template, implicitNodes] of [["whole_build", 2], ["shell_then_interior", 4], ["imported_fitout", 3]]) {
  for (const planned of [false, true]) test(template + " creates, executes and reopens " +
    (planned ? "an explicit planning graph" : "the default template") + " through the Studio service", async t => {
    const { page } = await sandbox(t);
    await genericTools(page);
    const result = await page.evaluate(async ({ template, planned }) => {
      const imported = template === "imported_fitout";
      const floor = [];
      for (let x = 0; x < 6; x++) for (let z = 0; z < 6; z++) {
        floor.push({ x, y: 0, z, state: "minecraft:stone" });
      }
      for (let y = 1; y <= 3; y++) floor.push({ x: 0, y, z: 0, state: "minecraft:stone" });
      if (imported) Object.assign(floor[floor.length - 1], { state: "minecraft:chest", entity: Uint8Array.of(10, 0, 0, 0) });
      await seed({ width: 6, height: 5, length: 6 }, false, [], imported ? floor : []);
      const graph = planned ? { whole_build: plannedWholeGraph, shell_then_interior: plannedShellGraph,
        imported_fitout: plannedImportedGraph }[template]() : { template };
      const made = await create(graph, { humanApproval: true });
      const initial = await persisted();
      const current = await readRun();
      const summary = current.run;
      if (current.protocol.brief.graphTemplate !== (planned ? "custom" : template)) throw Error("Unexpected current graph classification");
      for (const { id, typeId, config } of initial.graph.instances) {
        const state = summary.nodes[id];
        if (state.typeId !== typeId || !state.label || JSON.stringify(state.config) !== JSON.stringify(config)) {
          throw Error("Incomplete discovery metadata for " + id);
        }
        if ((id === summary.currentInstance) !== (state.contract?.nodeId === id)) throw Error("Wrong contract for " + id);
        if ("config" in initial.nodes[id] || "contract" in initial.nodes[id]) throw Error("Discovery fields persisted in state");
      }
      async function execute(id, input = {}) {
        const result = await fullStep(id, "execute", input);
        const failure = result.error?.message ?? result.run?.nodes[id]?.error;
        if (failure) throw Error(id + " " + failure);
      }
      async function commit(id) {
        await execute(id);
        const mcp = await invoke("workflow.get", {}, "mcp");
        const provider = await invoke("workflow.get", {}, "provider");
        const hint = mcp.run.nodeContract.hint;
        if (planned !== hint.includes("relevant to this candidate and its configured delivery")) throw Error("Wrong review hint for current graph");
        if (/scene_inspect|scene_render/.test(provider.run.nodeContract.hint)) throw Error("External MCP tools leaked into provider review");
        if (mcp.run.candidateId !== mcp.protocol.candidate.candidateId) throw Error("Review did not bind the active candidate");
        await approve(id);
      }
      if (imported) {
        await execute("base.shell");
      } else {
        const whole = template === "whole_build";
        const layout = whole ? "plan.plot" : "plan.shell", build = whole ? "build.whole" : "build.shell";
        if (planned) {
          await execute(layout);
          await approve(layout);
        }
        const empty = await step(build, "execute");
        if (empty.error?.code !== "invalid_workflow_input") throw Error("Empty input silently started construction.");
        const floorCode = 'voxel.box(0,0,0,5,0,5,"stone")';
        const wallCode = !planned && !whole ? ';voxel.box(0,1,0,0,3,5,"stone")' : "";
        await execute(build, { jobs: [{ partId: "floor", code: floorCode + wallCode }] });
        await commit(whole ? "review.finish" : "review.shell");
      }
      if (template !== "whole_build") {
        const guarded = await rawEdit({ x: 0, y: 0, z: 0 }, "minecraft:glass").then(() => "", error => error.message);
        if (!guarded.includes("active workflow protects shell cell")) throw Error("Shell guard did not bind the active layout: " + guarded);
        const entry = { x: 2, y: 1, z: 5 };
        const interior = { baseMarker: scene().shellLock?.baseMarker,
          guides: [{ guideId: "room", kind: "room", name: "Room", boxes: [{ min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 3, z: 5 } }] }],
          entry, portals: [{ portalId: "entrance", from: "room", to: "outside", position: entry, facing: "+z" }],
          clearances: [], mechanicalAxes: [], permits: [] };
        let guideId;
        if (planned) {
          await execute("plan.rooms", imported ? {} : { interior });
          await approve("plan.rooms");
          guideId = (await persisted()).artifacts["plan.rooms"].interior.guides[0].guideId;
        }
        await execute("build.interior", { jobs: [{ partId: "bench", ...(guideId && { guideId }),
          code: 'voxel.block(1,1,1,"stone")' }] });
        await commit("review.interior");
      }
      await reload();
      const restored = await persisted();
      const complete = (await readRun()).status;
      if (template === "shell_then_interior") {
        const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
        await archiveWorkflowRun(restored.projectId, restored.runVersion);
        await create(planned ? plannedImportedGraph() : undefined, { humanApproval: true });
        await execute("base.shell");
        if (planned) {
          await execute("plan.rooms");
          await approve("plan.rooms");
        }
        const continuation = await persisted();
        if (continuation.currentInstance !== "build.interior" || (planned
          ? continuation.artifacts["plan.rooms"].interior.guides[0].guideId !== "room"
          : continuation.originTemplate !== "imported_fitout")) {
          throw Error("A fitout of the existing owned shell lost its approved room plan");
        }
      }
      return { same: JSON.stringify(restored.graph) === JSON.stringify(initial.graph),
        madeId: made.run.runId, restoredId: restored.runId, origin: restored.originTemplate,
        complete, states: restored.graph.instances.map(({ id }) => restored.nodes[id].status),
        shellSource: restored.shellSource, entity: Array.from(read().blocks.find(block => block.entity)?.entity ?? []),
        base: restored.artifacts["base.shell"]?.base };
    }, { template, planned });
    assert.ok(result.same);
    assert.equal(result.restoredId, result.madeId);
    assert.equal(result.origin, planned ? undefined : template);
    assert.equal(result.complete, "succeeded");
    assert.equal(result.states.length, implicitNodes + (planned ? template === "shell_then_interior" ? 2 : 1 : 0));
    assert.ok(result.states.every(status => status === "succeeded"));
    if (template === "shell_then_interior") assert.equal(result.shellSource, "shell_lock");
    if (template === "imported_fitout") {
      assert.equal(result.shellSource, "imported_shell");
      assert.equal(result.base.entityCount, 1);
      assert.deepEqual(result.entity, [10, 0, 0, 0]);
      assert.match(result.base.entityDigest, /^[a-f0-9]{64}$/);
      assert.equal(result.base.blockCount, 39);
      assert.match(result.base.blockDigest, /^[a-f0-9]{64}$/);
    }
  });
}

test("a new fitout reuses approved rooms and clears aperture grants from the previous run", async t => {
  const { page } = await sandbox(t);
  const { planned } = workflowFixture();
  assert.equal(planned.interior.permits.length, 1);
  const layout = await page.evaluate(async ({ size, planned }) => {
    const floor = [3, 4, 5, 6].map(x => ({ x, y: 4, z: 4, state: "minecraft:oak_planks" }));
    await seed(size, false, [], floor, planned);
    await create(plannedImportedGraph(), { humanApproval: true });
    await step("base.shell");
    await step("plan.rooms");
    await approve("plan.rooms");
    const run = await persisted();
    if (run.currentInstance !== "build.interior") throw Error(JSON.stringify(run.nodes["plan.rooms"]));
    return run.artifacts["plan.rooms"].interior;
  }, { size, planned });
  assert.deepEqual(layout.guides, planned.interior.guides);
  assert.deepEqual(layout.permits, []);
});

test("photo_replica freezes the reference, camera and candidate through three human gates", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 8, height: 8, length: 8 }, false, [], [], undefined, "strict_replication");
    const made = await invoke("workflow.create", { ...versionGuards(), graph: { template: "photo_replica" }, humanApproval: true });
    const review = () => invoke("workflow.get", { review: { scopeId: "root" } });
    const gates = [(await review()).gate];
    const { nodeId, action, ...attach } = await args("ref.photo");
    const image = document.createElement("canvas");
    image.width = 128;
    image.height = 96;
    image.getContext("2d").fillRect(0, 0, 128, 96);
    const { asset } = await invoke("workflow.attach_reference", {
      ...attach, image: { base64: image.toDataURL().split(",")[1], facing: "front" },
    });
    const { refId, sha256, width, height } = asset;
    const point = (x, y, z) => ({ x, y, z });
    const refBox = { x: 0.2, y: 0.15, width: 0.65, height: 0.65 };
    const expected = { kind: "ratio", value: 2, tolerance: 0.1 };
    const pack = { mode: "strict", references: [{ refId, sha256, width, height, source: "Front photograph", facing: "+z" }],
      datum: { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1 }, overrides: [],
      checklist: [{ checkId: "tower-ratio", label: "Tower height", priority: "P0", layer: "layout", refId, refBox,
        expected, guideIds: ["tower"], geometry: { kind: "towerRatio", tower: "tower" } }] };
    const camera = { refId, eye: point(4, 5, 18), target: point(4, 4, 3), fov: 50, anchors: [], referenceBaseline: 0.7 };
    const macro = { front: "+z", storeys: [], guides: [{ guideId: "tower", kind: "mass", name: "Tower",
      boxes: [{ min: point(2, 0, 2), max: point(5, 7, 5) }] }] };
    const denied = [];
    async function sign(id, input) {
      const policy = await step(id, "approve", input).then(value => value.error?.message, e => e.message);
      if (!policy) throw Error(id + " accepted an autonomous approval");
      denied.push(input.operation);
      await step(id, "approve", input, "user");
    }
    async function execute(id, input) {
      const response = await fullStep(id, "execute", input);
      const error = response.error?.message ?? response.run?.nodes[id]?.error;
      if (error) throw Error(id + " " + error);
    }
    await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
    await sign("ref.photo", { operation: "G0" });
    await execute("plan.brief", { useExample: true });
    await execute("palette.roles", { useExample: true });
    await execute("plan.macro", { macro });
    gates.push((await review()).gate);
    await sign("plan.macro", { operation: "G1", camera, budgets: [], confirmExpansion: false });
    await execute("build.shell", { jobs: [{ partId: "tower-stone", guideId: "tower", code: 'voxel.box(2,0,2,5,7,5,"stone")' }] });
    await execute("review.g2", {});
    const check = await review();
    gates.push(check.gate);
    const receipt = { version: 1, scopeId: "root", hashes: check.hashes, items: [{ checkId: "tower-ratio",
      expected, observed: { kind: "ratio", value: 2 }, refBox, candBox: refBox, verdict: "pass", route: { kind: "none" } }] };
    await sign("review.g2", { operation: "G2", receipt });
    await reload();
    const restored = await persisted();
    return { gates, denied, ids: restored.graph.instances.map(node => node.id), runId: made.run.runId,
      restoredId: restored.runId, locked: restored.artifacts["ref.photo"].approved,
      status: (await readRun()).status, parts: scene().shellLock.partIds, hashes: restored.replication.evidence.receipt.hashes };
  });
  assert.deepEqual(result.gates, ["G0", "G1", "G2"]);
  assert.deepEqual(result.denied, result.gates);
  assert.equal(result.runId, result.restoredId);
  assert.deepEqual(result.ids, ["ref.photo", "plan.brief", "palette.roles", "plan.macro", "build.shell", "review.g2"]);
  assert.equal(result.locked, true);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.parts, ["tower-stone"]);
  assert.equal(Object.values(result.hashes).filter(hash => /^[a-f0-9]{64}$/.test(hash)).length, 4);
});
