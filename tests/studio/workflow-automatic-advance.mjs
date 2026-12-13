import assert from "node:assert/strict";
import { test } from "node:test";
import { plannedImportedGraph, plannedShellGraph, plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { assertAdvanceReason, openPage, sandbox } from "./workflow-service-harness.mjs";

const custom = { "plan.plot": "draft.pavilion", "build.whole": "assemble.joinery", "review.finish": "verify.handover" };
const size = { width: 8, height: 6, length: 8 };
const system = { kind: "system", actorId: "workflow-auto" };

function pavilionGraph() {
  const { instances, edges } = plannedWholeGraph();
  return {
    instances: instances.map(({ id, typeId, config }) => ({ id: custom[id], typeId,
      config: typeId === "layout" ? { ...config, guides: "authored" } : config })),
    edges: edges.map(({ from, to, type }) => ({ from: custom[from], to: custom[to], type })),
  };
}

const graphs = { whole_build: plannedWholeGraph, shell_then_interior: plannedShellGraph, imported_fitout: plannedImportedGraph };
const scenarios = [
  { name: "whole_build", caller: "provider", stages: ["plan.plot", "build.whole", "review.finish"],
    patches: ["plan.plot", "review.finish"], approvals: ["plan.plot", "review.finish"] },
  { name: "shell_then_interior", caller: "user", stages: ["plan.shell", "build.shell", "review.shell", "plan.rooms", "build.interior", "review.interior"],
    patches: ["plan.shell", "review.shell", "plan.rooms", "review.interior"], approvals: ["plan.shell", "review.shell", "review.interior"] },
  { name: "imported_fitout", caller: "mcp", stages: ["base.shell", "plan.rooms", "build.interior", "review.interior"],
    patches: ["plan.rooms", "review.interior"], approvals: ["review.interior"] },
  { name: "custom pavilion", caller: "provider", stages: Object.values(custom),
    patches: [custom["plan.plot"], custom["review.finish"]], approvals: [custom["plan.plot"], custom["review.finish"]] },
];

for (const { name, caller, stages, patches, approvals } of scenarios) {
  test(`shared advance completes ${name} with default automatic approval`, async t => {
    const { context, page } = await sandbox(t);
    const authored = name === "custom pavilion";
    const imported = name === "imported_fitout";
    const graph = authored ? pavilionGraph() : graphs[name]();
    const result = await page.evaluate(async ({ graph, size, caller, custom, authored, imported }) => {
      const { loadProject } = await import("/src/storage.ts");
      const { libraryStorage } = await import("/src/libraryStorage.ts");
      const existing = [];
      const coordinates = (x, y, z) => ({ x, y, z });
      if (imported) {
        for (let x = 0; x <= 6; x++) for (let z = 0; z <= 6; z++) existing.push({ x, y: 0, z, state: "minecraft:stone_bricks" });
        for (let y = 1; y <= 3; y++) for (let x = 0; x <= 6; x++) existing.push({ x, y, z: 0, state: "minecraft:bricks" });
        Object.assign(existing.find(block => block.x === 0 && block.y === 2 && block.z === 0),
          { state: "minecraft:chest", entity: Uint8Array.of(10, 0, 0, 0) });
      }
      await seed(size, authored, [], existing);
      await create(graph);
      const initial = await readRun();
      const guideId = authored ? "pavilion" : "plot";
      const job = (partId, code) => ({ partId, guideId, code });
      const sign = y => job("wayfinding-sign", `voxel.block(8,${y},7,"chiseled_stone_bricks")`);
      const exterior = [
        job("plinth", 'voxel.box(0,0,0,6,0,7,"stone_bricks")'),
        job("walls", 'voxel.box(0,1,0,6,3,0,"bricks"); voxel.box(0,1,1,0,3,7,"bricks"); voxel.box(6,1,1,6,3,7,"bricks")'),
        job("canopy", 'voxel.box(0,4,0,6,4,7,"spruce_planks")'),
      ];
      const entryZ = imported ? 6 : 7, entry = coordinates(3, 1, entryZ);
      const interior = {
        guides: [{ guideId: "workroom", name: "Joinery workroom", kind: "room",
          boxes: [{ min: coordinates(1, 1, 1), max: coordinates(5, 3, entryZ) }] }],
        entry, portals: [{ portalId: "entry", from: "workroom", to: "outside", position: entry, facing: "+z" }],
        clearances: [], mechanicalAxes: [], permits: [],
      };
      let lost;
      const inspections = [];
      const driven = await driveWorkflow({ caller,
        resolveInput: ({ nodeId, commands, state }) => {
          const { config, typeId } = state.run.instances.find(node => node.id === nodeId);
          let input;
          if (nodeId === custom["plan.plot"]) {
            input = { macro: { front: "+z", storeys: [], guides: [{ guideId, name: "Pavilion and sign", kind: "mass",
              boxes: [{ min: coordinates(0, 0, 0), max: coordinates(8, 4, 7) }] }] } };
          } else if (typeId === "layout" && config.scope === "interior") {
            const baseMarker = state.run.shellLock?.baseMarker;
            input = { interior: { ...interior, ...(baseMarker && { baseMarker }) } };
          } else if (typeId === "build" && config.phase === "interior") {
            input = { jobs: [{ partId: "workbench", guideId: "workroom", code: 'voxel.block(2,1,2,"crafting_table"); voxel.block(3,1,2,"barrel")' }] };
          } else if (typeId === "build") {
            const repair = state.run.nodes[nodeId].stalePartIds;
            input = { jobs: repair ? [sign(0)] : authored ? [...exterior, sign(3)] : exterior };
          }
          if (input) return { command: commands.find(command => command.action === "execute"), input };
        },
        async afterStep(request, receipt) {
          if (request.action === "execute" && receipt.protocol?.review && receipt.run.currentInstance === request.nodeId) {
            const run = await persisted(), gate = request.nodeId;
            const candidate = run.artifacts[receipt.protocol.candidate.nodeId].candidate;
            inspections.push({ gate, report: run.artifacts[gate].report, candidate, liveBlocks: read().blocks.length,
              progress: receipt.run.reviewRepair });
          }
          if (request.action === "approve" && request.input.candidateId && !lost) {
            lost = { request, receipt, timeline: read().timeline.position };
            throw new TypeError("Lost response after the real workflow commit");
          }
        },
      });
      const final = read(), project = await loadProject(final.projectId);
      const row = await libraryStorage().get("workflowRuns", final.projectId);
      return { initial, driven, lost, inspections, final, history: row.execution.history, accepted: row.execution.accepted,
        entryMeta: project.snapshot.entryMeta, shellLock: scene().shellLock, ownerIds: scene().ownership.map(part => part.partId),
        entity: Array.from(final.blocks.find(block => block.entity)?.entity ?? []), calls };
    }, { graph, size, caller, custom, authored, imported });

    const { initial, driven, lost, inspections, final, history, accepted, entryMeta } = result;
    assertAdvanceReason(driven, "completed");
    assert.equal(initial.run.humanApproval, false);
    assert.deepEqual(driven.result.state.run.instances.map(({ id }) => id), stages);
    assert.ok(Object.values(driven.result.state.run.nodes).every(node => node.status === "succeeded"));
    assert.deepEqual(history.map(({ nodeId }) => nodeId), patches);
    assert.deepEqual(history.map(({ position }) => position), patches.map((_, index) => index + 1));
    assert.deepEqual(entryMeta.map(({ meta }) => meta.author), patches.map(nodeId =>
      caller === "user" && !approvals.includes(nodeId) ? "user" : "agent"));
    assert.equal(final.timeline.position, patches.length);
    assert.equal(final.revision, initial.revision + patches.length);
    assert.equal(result.calls.renders.length, 0);
    assert.ok(final.blocks.length > 65);
    assert.ok(driven.writes.every(({ input }) => !Object.hasOwn(input, "useExample")));
    assert.deepEqual(history.filter(({ approval }) => approval).map(({ nodeId }) => nodeId), approvals);
    for (const entry of history.filter(({ approval }) => approval)) {
      const { nodeId, approval } = entry;
      if (approval.basis === "layout") {
        const write = driven.writes.find(write => write.nodeId === nodeId && write.action === "approve");
        assert.deepEqual(write.input, {});
        assert.deepEqual(approval, { actor: system, caller, basis: "layout" });
        continue;
      }
      const { candidate, report, liveBlocks } = inspections.findLast(({ gate }) => gate === nodeId);
      const write = driven.writes.find(write => write.nodeId === nodeId && write.action === "approve");
      assert.deepEqual(write.input, { candidateId: candidate.candidateId });
      assert.equal(liveBlocks, nodeId === "review.interior" ? final.blocks.length - 2 : 0);
      assert.equal(candidate.baseGeneration, write.expectedRevision);
      assert.equal(report.candidateId, candidate.candidateId);
      assert.match(report.resourceFingerprint, /^[a-f0-9]{64}$/u);
      assert.deepEqual(approval, { actor: system, caller, basis: "structural", candidateId: candidate.candidateId,
        resourceFingerprint: report.resourceFingerprint });
      assert.equal(accepted[nodeId].candidateId, candidate.candidateId);
      assert.equal(accepted[nodeId].marker, entry.marker);
      assert.deepEqual(accepted[nodeId].approval, approval);
    }
    const replayIndex = driven.writes.findIndex(write => write.opId === lost.request.opId);
    assert.deepEqual(driven.writes.slice(replayIndex, replayIndex + 2), [lost.request, lost.request]);
    assert.deepEqual(driven.receipts.slice(replayIndex, replayIndex + 2), [lost.receipt, lost.receipt]);
    assert.equal(lost.timeline, history.find(({ nodeId }) => nodeId === lost.request.nodeId).position);
    assert.equal(new Set(driven.writes.map(({ opId }) => opId)).size, driven.writes.length - 1);
    for (const [index, write] of driven.writes.entries()) {
      if (index === replayIndex + 1) continue;
      const previous = index === 0 ? initial : driven.receipts[index - 1];
      assert.equal(write.expectedProjectId, previous.run.projectId);
      assert.equal(write.runId, previous.run.runId);
      assert.equal(write.expectedRunVersion, previous.run.runVersion);
      assert.equal(write.expectedRevision, previous.revision);
      assert.equal(write.expectedContextRevision, previous.contextRevision);
    }
    if (name === "shell_then_interior") {
      assert.deepEqual(result.shellLock.partIds.toSorted(), ["canopy", "plinth", "walls"]);
      assert.ok(result.ownerIds.includes("workbench"));
    }
    if (imported) {
      assert.equal(driven.result.state.run.shellSource, "imported_shell");
      assert.deepEqual(result.entity, [10, 0, 0, 0]);
      assert.deepEqual(result.ownerIds, ["workbench"]);
    }
    if (authored) {
      const [failed, retested] = inspections;
      const repair = { nodeId: custom["review.finish"], action: "rerun", input: { partIds: ["wayfinding-sign"] } };
      assert.deepEqual(failed.progress, repair);
      const sent = driven.writes.find(({ action }) => action === "rerun");
      assert.deepEqual({ nodeId: sent.nodeId, action: sent.action, input: sent.input }, repair);
      assert.deepEqual(driven.writes.filter(({ action, nodeId }) => action === "execute" && nodeId === custom["build.whole"])
        .map(({ input }) => input.jobs.map(({ partId }) => partId)), [["plinth", "walls", "canopy", "wayfinding-sign"], ["wayfinding-sign"]]);
      assert.equal(driven.requests.filter(nodeId => nodeId === custom["review.finish"]).length, 2);
      assert.ok(failed.report.issues.some(issue => issue.rule === "floating_clusters" && issue.severity === "error"));
      assert.ok(retested.report.issues.every(issue => issue.severity !== "error"));
      assert.notEqual(failed.candidate.candidateId, retested.candidate.candidateId);
      const unaffected = candidate => candidate.ownership.filter(({ partId }) => partId !== "wayfinding-sign");
      assert.deepEqual(unaffected(failed.candidate), unaffected(retested.candidate));
      assert.equal(final.size.width, 9);
      assert.ok(final.blocks.some(({ x, y, z }) => x === 8 && y === 0 && z === 7));
      assert.ok(final.blocks.every(({ x, y, z }) => x !== 8 || y !== 3 || z !== 7));
    }

    const cold = await openPage(context);
    const reopened = await cold.evaluate(async ({ caller, rollbackNode }) => {
      await reload();
      const driven = await driveWorkflow({ caller }), project = read();
      if (!rollbackNode) return { driven, project };
      const request = await args(rollbackNode, "rollback", {});
      const rollback = await invoke("workflow.step", request, "user");
      const replay = await invoke("workflow.step", request, "user");
      return { driven, project, rollback, replay, after: read(), scene: scene() };
    }, { caller, rollbackNode: authored ? custom["review.finish"] : undefined });
    assert.equal(reopened.driven.result.reason, "completed");
    assert.deepEqual(reopened.driven.writes, []);
    assert.deepEqual(reopened.driven.requests, []);
    assert.deepEqual(reopened.project, final);
    if (authored) {
      assert.deepEqual(reopened.replay, reopened.rollback);
      assert.equal(reopened.after.timeline.position, final.timeline.position + 1);
      assert.equal(reopened.after.revision, final.revision + 1);
      assert.deepEqual(reopened.after.blocks, []);
      assert.deepEqual(reopened.scene.ownership, []);
      assert.equal(reopened.scene.macro.guides[0].guideId, "pavilion");
      assert.deepEqual(reopened.after.size, final.size);
    }
  });
}
