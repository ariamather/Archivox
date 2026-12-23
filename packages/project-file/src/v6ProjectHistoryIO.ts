import type { HistoryStep, WorkflowStateRef } from "../../core/src/historySteps.ts";
import {
  createPageReader, createPageReaderSync, writeOrderedPageDirectory, writeOrderedPageDirectorySync, writePage, writePageSync,
  type DecodedPage, type InternPageRecord, type LocalPage, type PageDirectoryEntry,
} from "./pageCodec.ts";
import {
  iterateV6HistorySteps, iterateV6HistoryStepsSync, readV6HistoryCheckpoint, readV6HistoryCheckpointSync,
  type V6HistoryBranch, type V6HistoryCheckpoint, type V6HistoryReadOptions,
} from "./v6History.ts";
import type { Hash, RecordRef } from "./v6Records.ts";
import {
  readV6SideJson, readV6SideJsonSync, readV6SideRefs, readV6SideRefsSync, writeV6SideJson, writeV6SideJsonSync,
  writeV6SideRefs, writeV6SideRefsSync, type V6SideOptions, type V6SideRefOptions,
} from "./v6SideRecords.ts";
import { readWorkflowIndex, readWorkflowIndexSync, type WorkflowRecordLookupSync } from "./v6Workflow.ts";

// Share replay and framing while the streaming driver pulls records and shards incrementally.
export type Result<T> = T | Promise<T>;
export type Operation<T> = Generator<Promise<unknown>, T, unknown>;
export type Rows<T> = Generator<Promise<unknown> | { row: T }, void, unknown>;
export type RecordRows<T> = Generator<T, void, undefined> | AsyncGenerator<T, void, undefined>;

function isPromise<T>(value: Result<T>): value is Promise<T> {
  return typeof (value as Promise<T> | null | undefined)?.then === "function";
}

export function mapResult<T, U>(value: Result<T>, map: (value: T) => U): Result<U> {
  return isPromise(value) ? Promise.resolve(value).then(map) : map(value);
}

function synchronous<T>(value: Result<T>): T {
  if (isPromise(value)) throw new TypeError("Expected synchronous v6 project history access");
  return value;
}

export function* waitFor<T>(value: Result<T>): Operation<T> {
  return isPromise(value) ? (yield Promise.resolve(value)) as T : value;
}

export function runSync<T>(operation: Operation<T>): T {
  const result = operation.next();
  if (!result.done) throw new TypeError("Expected synchronous v6 project history operation");
  return result.value;
}

async function resume<Y, T>(operation: Generator<Y, T, unknown>, pending: Promise<unknown>) {
  let reply: unknown;
  try {
    reply = await pending;
  } catch (error) {
    return operation.throw(error);
  }
  return operation.next(reply);
}

export async function runAsync<T>(operation: Operation<T>): Promise<T> {
  let result = operation.next();
  while (!result.done) result = await resume(operation, result.value);
  return result.value;
}

async function* asyncRows<T>(rows: Rows<T>): AsyncGenerator<T, void, undefined> {
  try {
    let result = rows.next();
    while (!result.done) {
      if (result.value instanceof Promise) result = await resume(rows, result.value);
      else {
        yield result.value.row;
        result = rows.next();
      }
    }
  } finally {
    rows.return();
  }
}

function* syncRows<T>(rows: Rows<T>): Generator<T, void, undefined> {
  try {
    let result = rows.next();
    while (!result.done) {
      if (result.value instanceof Promise) throw new TypeError("Expected synchronous v6 project history rows");
      yield result.value.row;
      result = rows.next();
    }
  } finally {
    rows.return();
  }
}

export function* scanRows<T>(rows: RecordRows<T>, visit: (row: T) => Operation<void>): Operation<void> {
  let done = false;
  try {
    for (;;) {
      const next = yield* waitFor(rows.next());
      if (next.done) {
        done = true;
        return;
      }
      yield* visit(next.value);
    }
  } finally {
    if (!done) yield* waitFor(rows.return());
  }
}

export type ReadRecord = (ref: RecordRef) => Result<Uint8Array>;
export type LookupRecord = (hash: Hash) => Result<ReturnType<WorkflowRecordLookupSync>>;
type ReadWorkflow = (hash: Hash) => Result<WorkflowStateRef>;

export interface ReadCodecs {
  refs(root: RecordRef, read: ReadRecord, options: V6SideRefOptions): RecordRows<RecordRef>;
  json(root: RecordRef, read: ReadRecord, options: V6SideOptions): Result<unknown>;
  pages(read: ReadRecord, options: V6HistoryReadOptions): {
    readDirectory(root: RecordRef): RecordRows<PageDirectoryEntry>;
    readPage(ref: RecordRef): Result<DecodedPage>;
  };
  workflow(hash: Hash, lookup: LookupRecord): Result<WorkflowStateRef>;
  checkpoint(ref: RecordRef, read: ReadRecord, workflow: ReadWorkflow, options: V6HistoryReadOptions): Result<V6HistoryCheckpoint>;
  steps(branch: V6HistoryBranch, refs: RecordRows<RecordRef>, read: ReadRecord, workflow: ReadWorkflow,
    options: V6HistoryReadOptions): RecordRows<HistoryStep>;
}

export const asyncReads: ReadCodecs = {
  refs: (root, read, options) => readV6SideRefs(root, async ref => read(ref), options),
  json: (root, read, options) => readV6SideJson(root, async ref => read(ref), options),
  pages: (read, options) => createPageReader(read, options.maxExpandedBytes, options),
  workflow: (hash, lookup) => readWorkflowIndex(hash, async key => lookup(key)),
  checkpoint: (ref, read, workflow, options) => readV6HistoryCheckpoint(ref, async key => read(key), async hash => workflow(hash), options),
  steps: (branch, refs, read, workflow, options) => iterateV6HistorySteps(branch, refs, async ref => read(ref), async hash => workflow(hash), options),
};

export const syncReads: ReadCodecs = {
  refs: (root, read, options) => readV6SideRefsSync(root, ref => synchronous(read(ref)), options),
  json: (root, read, options) => readV6SideJsonSync(root, ref => synchronous(read(ref)), options),
  pages: (read, options) => createPageReaderSync(ref => synchronous(read(ref)), options.maxExpandedBytes, options),
  workflow: (hash, lookup) => readWorkflowIndexSync(hash, key => synchronous(lookup(key))),
  checkpoint: (ref, read, workflow, options) => readV6HistoryCheckpointSync(ref, key => synchronous(read(key)), hash => synchronous(workflow(hash)), options),
  steps(branch, refs, read, workflow, options) {
    if (!(Symbol.iterator in refs)) throw new TypeError("Expected synchronous v6 project history rows");
    return iterateV6HistoryStepsSync(branch, refs, ref => synchronous(read(ref)), hash => synchronous(workflow(hash)), options);
  },
};

export interface WriteCodecs {
  json(value: unknown, options: V6SideOptions): Result<RecordRef>;
  refs(rows: Rows<RecordRef>, options: V6SideRefOptions): Result<RecordRef>;
  page(value: LocalPage, options: V6HistoryReadOptions): Result<RecordRef | null>;
  directory(rows: Rows<PageDirectoryEntry>, count: number): Result<RecordRef>;
}

export function asyncWrites(intern: InternPageRecord): WriteCodecs {
  return {
    json: (value, options) => writeV6SideJson(value, intern, options),
    refs: (rows, options) => writeV6SideRefs(asyncRows(rows), intern, options),
    page: (value, options) => writePage(value, intern, options),
    directory: (rows, count) => writeOrderedPageDirectory(asyncRows(rows), count, intern),
  };
}

export function syncWrites(intern: InternPageRecord): WriteCodecs {
  const write = (type: number, raw: Uint8Array) => synchronous(intern(type, raw));
  return {
    json: (value, options) => writeV6SideJsonSync(value, write, options),
    refs: (rows, options) => writeV6SideRefsSync(syncRows(rows), write, options),
    page: (value, options) => writePageSync(value, write, options),
    directory: (rows, count) => writeOrderedPageDirectorySync(syncRows(rows), count, write),
  };
}
