import assert from "node:assert/strict";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";

const review = "review.finish", build = "build.whole", plot = "plan.plot";
const jobs = code => ({ jobs: [{ partId: "beam", code }] });
const floating = jobs('voxel.block(2,2,2,"stone")');
const grounded = jobs('voxel.block(2,0,2,"stone")');

function hardReviewGraph() {
  const graph = structuredClone(plannedWholeGraph());
  graph.instances.find(node => node.id === review).config.inspection = { rules: { floating_clusters: "error" } };
  return graph;
}

const offered = ({ run }, id, action) => run.availableCommands.find(command => command.nodeId === id && command.action === action);

function approval(run, verdict, allowedVerdicts, candidateId = run.protocol.candidate.candidateId) {
  assert.ok(offered(run, review, "approve"));
  const contract = run.run.nodeContract.approve;
  assert.deepEqual(contract.allowedVerdicts, allowedVerdicts);
  assert.deepEqual(contract.exampleInput, { verdict, candidateId });
  return contract.exampleInput;
}

function noApproval(run) {
  assert.equal(offered(run, review, "approve"), undefined);
  assert.equal(Object.hasOwn(run.run.nodeContract, "approve"), false);
  assert.equal(Object.hasOwn(run.run.nodes[review].contract, "approve"), false);
}

export { review, build, plot, floating, grounded, hardReviewGraph, offered, approval, noApproval };
