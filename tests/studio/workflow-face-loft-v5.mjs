import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { readArchive } from "../../packages/project-file/src/archive.ts";

export function faceLoftHistoryRoundTrip(snapshot, request, candidate, title) {
  const history = SceneHistory.fromSnapshot(snapshot);
  const view = scene => ({ version: scene.version, marker: scene.entryMeta(scene.version)?.marker,
    blocks: scene.blocks(), scene: scene.workflowState() });
  const before = view(history);
  if (!history.applyWorkflow(candidate.changes, { ...request.scene, ownership: candidate.ownership }, { marker: candidate.candidateId })) {
    throw new Error("Expected a recorded shell build.");
  }
  const applied = view(history);
  const bytes = encodeProjectFile({ sourceProjectId: candidate.projectId, sourceRevision: history.revision,
    title, size: request.scope.size, snapshot: history.exportSnapshot(), assets: [] });
  const manifest = JSON.parse(new TextDecoder().decode(readArchive(bytes).get("manifest.json")()));
  const reopened = SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot);
  const saved = view(reopened);
  if (!reopened.undo()) throw new Error("The reopened shell build has no undo step.");
  const undone = view(reopened);
  if (!reopened.redo()) throw new Error("The reopened shell build has no redo step.");
  return { before, applied, saved, undone, redone: view(reopened), formatVersion: manifest.formatVersion, bytes: Array.from(bytes) };
}
