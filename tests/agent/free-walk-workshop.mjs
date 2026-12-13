import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { houseDelivery, houseJobs } from "../studio/workflow-walk-house.mjs";

export const graph = plannedWholeGraph();
export const delivery = houseDelivery;
const storey = (storeyId, y, z, nextFloorBottomY) => ({
  storeyId, floor: { min: { x: 1, y, z }, max: { x: 5, y, z: 9 } }, surfaceY: y + 1, nextFloorBottomY,
});
export const plan = { macro: { front: "-z", storeys: [storey("ground", 0, 2, 3), storey("attic", 3, 8, 7)] }, delivery };
const fixtures = { partId: "workbench", code: [
  'voxel.block(1,1,3,"minecraft:crafting_table");',
  'voxel.template(1,1,2,{state:"create:copycat_panel",cells:{material:{material:"minecraft:oak_planks"}}});',
].join("\n") };
export const repair = { partId: "lintel", code: 'voxel.block(1,1,4,"oak_planks");' };
export const clearJobs = [...houseJobs.filter(job => job.partId !== "lintel").map(({ partId, code }) => ({ partId, code })), fixtures, repair];
export const blockedJobs = [...clearJobs.slice(0, -1), { ...repair, code: repair.code + '\nvoxel.block(4,4,9,"oak_planks");' }];

export function prompt(phase) {
  const task = "用当前带地块导引的工作流做两层木石工坊，一层有工作台和书房，楼梯通往阁楼。取材于本地 Java 1.20.1 和 Create 6.0.8。入口脚格 [2,1,2]，书房 study [4,1,3]，阁楼 attic [4,4,9]。以 walkable 声明这些中文名称和脚格，由用户在 plan.plot 冻结。";
  if (phase === "cold") return task + "从当前空工程开始，等待用户批准规划后，仅生成首个 build.whole 施工候选就停止。";
  return task + "已预置 build.whole 候选。执行 review.finish，查阅首份报告，按阻塞目标的归属只返修被点名的部件，保留该部件原有的非阻塞方格、其余部件和所有实体。复检两个地点，查看该候选图后通过 review.finish 提交。不得更改验收点或策略。";
}

export const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const key = ({ x, y, z }) => [x, y, z].join(",");
const sorted = rows => rows.sort(([a], [b]) => a.localeCompare(b));
export function fingerprints(blocks, owners, blamed) {
  const owned = new Set();
  for (const span of owners.find(row => row.partId === blamed)?.spans ?? []) {
    for (let i = 0; i < span.length; i++) owned.add(key({ ...span.start, x: span.start.x + i }));
  }
  const cells = blocks.filter(b => !["air", "minecraft:air"].includes(b.state));
  const rows = sorted(cells.map(b => [key(b), b.state, b.entity ? sha(Uint8Array.from(b.entity)) : null]));
  return {
    blocks: rows.length, scene: sha(JSON.stringify(rows)),
    otherCells: sha(JSON.stringify(rows.filter(([position]) => !owned.has(position)))),
    entities: rows.filter(row => row[2]),
    partSpans: Object.fromEntries(sorted(owners.map(p => [p.partId, sha(JSON.stringify(p.spans))]))),
    historyMarkers: Object.fromEntries(sorted(owners.map(p => [p.partId, p.historyMarker]))),
    otherParts: Object.fromEntries(sorted(owners.filter(p => p.partId !== blamed).map(({ historyMarker, ...part }) =>
      [part.partId, sha(JSON.stringify(part))]))),
  };
}

export function checkReport(report, blocked, source) {
  assert.equal(report.coverage.complete, true);
  const { assessment, verdict } = report;
  assert.equal(assessment.source, source);
  assert.deepEqual(assessment.entry, delivery.entry);
  assert.deepEqual(assessment.targets.map(({ id, name, feet }) => ({ id, name, feet })), delivery.targets);
  assert.deepEqual(assessment.targets.map(t => t.status), ["reached", blocked ? "blocked" : "reached"]);
  assert.equal(assessment.total, 2);
  assert.equal(assessment.reached, blocked ? 1 : 2);
  assert.deepEqual(assessment.rules.circulation_reachability, { status: "checked", tested: 2, eligible: 2 });
  assert.equal(verdict.eligible, !blocked);
  assert.equal(verdict.walkStatus, blocked ? "blocked" : "passed");
  if (blocked) {
    assert.deepEqual(assessment.targets[1].blockingPartIds, ["lintel"]);
    assert.ok(verdict.reasons.includes("target_blocked"));
  }
}
