import { readPersistenceLookup, type LookupTask } from "./projectPersistenceLookup.ts";
import { commitProjectIdb } from "./projectIdb.ts";
import { prepareCommitBytes, type ProjectDomainWrite } from "./projectPersistenceRows.ts";
import { decodeRecoveryFields } from "./projectReplayGuard.ts";
import { type ProjectCommitInput, type ProjectCreationKey } from "./projectPersistenceProtocol.ts";
import type { PersistenceTrace } from "./project/sessionPerformance.ts";

export type PersistenceTask =
  | { kind: "prepare"; request: ProjectCommitInput; rows?: ProjectDomainWrite[] }
  | { kind: "guards"; encoded: string }
  | LookupTask
  | { kind: "commit"; encoded: string; creation?: ProjectCreationKey };

export async function executePersistenceTask(task: PersistenceTask, trace: PersistenceTrace) {
  if (task.kind === "commit") return commitProjectIdb(task.encoded, task.creation, trace);
  if (task.kind === "guards") return decodeRecoveryFields(task.encoded);
  if (task.kind === "lookup") return readPersistenceLookup(task.query);
  return prepareCommitBytes(task.request, task.rows, trace);
}

self.onmessage = async ({ data: { id, task } }: MessageEvent<{ id: number; task: PersistenceTask }>) => {
  const events: Parameters<PersistenceTrace>[] = [];
  const trace: PersistenceTrace = (phase, { projectId, opId }, start, size, bytes) => {
    events.push([phase, { projectId, opId }, performance.now() - start, size, bytes]);
  };
  let reply;
  try { reply = { value: await executePersistenceTask(task, trace) }; }
  catch (error) { reply = { error: error instanceof Error ? error.message : String(error) }; }
  self.postMessage({ id, ...reply, events, sent: performance.timeOrigin + performance.now() });
};
