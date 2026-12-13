import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { SceneHistory } from "../../packages/core/src/index.ts";

export const { unzipSync, zipSync } = createRequire(new URL("../../packages/project-file/package.json", import.meta.url))("fflate");
export const sha = bytes => hash("sha256", bytes);
export const digest = value => sha(JSON.stringify(value));
export const jsonBytes = value => new TextEncoder().encode(JSON.stringify(value));
export const jsonValue = bytes => JSON.parse(new TextDecoder().decode(bytes));

export async function roundtripOutput(suiteId) {
  const runDir = process.env.VOXEL_VERIFY_RUN_DIR;
  const output = runDir ? join(runDir, suiteId) : process.argv[2];
  assert.ok(output, "Supply an output directory");
  await mkdir(output, { recursive: true });
  return output;
}

export function sceneAtCursor(history) {
  return { blocks: history.blocks(), parts: history.parts(), workflow: history.workflowState() };
}

export function replay(snapshot) {
  const history = SceneHistory.fromSnapshot(snapshot);
  const saved = sceneAtCursor(history);
  const timeline = new Map([[history.version, saved]]);
  function record() {
    const scene = sceneAtCursor(history);
    if (timeline.has(history.version)) assert.deepEqual(scene, timeline.get(history.version));
    else timeline.set(history.version, scene);
  }
  while (history.undo()) record();
  while (history.redo()) record();
  while (history.version > snapshot.cursor) {
    assert.ok(history.undo());
    record();
  }
  assert.deepEqual(sceneAtCursor(history), saved);
  assert.equal(timeline.size, snapshot.edits.length + 1);
  return Array.from(timeline).sort(([left], [right]) => left - right).map(([, scene]) => scene);
}

export function timelineEvidence(positions) {
  return positions.map(({ blocks, parts, workflow }, cursor) => {
    const entities = blocks.filter(block => block.entity).map(block => block.entity);
    return { cursor, blockCount: blocks.length, blocksSha256: digest(blocks),
      partIds: parts.map(part => part.id), partsSha256: digest(parts),
      ownerIds: workflow.ownership.map(owner => owner.partId), workflowSha256: digest(workflow),
      nbtBytes: entities.reduce((sum, entity) => sum + entity.byteLength, 0), nbtSha256: sha(Buffer.concat(entities)) };
  });
}

export function archiveEvidence(bytes) {
  const entries = unzipSync(bytes);
  return { version: jsonValue(entries["manifest.json"]).formatVersion, archiveSha256: sha(bytes),
    entries: Object.fromEntries(Object.keys(entries).sort().map(name => [name, sha(entries[name])])) };
}
