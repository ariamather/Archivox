import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspectBuild, structureFingerprint } from "../../../apps/cli/pipeline.mjs";
import { readArchive } from "../../../packages/project-file/src/archive.ts";
import { materializeWorkflowBlocks } from "../../../packages/workflow-kernel/src/workflowCandidateBatch.ts";
import { isIsland, key, overlay, point, toLocal, toWorld } from "./fixtures.mjs";
import { containsXZ, holeAt, roofDesign, stairSweep } from "./oracles.mjs";

const order = (a, b) => a.y - b.y || a.z - b.z || a.x - b.x;
const ordered = blocks => [...blocks].sort(order);
export const sha = bytes => createHash("sha256").update(bytes).digest("hex");
export function candidateInfo(candidate) {
  const { candidateId, changes, ownership, summary, catalogHash } = candidate;
  const encoded = JSON.stringify(candidate, (_, value) => value instanceof Uint8Array ? [...value] : value);
  const under = ownership.flatMap(({ spans }) => spans.map(({ under }) => under));
  const entities = changes.filter(block => block.entity).map(({ x, y, z, entity }) => ({ x, y, z, hash: sha(entity), bytes: entity.length }));
  return { candidateId, changes: changes.length, blockHash: structureFingerprint(changes),
    orderedStateHash: sha(JSON.stringify(changes.map(({ x, y, z, state }) => [x, y, z, state]))),
    affectedPartIds: candidate.affectedPartIds, catalogHash, summary, ownershipRecords: ownership.length,
    spans: ownership.reduce((count, record) => count + record.spans.length, 0), ownershipBytes: Buffer.byteLength(JSON.stringify(ownership)),
    ownershipHash: sha(JSON.stringify(ownership)), underStacksHash: sha(JSON.stringify(under)),
    nonAirUnderStacks: under.filter(layers => layers.some(layer => layer.state !== "minecraft:air")).length,
    entities, bytes: Buffer.byteLength(encoded), serializedHash: sha(encoded), inputHashes: ownership.map(part => part.inputHash) };
}

export function checkCoverage(fixture, frame, request, candidate) {
  const { min, max } = request.scope.projectBounds;
  const existing = new Map(request.scope.blocks.map(block => [key(block), block]));
  const design = isIsland(fixture) ? undefined : roofDesign(fixture);
  let fieldCells = 0, stairCells = 0;
  for (const change of candidate.changes) {
    const { x, y, z } = toLocal(frame, change);
    assert.ok(["x", "y", "z"].every(axis => change[axis] >= min[axis] && change[axis] <= max[axis]), "Outside project bounds");
    assert.notEqual(change.state, "minecraft:air", "The fixture must not carve terrain or existing structures");
    if (key(change) === key(overlay)) continue;
    assert.ok(containsXZ(fixture.rect, x, z), "Outside declared field footprint");
    assert.ok(!holeAt(fixture, x, z), "Inside a protected opening");
    assert.ok(!existing.has(key(change)), "Overwrites a fixture base cell");
    if (fixture.stair && z === fixture.stair.from[2] && y < 6) stairCells++;
    else {
      fieldCells++;
      if (design) {
        const { minimumBacking, skin } = design.get(`${x},${z}`);
        assert.ok(y >= minimumBacking && y <= skin, `Roof write exceeds the authored cap and backing at ${x},${y},${z}`);
      }
    }
  }
  assert.ok(fieldCells > 0);
  if (fixture.stair) assert.ok(stairCells > 0);
  const marker = candidate.changes.find(change => key(change) === key(overlay));
  const span = candidate.ownership.find(part => part.partId === request.partId)?.spans.find(span => key(span.start) === key(overlay));
  assert.ok(marker?.entity?.length > 8, "Actual Worker must produce a nonempty entity payload");
  assert.equal(span?.entityHash, sha(marker.entity));
  assert.ok(span.under.some(layer => layer.partId === "base-detail" && layer.state === "minecraft:smooth_stone"));
  const blocks = materializeWorkflowBlocks(request.scope.blocks, candidate.changes);
  const final = new Map(blocks.map(block => [key(block), block]));
  const holes = fixture.openings.map(({ kind, xz }) => {
    const aboveFloor = block => {
      const { x, y, z } = toLocal(frame, block);
      return y > 0 && containsXZ(xz, x, z);
    };
    const expected = request.scope.blocks.filter(aboveFloor);
    const actual = blocks.filter(aboveFloor);
    assert.deepEqual(ordered(actual), ordered(expected), `Changed protected ${kind} contents`);
    if (kind === "rect") assert.equal(actual.length, 0);
    else assert.ok(actual.some(block => block.entity?.length > 0));
    return { kind, xz, reservedColumns: (xz[2] - xz[0]) * (xz[3] - xz[1]), preservedBlocks: actual.length,
      entityHashes: actual.filter(block => block.entity).map(block => sha(block.entity)) };
  });
  for (const block of request.scope.blocks.filter(block => block.entity)) {
    assert.deepEqual(final.get(key(block)), block, "Original block entity changed");
  }
  return { blocks, holes, fieldCells, stairCells, finalBlockCount: blocks.length, outOfBoundsChanges: 0 };
}

export function compareBackedEnvelope(fixture, frame, full, forms) {
  const skin = new Set([...roofDesign(fixture).values()].map(({ x, z, skin }) => key(toWorld(frame, point(x, skin, z)))));
  const fullByPoint = new Map(full.map(block => [key(block), block]));
  const formsByPoint = new Map(forms.map(block => [key(block), block]));
  assert.deepEqual([...fullByPoint.keys()].sort(), [...formsByPoint.keys()].sort(), "Forms changed the authored block envelope");
  let changed = 0;
  for (const [id, block] of fullByPoint) {
    const next = formsByPoint.get(id);
    if (block.state === next.state) {
      assert.deepEqual(next.entity, block.entity);
      continue;
    }
    assert.ok(skin.has(id), `State changed outside skin: ${id}`);
    assert.match(next.state, /_(stairs|slab)\[/u);
    assert.deepEqual(next.entity, block.entity);
    changed++;
  }
  return { changed, outsideSkinChanges: 0, entityDifferences: 0 };
}

export function verifyArchive(job, input, candidate, restored, blocks) {
  const { request, archive, current, previous } = input;
  assert.deepEqual(ordered(previous.blocks), ordered(job.request.scope.blocks));
  assert.deepEqual(previous.scene, request.scene);
  assert.equal(previous.version, 0);
  assert.equal(current.version, 1);
  assert.equal(current.marker, request.baseMarker);
  assert.deepEqual(ordered(current.blocks), ordered([...previous.blocks, job.baseEdit]));
  assert.deepEqual(restored.undone, current);
  assert.equal(restored.redone.version, 2);
  assert.equal(restored.redone.marker, "program-" + candidate.candidateId);
  assert.deepEqual(restored.initial, restored.redone);
  assert.deepEqual(ordered(restored.redone.blocks), ordered(blocks));
  assert.deepEqual(restored.redone.scene.ownership, candidate.ownership);
  assert.deepEqual(restored.recipes, [{ marker: restored.redone.marker,
    recipe: { code: request.code, seed: request.seed, parts: [] } }]);
  const manifest = bytes => JSON.parse(new TextDecoder().decode(readArchive(bytes).get("manifest.json")()));
  for (const [bytes, version] of [[archive, 1], [restored.archive, 2]]) {
    const metadata = manifest(bytes);
    assert.equal(metadata.formatVersion, 5);
    assert.equal(metadata.sourceRevision, version);
    assert.equal(metadata.sourceProjectId, request.projectId);
  }
  return { version: 5, sourceRevisions: [1, 2], baselineArchiveBytes: archive.length, builtArchiveBytes: restored.archive.length,
    sourceMarker: current.marker, restoredMarker: restored.redone.marker, restoredHash: structureFingerprint(restored.redone.blocks) };
}

export function inspectHimeji(fixture, frame, request, candidate, blocks) {
  const { from, to, exit } = fixture.stair;
  const worldFeet = values => {
    const { x, y, z } = toWorld(frame, point(...values));
    return [x, y, z];
  };
  const delivery = { kind: "walkable", entry: worldFeet(from),
    targets: [["approach", [from[0] + 1, from[1], from[2]]], ["upper-landing", to], ["exit", exit]]
      .map(([id, feet]) => ({ id, name: id, feet: worldFeet(feet) })) };
  const report = inspectBuild({ size: request.scope.size }, blocks, request.scene, candidate, { delivery });
  assert.equal(report.coverage.complete, true, JSON.stringify(report));
  assert.deepEqual(report.assessment?.targets.map(({ id, status }) => [id, status]),
    delivery.targets.map(({ id }) => [id, "reached"]), JSON.stringify(report.issues));
  assert.deepEqual(report.verdict, { eligible: true, reasons: [], walkStatus: "passed" });
  assert.equal(report.counts.stair_headroom, 0);
  assert.equal(report.counts.floating_clusters, 0);
  assert.equal(report.assessment.rules.stair_headroom.status, "checked");
  assert.ok(report.assessment.rules.stair_headroom.tested > 0);
  const sweep = stairSweep(fixture, frame, blocks);
  // The oracle must reject a low ceiling along the assembled flight.
  const blocking = { ...toWorld(frame, point(exit[0] - 1, exit[1] + 1, exit[2])),
    state: "minecraft:stone_slab[type=top,waterlogged=false]" };
  assert.throws(() => stairSweep(fixture, frame, [...blocks, blocking]), /2\.0 swept clearance blocked/u);
  return { delivery, verdict: report.verdict, targets: report.assessment.targets, stairHeadroom: report.assessment.rules.stair_headroom,
    counts: report.counts, coverage: report.coverage, sweep };
}
