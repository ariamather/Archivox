import { sameRecordRef, type RecordRef } from "../../../../packages/project-file/src/v6Records.ts";
import type { ProjectSideCheck } from "../projectPersistenceProtocol.ts";
import {
  type CompactWorkflowSide, decodeProjectCommit, hasFields, matchesProjectReceipt, restoreCompactWorkflowSide, sameProjectGuard,
} from "./records.ts";
import type { SavedReceipt } from "./idb.ts";
import { projectRecordStores as stores, type RecordWork, type StoredRecord } from "./idbPrimitives.ts";

export const workflowSideReadStores = [stores.receipts, stores.retention, stores.records] as const;
type Binding = Readonly<{ receiptId: string; index: number; anchor: RecordRef }>;
type Retained = { key: string; receiptId: string; purpose: string; anchor: RecordRef; count: number; members: RecordRef[] };
export type CompactWorkflowSnapshot = { row: CompactWorkflowSide; projectId: string; check: ProjectSideCheck; root: RecordRef;
  closure: readonly RecordRef[]; records: ReadonlyMap<string, StoredRecord> };

function invalid(): never { throw new Error("Invalid live workflow side retention"); }

export function captureWorkflowSide(work: RecordWork, row: CompactWorkflowSide, owner: string, input: unknown,
  requests: Map<string, IDBRequest<StoredRecord | undefined>>, done: (value: CompactWorkflowSnapshot) => void) {
  if (!hasFields(input, ["receiptId", "index", "anchor"]) || typeof input.receiptId !== "string" ||
      typeof input.index !== "number" || !Number.isSafeInteger(input.index) || input.index < 0 || input.index >= 16) invalid();
  const { receiptId, index, anchor } = input as Binding;
  const key = JSON.stringify([receiptId, "side", index]);
  const receipt = work.get<SavedReceipt>(stores.receipts, receiptId);
  const retained = work.get<Retained>(stores.retention, key);
  work.after([receipt, retained], () => {
    const saved = receipt.result;
    const record = retained.result;
    if (!saved || !record || saved.id !== receiptId || saved.receipt.id !== receiptId) invalid();
    const control = decodeProjectCommit(saved.control);
    const check = control.sideChecks[index];
    const root = control.sideRefs[index];
    const { run, archived } = row.value;
    const guard = { runId: run.runId, runVersion: run.runVersion, archived };
    if (!check || !root || check.store !== row.store || check.id !== row.id || control.projectId !== owner ||
        !sameProjectGuard(saved.effects?.workflow ?? null, guard) || !matchesProjectReceipt(saved.receipt, control, guard) ||
        !anchor || !sameRecordRef(root, anchor) || record.key !== key || record.receiptId !== receiptId ||
        record.purpose !== "side" || !record.anchor || !sameRecordRef(root, record.anchor) ||
        !Array.isArray(record.members) || record.members.length !== record.count ||
        !record.members[0] || !sameRecordRef(root, record.members[0])) invalid();
    const closure = record.members;
    const seen = new Set<string>();
    const reads = closure.map(ref => {
      if (!hasFields(ref, ["type", "hash", "rawBytes"]) || !/^[0-9a-f]{64}$/u.test(ref.hash) ||
          (ref.type !== 8 && ref.type !== 10) || seen.has(ref.hash)) invalid();
      seen.add(ref.hash);
      const cached = requests.get(ref.hash);
      if (cached) return cached;
      const request = work.get<StoredRecord>(stores.records, ref.hash);
      requests.set(ref.hash, request);
      return request;
    });
    work.after(reads.filter(request => request.readyState === "pending"), () => {
      const records = new Map<string, StoredRecord>();
      for (const [index, request] of reads.entries()) {
        const member = closure[index];
        const raw = request.result;
        if (!raw || !sameRecordRef(member, raw) || !(raw.raw instanceof Uint8Array)) invalid();
        records.set(member.hash, raw);
      }
      done({ row, projectId: owner, check, root, closure, records });
    });
  });
}

export function decodeWorkflowSide(snapshot: CompactWorkflowSnapshot, cache: Parameters<typeof restoreCompactWorkflowSide>[6],
  signal: AbortSignal) {
  const { row, projectId, check, root, closure, records } = snapshot;
  return restoreCompactWorkflowSide(row, check, projectId, root, async ref => {
    const record = records.get(ref.hash);
    if (!record || !sameRecordRef(record, ref)) invalid();
    return record.raw;
  }, closure, cache, signal);
}
