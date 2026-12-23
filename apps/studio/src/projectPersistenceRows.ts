import type { SceneBlock } from "../../../packages/core/src/index.ts";
import type { WorkflowArtifact, WorkflowCandidate, WorkflowNodeId, WorkflowRun } from "../../../packages/core/src/workflow.ts";
import type { StoredAgentReceipt } from "./projectStore/agentWrites.ts";
import type { StoredWorkflowReceipt, StoredWorkflowRun } from "./workflowRunState.ts";
import { workflowStores } from "./projectIdb.ts";
import { toProjectJson, type ProjectSideWrite } from "./projectPersistenceProtocol.ts";
import { byteView, hashToBytes, recordRef, sameRecordRef, type RecordRef } from "../../../packages/project-file/src/v6Records.ts";
import { V6_SIDE_CHUNK_BYTES } from "../../../packages/project-file/src/v6SideRecords.ts";
import { fromBase64, toBase64 } from "./nativeBridge.ts";
import { hasFields, openCandidateRecord } from "./projectStore/records.ts";
import { candidateEntityBudget, candidateObject, ownCandidateData } from "./projectStore/workflowCandidateCodec.ts";
import {
  candidateBindings, candidateBodyLimit, candidateTableLimit, chargeCandidatePayload, restoreCandidateBindings, type OpenCandidate,
} from "./projectStore/workflowCandidatePayloads.ts";
import { ownershipBudget, readOwnershipHeader, type OwnershipBudget } from "./projectStore/workflowOwnershipCodec.ts";

type DomainValues = {
  agentReceipts: StoredAgentReceipt;
  workflowRuns: StoredWorkflowRun;
  workflowReceipts: StoredWorkflowReceipt;
  workflowArchives: StoredWorkflowRun;
};
export type ProjectDomainWrite = { [K in keyof DomainValues]: { store: K; id: string; value: DomainValues[K] } }[keyof DomainValues];

/** Convert a domain row to the project commit wire representation. */
export function encodeProjectSideWrite({ store, id, value }: ProjectDomainWrite): ProjectSideWrite {
  const row = "run" in value ? { ...value, run: mapCandidateEntities(value.run, bytes => Array.from(bytes)) } : value;
  return { store, id, value: toProjectJson(row) };
}

type RunWithEntities<Bytes> = Omit<WorkflowRun, "artifacts"> & {
  artifacts: Partial<Record<WorkflowNodeId,
    Exclude<WorkflowArtifact, { candidate: unknown }> | {
      nodeId: WorkflowNodeId;
      candidate: Omit<WorkflowCandidate, "changes"> & { changes: (Omit<SceneBlock, "entity"> & { entity?: Bytes })[] };
    }>>;
};

function mapCandidateEntities<From, To>(run: RunWithEntities<From>, convert: (bytes: From) => To): RunWithEntities<To> {
  if (!run.artifacts) return run as RunWithEntities<To>;
  const artifacts: RunWithEntities<To>["artifacts"] = {};
  for (const nodeId of Object.keys(run.artifacts) as WorkflowNodeId[]) {
    const saved = run.artifacts[nodeId];
    if (!saved) continue;
    if ("candidate" in saved) {
      const { candidate } = saved;
      artifacts[nodeId] = {
        ...saved,
        candidate: { ...candidate, changes: candidate.changes.map(block => {
          if (block.entity === undefined) return block as Omit<SceneBlock, "entity">;
          return { ...block, entity: convert(block.entity) };
        }) },
      };
    } else artifacts[nodeId] = saved;
  }
  return { ...run, artifacts };
}

export function isWorkflowRunStore(store: string): store is typeof workflowStores[number] {
  return workflowStores.some(name => name === store);
}

export function decodePersistenceRow(store: string, value: unknown) {
  if (isWorkflowRunStore(store)) {
    const row = value as Omit<StoredWorkflowRun | StoredWorkflowReceipt, "run"> & { run: RunWithEntities<number[]> };
    return { ...row, run: mapCandidateEntities(row.run, (bytes) => Uint8Array.from(bytes)) };
  }
  return value;
}

type CandidateTransferCache = Map<string, Awaited<ReturnType<typeof openCandidateRecord>>>;
const tableHeader = 48;
const hashBytes = 32;

function invalidTransfer(): never { throw new Error("Invalid desktop workflow candidate transfer"); }

function wireBytes(value: unknown, expected: number) {
  if (typeof value !== "string" || value.length !== Math.ceil(expected / 3) * 4) invalidTransfer();
  const bytes = fromBase64(value);
  if (bytes.length !== expected || toBase64(bytes) !== value) invalidTransfer();
  return bytes;
}

async function readWirePayload(ref: RecordRef, binding: ReturnType<typeof candidateBindings>[number], payload: unknown,
  budget: OwnershipBudget, signal?: AbortSignal) {
  if (!hasFields(payload, ["root", "chunks"]) || !Array.isArray(payload.chunks)) invalidTransfer();
  const raw = wireBytes(payload.root, ref.rawBytes);
  if (!sameRecordRef(ref, recordRef(10, raw))) invalidTransfer();
  const length = byteView(raw).getBigUint64(8, true);
  const size = Number(length);
  const chunks = Math.ceil(size / V6_SIDE_CHUNK_BYTES);
  if (length > BigInt(candidateBodyLimit(binding.codec, budget)) || chunks !== payload.chunks.length ||
      raw.length !== tableHeader + chunks * hashBytes) invalidTransfer();
  const records = new Map([[ref.hash, { ref, raw }]]);
  for (const [index, item] of payload.chunks.entries()) {
    signal?.throwIfAborted();
    const shard = wireBytes(item, Math.min(V6_SIDE_CHUNK_BYTES, size - index * V6_SIDE_CHUNK_BYTES));
    const address = recordRef(8, shard);
    const offset = tableHeader + index * hashBytes;
    if (!hashToBytes(address.hash).every((byte, i) => byte === raw[offset + i])) invalidTransfer();
    if (index === 0 && binding.codec === "ownership-v1" && readOwnershipHeader(shard, size, binding.count).cost > budget.remaining) {
      invalidTransfer();
    }
    records.set(address.hash, { ref: address, raw: shard });
  }
  return openCandidateRecord(ref, binding, async requested => {
    const record = records.get(requested.hash);
    if (!record || !sameRecordRef(record.ref, requested)) invalidTransfer();
    return record.raw;
  }, budget, signal);
}

function transferRef({ bytes, codec }: ReturnType<typeof candidateBindings>[number]) {
  if (!hasFields(bytes, ["type", "hash", "rawBytes"]) || bytes.type !== 10 || typeof bytes.hash !== "string" ||
      !/^[0-9a-f]{64}$/u.test(bytes.hash) || typeof bytes.rawBytes !== "number" || !Number.isSafeInteger(bytes.rawBytes) ||
      bytes.rawBytes < tableHeader || bytes.rawBytes > candidateTableLimit(codec)) invalidTransfer();
  return { type: bytes.type, hash: bytes.hash, rawBytes: bytes.rawBytes };
}

export function isCandidateTransfer(value: unknown) {
  return candidateObject(value) && Object.hasOwn(value, "candidateSide");
}

/** Transfer markers are distinct from the persisted row and can never select an out-of-scope record. */
export async function decodeCandidateTransfer(value: unknown, cache: CandidateTransferCache, signal?: AbortSignal) {
  if (!hasFields(value, ["candidateSide", "row", "payloads"]) || value.candidateSide !== 2 ||
      !candidateObject(value.row) || !candidateObject(value.payloads)) invalidTransfer();
  const { row, payloads } = value;
  const pending = new Set(Object.keys(payloads));
  const charge = candidateEntityBudget();
  const budget = ownershipBudget();
  const bindings = candidateBindings(row, row.run, signal);
  const opened = new Map<unknown, OpenCandidate>();
  const received: CandidateTransferCache = new Map();
  const requests = bindings.map(binding => ({ binding, ref: transferRef(binding) }));
  for (const { binding, ref } of requests) {
    const { codec, count, descriptor } = binding;
    let saved = received.get(ref.hash) ?? cache.get(ref.hash);
    if (saved) {
      if (!sameRecordRef(saved.ref, ref) || saved.payload.codec !== codec || saved.payload.count !== count) invalidTransfer();
      chargeCandidatePayload(saved.payload, charge, budget);
    } else {
      if (!pending.delete(ref.hash) || ref.rawBytes > candidateTableLimit(codec, budget)) invalidTransfer();
      saved = await readWirePayload(ref, binding, ownCandidateData(payloads, ref.hash), budget, signal);
      chargeCandidatePayload(saved.payload, charge, budget, true);
      received.set(ref.hash, saved);
    }
    opened.set(descriptor, saved.payload);
  }
  if (!opened.size || pending.size) invalidTransfer();
  restoreCandidateBindings(bindings, opened, signal);
  for (const [hash, saved] of received) cache.set(hash, saved);
  return row;
}
