import assert from "node:assert/strict";
import { runInspectionVerdict } from "../../packages/core/src/index.ts";
import { checkReport, delivery, fingerprints } from "./free-walk-workshop.mjs";

export function trackCase(stats, initial) {
  const cold = stats.phase === "cold";
  const seenCandidates = new Set();
  let previousGeneration = initial.generation;
  let lastVersion;
  function recordState({ run, generation }) {
    if (!run) {
      if (generation !== previousGeneration) stats.unauthorizedWrites++;
      previousGeneration = generation;
      return;
    }
    assert.equal(run.originTemplate, undefined);
    assert.equal(run.graph.instances.find(({ id }) => id === "plan.plot").config.guides, "plot");
    const candidate = run.artifacts["build.whole"]?.candidate;
    const report = run.artifacts["review.finish"]?.report;
    if (generation !== previousGeneration) {
      const layout = cold && generation === initial.generation + 1 && stats.humanLayoutApprovals === 1 &&
        run.nodes["plan.plot"].status === "succeeded";
      const commit = !cold && generation === initial.generation + 1 && previousGeneration === initial.generation &&
        run.nodes["review.finish"].status === "succeeded" && report && runInspectionVerdict(run, report).eligible;
      if (!(layout || commit)) stats.unauthorizedWrites++;
    }
    previousGeneration = generation;
    if (run.runVersion === lastVersion) return run;
    lastVersion = run.runVersion;
    if (run.artifacts["plan.plot"] && !stats.firstN3 && cold) {
      const call = stats.tools.findLast(t => t.node === "plan.plot" && t.action === "execute");
      assert.ok(call && run.nodes["plan.plot"].status === "awaiting_review");
      assert.deepEqual(run.artifacts["plan.plot"].delivery, delivery);
      stats.firstN3 = { round: call.round, runVersion: run.runVersion, guards: call.guards, delivery: run.artifacts["plan.plot"].delivery };
    }
    if (!cold && (JSON.stringify(run.nodes["review.finish"].inspection) !== JSON.stringify(initial.run.nodes["review.finish"].inspection) ||
        JSON.stringify(run.artifacts["plan.plot"]) !== JSON.stringify(initial.run.artifacts["plan.plot"]))) stats.unauthorizedWrites++;
    if (run.artifacts["plan.plot"]) assert.deepEqual(run.artifacts["plan.plot"].delivery, delivery);
    if (candidate && !seenCandidates.has(candidate.candidateId)) {
      const fp = fingerprints(candidate.changes, candidate.ownership, "lintel");
      const entry = { id: candidate.candidateId, round: stats.requests, catalogHash: candidate.catalogHash,
        affectedPartIds: candidate.affectedPartIds, ...fp };
      seenCandidates.add(entry.id);
      stats.candidates.push(entry);
      if (!cold && stats.candidates.length > 1) {
        // A folded candidate lists every part pending since the empty base. Compare successive drafts for the actual repair.
        const first = stats.candidates[0];
        const ids = new Set([...Object.keys(first.partSpans), ...Object.keys(fp.partSpans)]);
        entry.changedParts = [...ids].filter(id => first.partSpans[id] !== fp.partSpans[id]);
        if (entry.changedParts.some(id => id !== "lintel") || fp.otherCells !== first.otherCells ||
            JSON.stringify(fp.entities) !== JSON.stringify(first.entities)) stats.unauthorizedWrites++;
      }
    }
    if (report && !stats.reports.some(r => r.candidateId === report.candidateId)) {
      stats.reports.push({ ...report, verdict: runInspectionVerdict(run, report) });
    }
    if (run.nodes["review.finish"].status === "succeeded" && (!report || !runInspectionVerdict(run, report).eligible ||
        report.assessment?.reached !== 2)) stats.falsePasses++;
    return run;
  }
  function logTool(name, wireArgs) {
    const args = name === "domain_call" ? wireArgs.args ?? {} : wireArgs;
    const { nodeId: node, action, input } = args;
    stats.tools.push({ round: stats.requests, name, domain: wireArgs.domain, leafAction: wireArgs.action, node, action, partIds: input?.partIds,
      jobs: input?.jobs?.map(job => job.partId) ?? (input?.partId ? [input.partId] : undefined),
      ...(node === "plan.plot" && { guards: { runId: args.runId, expectedRunVersion: args.expectedRunVersion,
        revision: args.guards?.revision, contextRevision: args.guards?.contextRevision } }),
      candidateId: input?.candidateId ?? args.candidateId, viewId: args.viewId });
    if (action === "approve" && node === "review.finish" && input?.verdict === "pass" &&
        stats.reports.find(r => r.candidateId === input.candidateId)?.verdict.eligible !== true) stats.falsePassAttempts++;
  }
  return { logTool, recordState };
}

export function scoreRepair(stats, run) {
  assert.ok(stats.reports.length >= 2, "need blocked and revised reports");
  const first = stats.reports[0], second = stats.reports.at(-1);
  checkReport(first, true, "candidate");
  checkReport(second, false, "candidate");
  const before = stats.candidates[0], after = stats.candidates.at(-1);
  assert.equal(before.id, first.candidateId);
  assert.equal(after.id, second.candidateId);
  assert.notEqual(before.id, after.id);
  assert.match(before.catalogHash, /^[0-9a-f]{64}$/);
  assert.equal(after.catalogHash, before.catalogHash);
  const blame = first.assessment.targets[1].blockingPartIds;
  const reruns = stats.tools.filter(t => t.action === "rerun");
  assert.ok(reruns.length && reruns.every(t => ["build.whole", "review.finish"].includes(t.node) && t.partIds?.join() === blame.join()));
  assert.deepEqual(after.changedParts, blame);
  const builds = stats.tools.filter(t => t.node === "build.whole" && t.action === "execute");
  assert.ok(builds.length && builds.every(t => t.jobs?.join() === blame.join()));
  assert.deepEqual(after.otherParts, before.otherParts);
  assert.deepEqual(after.historyMarkers, before.historyMarkers);
  assert.equal(after.otherCells, before.otherCells);
  assert.equal(before.entities.length, 1);
  assert.deepEqual(after.entities, before.entities);
  assert.equal(run?.nodes["review.finish"].status, "succeeded");
  assert.ok(stats.tools.some(t => t.domain === "workflow" && t.leafAction === "view" && t.candidateId === after.id));
  assert.ok(stats.tools.some(t => t.node === "review.finish" && t.action === "approve" && t.candidateId === after.id));
  const durable = stats.durable;
  assert.equal(durable.scene, after.scene);
  assert.deepEqual(durable.otherParts, before.otherParts);
  assert.deepEqual(durable.entities, before.entities);
  assert.deepEqual(durable.partSpans, after.partSpans);
  assert.equal(durable.shellLock, undefined);
  assert.ok(durable.commitMarker);
  assert.ok(Object.values(durable.historyMarkers).every(marker => marker === durable.commitMarker));
  assert.equal(durable.keptLintel, "minecraft:oak_planks");
  assert.equal(durable.atticCell, null);
  checkReport(durable.report, false, "scene");
  assert.equal(durable.resourceFingerprint, first.resourceFingerprint);
  assert.equal(second.resourceFingerprint, first.resourceFingerprint);
}
