import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { rows } from "../../packages/mod-resources/src/create-registry-data.ts";
import { compileWorkflowCandidate } from "../../apps/studio/src/agentProgramsV2.ts";
import { bindWorkflowPalette } from "../../packages/workflow-kernel/src/workflowPalette.ts";
import { starterSemanticPlan, starterMaterials, starterMacro, starterInterior } from "../../apps/studio/src/workflowStarter.ts";
import { starterJobs, starterJobSource } from "../../apps/studio/src/workflowStarterProgram.ts";
import { compileWorkflowBatch } from "../../apps/studio/src/workflowCandidateBatch.ts";
import { inspectWorkflowCandidate } from "../../packages/workflow-kernel/src/workflowInspection.ts";

const size = { width: 22, height: 16, length: 20 };
const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 21, y: 15, z: 19 } };
const compile = request => compileWorkflowCandidate(request);

test("scoped_v2 builds and reopens an inspected Create workshop without losing guides or ownership", async () => {
  const history = new SceneHistory();
  const macro = starterMacro(size);
  const blockCatalog = { "create:shaft": rows["create:shaft"] };
  const palette = await bindWorkflowPalette(starterSemanticPlan("create_workshop"), starterMaterials, blockCatalog);
  const manual = { id: "manual", name: "用户部件", ...bounds };
  history.apply([], [manual]);
  history.applyWorkflow([], { macro, guides: macro.guides, ownership: [] }, { marker: "guides", author: "agent" });
  const request = (nodeId, baseMarker) => ({ engine: "scoped_v2", phase: nodeId === "build.interior" ? "interior" : "exterior", nodeId, baseMarker, seed: 1, palette, projectId: "workshop",
    scope: { blocks: history.blocks(), size, projectBounds: bounds, blockCatalog, writeRange: null },
    scene: history.workflowState(), baseGeneration: history.version });
  async function stage(node, baseMarker) {
    const source = request(node, baseMarker);
    const jobs = starterJobs(source.phase, source.scene, palette).map(job => ({
      guideId: job.guideId, partId: job.partId, ...starterJobSource(job, source.scene),
    }));
    const candidate = await compileWorkflowBatch({ ...source, jobs }, undefined, compile);
    const report = inspectWorkflowCandidate({ candidate, nodeId: node === "build.shell" ? "review.shell" : "review.interior", phase: source.phase,
      repair: { build: node, exterior: "build.shell", layout: "plan.rooms" }, size, blocks: source.scope.blocks, changes: candidate.changes,
      macro, interior: source.scene.interior, palette });
    assert.deepEqual(report.issues.filter(issue => issue.severity === "error" || issue.severity === "unknown"), []);
    assert.ok(report.coverage.complete);
    return { candidate, report };
  }
  const exterior = await stage("build.shell", "guides");
  assert.equal(history.blockCount, 0);
  assert.equal(exterior.report.views.length, 8);
  history.applyWorkflow(exterior.candidate.changes, { ...history.workflowState(), ownership: exterior.candidate.ownership,
    shellLock: { baseMarker: "shell", partIds: exterior.candidate.ownership.map(part => part.partId) } }, { marker: "shell", author: "agent" });
  const interior = starterInterior(history.workflowState(), "create_workshop");
  history.applyWorkflow([], { ...history.workflowState(), interior, guides: [...macro.guides, ...interior.guides] }, { marker: "rooms", author: "agent" });
  const draft = await stage("build.interior", "rooms");
  assert.ok(draft.report.views.some(view => view.kind === "vertical_section" && view.guideId === "drive"));
  assert.ok(draft.report.views.filter(view => view.kind === "interior" && view.fov === 75).length >= 2);
  const final = { ...history.workflowState(), ownership: draft.candidate.ownership };
  history.applyWorkflow(draft.candidate.changes, final, { marker: "checked", author: "agent" });
  const shafts = history.blocks().filter(cell => cell.state.startsWith("create:shaft"));
  assert.ok(shafts.length >= 2 && shafts.every(cell => cell.state === "create:shaft[axis=x,waterlogged=false]"));
  const approvedBlocks = history.blocks();
  const bytes = encodeProjectFile({ sourceProjectId: "workshop", sourceRevision: history.version, title: "工坊", size,
    snapshot: history.exportSnapshot(), assets: [] });
  const restored = SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot);
  assert.deepEqual(restored.blocks(), approvedBlocks);
  assert.deepEqual(restored.workflowState(), history.workflowState());
  assert.equal(restored.parts().some(part => part.id === manual.id), true);
  restored.undo();
  assert.deepEqual(restored.workflowState().ownership, exterior.candidate.ownership);
  restored.redo();
  assert.deepEqual(restored.blocks(), approvedBlocks);
  const before = history.exportSnapshot();
  const unauthorized = [{ partId: "intruder", guideId: "roof", code: "voxel.block(0,0,0,'stone')" }];
  await assert.rejects(compileWorkflowBatch({ ...request("build.interior", "checked"), jobs: unauthorized }, undefined, compile), /本阶段/);
  const corridor = interior.clearances[0].boxes[0].min;
  const obstruction = "voxel.block(" + [corridor.x, corridor.y, corridor.z].join(",") + ",'stone')";
  await assert.rejects(compileWorkflowBatch({ ...request("build.interior", "checked"), jobs: [{ partId: "other", guideId: "ground-room",
    code: obstruction }] }, undefined, compile), /reserved for circulation/);
  assert.deepEqual(history.exportSnapshot(), before);
});

test("scoped_v2 maps all 5184 cells of 1–8 by 1–8 rectangles under the four quarter turns", async () => {
  const size = { width: 36, height: 1, length: 8 };
  const projectBounds = { min: { x: 0, y: 0, z: 0 }, max: { x: 35, y: 0, z: 7 } };
  let count = 0;
  for (let width = 1; width <= 8; width++) for (let depth = 1; depth <= 8; depth++) {
    const scopes = [], expected = new Map();
    for (let turn = 0; turn < 4; turn++) {
      const offset = turn * 9;
      const localWidth = turn % 2 ? depth : width, localDepth = turn % 2 ? width : depth;
      const box = { min: { x: offset, y: 0, z: 0 }, max: { x: offset + width - 1, y: 0, z: depth - 1 } };
      scopes.push("voxel.scope(" + JSON.stringify(box) + ",{rotate:" + turn + "},()=>{");
      for (let u = 0; u < localWidth; u++) for (let v = 0; v < localDepth; v++) {
        const n = u + 8 * v;
        const instrument = ["harp","bass","flute"][Math.floor(n / 25)];
        const state = "minecraft:note_block[instrument=" + instrument + ",note=" + (n % 25) + ",powered=false]";
        scopes.push("voxel.block(" + u + ",0," + v + "," + JSON.stringify(state) + ");");
        const [x,z] = [[u,v],[localDepth-1-v,u],[localWidth-1-u,localDepth-1-v],[v,localWidth-1-u]][turn];
        expected.set([x+offset,z].join(","),state);
      }
      scopes.push("});");
    }
    const candidate = await compileWorkflowCandidate({ code:scopes.join("\n"), nodeId:"build.shell", phase: "exterior", seed:0, engine:"scoped_v2",
      projectId:"rotation", baseMarker:"base", baseGeneration:0, partId:"part", guideId:"guide",
      scene:{guides:[{guideId:"guide",name:"Workshop",kind:"mass",boxes:[projectBounds]}],ownership:[]},
      scope:{size,projectBounds,writeRange:null,blocks:[]} });
    assert.equal(expected.size, 4 * width * depth);
    assert.deepEqual(new Map(candidate.changes.map(cell => [[cell.x,cell.z].join(","),cell.state])),expected);
    count += expected.size;
  }
  assert.equal(count,5184);
});
