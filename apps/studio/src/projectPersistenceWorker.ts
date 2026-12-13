export { preparedDigest } from "./projectReplayGuard.ts";
import { bindPreparedBytes, decodeRecoveryFields, recoverPreparedBytes, type Recovery } from "./projectReplayGuard.ts";
import { readPersistenceLookup, type PersistenceLookup, type LookupResult, type LookupTask } from "./projectPersistenceLookup.ts";
import { commitProjectIdb } from "./projectIdb.ts";
import { type ProjectCommitInput, type ProjectCommitResult, type ProjectCreationKey } from "./projectPersistenceProtocol.ts";
import { prepareCommitBytes, type ProjectDomainWrite } from "./projectPersistenceRows.ts";
import type { PersistenceTask } from "./projectPersistence.worker.ts";
import { persistenceDuration, tracePersistence, type PersistenceTrace } from "./project/sessionPerformance.ts";

const workerThreshold = 64 * 1024;
type Prepared = { encoded: string };
type Value = Prepared | Recovery | LookupResult<LookupTask["query"]> | ProjectCommitResult;
type Reply = { id: number; sent: number; value: Value; error?: string; events: Parameters<PersistenceTrace>[] };
const pending = new Map<number, { postMs: number; resolve(value: Value): void; reject(reason: Error): void }>();
let worker: Worker | undefined;
let sequence = 0;

function relayWorkerTimings(reply: Reply, postMs = 0) {
  const first = reply.events.at(0);
  if (first?.[0] === "validate") persistenceDuration("commitClone", first[1], postMs);
  for (const event of reply.events) persistenceDuration(...event);
  if (first?.[0] === "encode") persistenceDuration("prepareReturn", first[1], Math.max(0, performance.timeOrigin + performance.now() - reply.sent));
}

function persistenceWorker() {
  if (worker) return worker;
  worker = new Worker(new URL("./projectPersistence.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = ({ data }: MessageEvent<Reply>) => {
    const job = pending.get(data.id);
    relayWorkerTimings(data, job?.postMs);
    pending.delete(data.id);
    if (data.error !== undefined) job?.reject(new Error(data.error));
    else job?.resolve(data.value);
  };
  worker.onerror = worker.onmessageerror = () => {
    worker?.terminate();
    worker = undefined;
    for (const job of pending.values()) job.reject(new Error("Project persistence worker failed."));
    pending.clear();
  };
  return worker;
}

function send(task: PersistenceTask, onPosted?: (duration: number) => void) {
  const target = persistenceWorker();
  const id = ++sequence;
  return new Promise<Value>((resolve, reject) => {
    const job = { resolve, reject, postMs: 0 };
    pending.set(id, job);
    try {
      const start = performance.now();
      target.postMessage({ id, task });
      job.postMs = performance.now() - start;
      onPosted?.(job.postMs);
    } catch (error) {
      pending.delete(id);
      reject(error);
    }
  });
}

export async function preparePersistenceBytes(request: ProjectCommitInput, rows?: ProjectDomainWrite[]): Promise<Prepared> {
  const bytes = typeof Worker === "undefined" ? await prepareCommitBytes(request, rows, tracePersistence)
    : await send({ kind: "prepare", request, rows }, duration => persistenceDuration("clone", request, duration)) as Awaited<ReturnType<typeof prepareCommitBytes>>;
  return bindPreparedBytes({ encoded: bytes.encoded }, bytes);
}

export function commitBrowserProject(encoded: string, creation?: ProjectCreationKey) {
  if (encoded.length >= workerThreshold && typeof Worker !== "undefined") {
    return send({ kind: "commit", encoded, creation }) as Promise<ProjectCommitResult>;
  }
  return commitProjectIdb(encoded, creation, tracePersistence, lookup);
}

const lookup: PersistenceLookup = <T extends LookupTask["query"]>(query: T) =>
  typeof Worker === "undefined" ? readPersistenceLookup(query) : send({ kind: "lookup", query }) as Promise<LookupResult<T>>;

export function readGuardedReceipt(projectId: string, opId: string) {
  return lookup({ kind: "receipt", id: projectId, opId });
}

export async function recoveryFields(write: { encoded: string }) {
  return recoverPreparedBytes(write, encoded => typeof Worker === "undefined" ? decodeRecoveryFields(encoded)
    : send({ kind: "guards", encoded }) as Promise<Recovery>);
}
