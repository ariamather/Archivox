import { readWorkflowGraph } from "../../../../packages/core/src/workflowGraph.ts";
import { workflowCurrentInstance } from "../../../../packages/core/src/workflowRunProjection.ts";
import {
  readV6ProjectAssets, writeV6ProjectAssets, type V6ProjectAttachment, type V6ProjectJsonObject,
} from "../../../../packages/project-file/src/v6ProjectAssets.ts";
import type { V6ProjectManifest } from "../../../../packages/project-file/src/v6Manifest.ts";
import { sha256Hex, type RecordRef, type RecordReader } from "../../../../packages/project-file/src/v6Records.ts";
import { inspectV6SideBytesHeader, readV6SideJson, readV6SideRefs, type InternSideRecord }
  from "../../../../packages/project-file/src/v6SideRecords.ts";
import { decodePersistenceRow } from "../projectPersistenceRows.ts";
import { toProjectJson } from "../projectPersistenceProtocol.ts";
import { checkedRecordRef, hasFields } from "../projectStore/records.ts";
import { candidateEntityBudget, candidateObject, encodeCandidateChanges, materializeCandidateBytes } from "../projectStore/workflowCandidateCodec.ts";
import {
  assertCandidateMarkers, candidateBindings, candidateBodyLimit, chargeCandidatePayload, openCandidatePayloadSource,
  projectWorkflowCandidatePayloads, restoreCandidateBindings, type CandidateCodec, type OpenCandidate,
} from "../projectStore/workflowCandidatePayloads.ts";
import { encodeCandidateOwnership, ownershipBudget, ownershipHeaderBytes, readOwnershipHeader } from "../projectStore/workflowOwnershipCodec.ts";
import type { ExecutionRow } from "../workflowExecutionStorage.ts";

const kind = "site.workflow@2";
const legacyKind = "site.workflow@1";

// A portable run has no live attempt, guidance receipt, Unit permit or pending construction.
// Preserve committed artifacts for later stages and restart interrupted work at its producer.
function resumable(source: ExecutionRow): ExecutionRow {
  const { execution, guidanceBindings, ...row } = source;
  const run = { ...row.run, artifacts: { ...row.run.artifacts }, nodes: { ...row.run.nodes } };
  const { attempt, unitCandidates, accepted, ...progress } = execution ?? {};
  const approved = Object.entries(accepted ?? {}).flatMap(([gate, receipt]) =>
    receipt && run.nodes[gate]?.status === "succeeded" ? [[gate, receipt] as const] : []);
  const committed = new Set(approved.map(([, receipt]) => receipt.candidateId));
  for (const [id, state] of Object.entries(run.nodes)) {
    const artifact = run.artifacts[id];
    const candidate = artifact && ("candidate" in artifact ? artifact.candidate : "report" in artifact ? artifact.report : undefined);
    if (state.status === "running" || state.status === "awaiting_review" || candidate && !committed.has(candidate.candidateId)) {
      delete run.artifacts[id];
      const { inputHash, ...ready } = state;
      run.nodes[id] = { ...ready, status: "ready" };
    }
  }
  delete run.shellDiffApproval;
  run.currentInstance = workflowCurrentInstance(run);
  return { ...row, run, ...(execution && { execution: { ...progress, generation: execution.generation, ...(accepted && { accepted: Object.fromEntries(approved) }) } }) };
}

function unitBlobs(signal?: AbortSignal) {
  const blobs = new Map<string, V6ProjectAttachment<Uint8Array>>();
  const charge = candidateEntityBudget();
  const budget = ownershipBudget();
  return { blobs, project(codec: CandidateCodec, value: unknown) {
    const captured = codec === "changes-v1" ? encodeCandidateChanges(value, charge, signal) : encodeCandidateOwnership(value, budget, signal);
    const bytes = materializeCandidateBytes(captured, signal);
    const id = sha256Hex(bytes);
    if (!blobs.has(id)) blobs.set(id, { id, bytes });
    return { codec, count: captured.count, bytes: { id, length: bytes.length } };
  } };
}

type Binding = Pick<V6ProjectManifest,"sourceProjectId" | "sourceRevision" | "currentRoot" | "size">;
export async function pinUnitRun(binding: Binding, source: ExecutionRow, intern: InternSideRecord, signal?: AbortSignal) {
  const { sourceProjectId: projectId, sourceRevision: revision, currentRoot, size } = binding;
  if (source.archived || source.id !== projectId || source.run.projectId !== projectId) throw new Error("Invalid Unit workflow owner");
  const { runId: id, runVersion } = source.run;
  const retained = resumable(source);
  const payloads = unitBlobs(signal);
  const run = projectWorkflowCandidatePayloads(retained.run, payloads.project, signal);
  const row = toProjectJson({ ...retained, run }) as V6ProjectJsonObject;
  candidateBindings(row, row.run, signal);
  return (await writeV6ProjectAssets({ mode: "full", size, workflowRun: { id,
    originalBinding: { projectId, revision, root: currentRoot.hash, runVersion }, data: { kind, row },
    ...(payloads.blobs.size && { blobs: payloads.blobs.values() }) } }, intern, { signal })).workflowRun!;
}

function unitCandidateFields(row: unknown, signal?: AbortSignal) {
  const fields = candidateBindings(row, (row as ExecutionRow)?.run, signal).map(binding => {
    const { bytes, codec } = binding;
    if (!hasFields(bytes, ["id", "length"]) || typeof bytes.id !== "string" || !/^[0-9a-f]{64}$/u.test(bytes.id) ||
        typeof bytes.length !== "number" || !Number.isSafeInteger(bytes.length) || bytes.length < 20 ||
        bytes.length > candidateBodyLimit(codec)) throw new Error("Invalid Unit candidate blob descriptor");
    return { ...binding, id: bytes.id, length: bytes.length };
  });
  const requests = new Map<string, typeof fields[number]>();
  for (const field of fields) {
    const prior = requests.get(field.id);
    if (prior && (prior.codec !== field.codec || prior.count !== field.count || prior.length !== field.length)) {
      throw new Error("Mismatched Unit candidate blob descriptor");
    }
    requests.set(field.id, field);
  }
  return { fields, requests };
}

/** The project asset verifier walks full bodies. Bind and meter the Unit's declarations before that walk. */
async function checkUnitBlobHeaders(root: RecordRef, read: RecordReader, signal?: AbortSignal) {
  const archive = await readV6SideJson(root, read, { signal });
  if (!hasFields(archive, ["kind", "value"]) || archive.kind !== "project.workflowRun@1" ||
      !hasFields(archive.value, ["id", "originalBinding", "data"], ["approvalBindings", "blobs"])) return;
  const { data, blobs } = archive.value;
  if (!candidateObject(data) || data.kind !== kind) return;
  const { fields, requests } = unitCandidateFields(data.row, signal);
  const headers = new Map<string, Uint8Array>();
  if (blobs !== undefined) {
    const list = checkedRecordRef(blobs, 9);
    for await (const ref of readV6SideRefs(list, read, { signal, expectedType: 10, maxRefs: requests.size + 1 })) {
      const item = await readV6SideJson(ref, read, { signal });
      if (!hasFields(item, ["kind", "value"]) || item.kind !== "project.workflowBlobs.item@1" ||
          !hasFields(item.value, ["id", "bytes"], ["name", "mediaType"]) || typeof item.value.id !== "string") {
        throw new Error("Invalid Unit candidate blob binding");
      }
      const field = requests.get(item.value.id);
      if (!field || headers.has(field.id)) throw new Error("Invalid Unit candidate blob binding");
      const byteRef = checkedRecordRef(item.value.bytes, 10);
      const header = await inspectV6SideBytesHeader(byteRef, read, field.codec === "ownership-v1" ? ownershipHeaderBytes : 0,
        { signal, maxExpandedBytes: BigInt(field.length) });
      if (header.length !== field.length || header.sha256 !== field.id) throw new Error("Invalid Unit candidate blob digest or length");
      headers.set(field.id, header.prefix);
    }
  }
  if (headers.size !== requests.size) throw new Error("Missing Unit candidate blob");
  const budget = ownershipBudget();
  for (const field of fields) {
    signal?.throwIfAborted();
    if (field.codec === "ownership-v1") readOwnershipHeader(headers.get(field.id)!, field.length, field.count, budget);
  }
}

async function restoreUnitCandidates(row: ExecutionRow, blobs: AsyncIterable<V6ProjectAttachment> | Iterable<V6ProjectAttachment> | undefined,
  signal?: AbortSignal) {
  const { fields, requests } = unitCandidateFields(row, signal);
  const available = new Map<string, Exclude<V6ProjectAttachment["bytes"], Uint8Array>>();
  for await (const blob of blobs ?? []) {
    signal?.throwIfAborted();
    const field = requests.get(blob.id);
    const source = blob.bytes;
    if (!field || available.has(blob.id) || source instanceof Uint8Array || source.length !== BigInt(field.length)) {
      throw new Error("Invalid Unit candidate blob binding");
    }
    available.set(blob.id, source);
  }
  const opened = new Map<unknown, OpenCandidate>(), cache = new Map<string, OpenCandidate>();
  const charge = candidateEntityBudget(), budget = ownershipBudget();
  for (const field of fields) {
    const source = available.get(field.id);
    if (!source) throw new Error("Missing Unit candidate blob");
    let payload = cache.get(field.id);
    if (payload) chargeCandidatePayload(payload, charge, budget);
    else {
      if (!("sha256" in source) || source.sha256 !== field.id) throw new Error("Invalid Unit candidate blob digest");
      payload = await openCandidatePayloadSource(source, field, budget, signal);
      chargeCandidatePayload(payload, charge, budget, true);
      cache.set(field.id, payload);
    }
    opened.set(field.descriptor, payload);
  }
  restoreCandidateBindings(fields, opened, signal);
}

export async function unitRun(project: { manifest: Binding & Pick<V6ProjectManifest, "mode" | "workflowRun">; readRecord: RecordReader }, signal?: AbortSignal) {
  const { mode, size, workflowRun, sourceProjectId, sourceRevision, currentRoot } = project.manifest;
  if (mode !== "full" || !workflowRun) return;
  await checkUnitBlobHeaders(workflowRun, project.readRecord, signal);
  const { workflowRun: item } = await readV6ProjectAssets({ mode,size,workflowRun } as V6ProjectManifest, project.readRecord, { signal });
  if (!item || item.data.kind !== kind && item.data.kind !== legacyKind) return;
  const binding = item.originalBinding;
  const row = item.data.row as unknown as ExecutionRow;
  const { run } = row;
  if (binding.projectId !== sourceProjectId || binding.revision !== sourceRevision || binding.root !== currentRoot.hash ||
      row.id !== sourceProjectId || row.archived || run.projectId !== row.id || run.runId !== item.id ||
      run.schemaVersion !== 2 || run.runVersion !== binding.runVersion || !Number.isSafeInteger(run.runVersion) || run.runVersion < 1) {
    throw new Error("Invalid Unit workflow binding");
  }
  run.graph = readWorkflowGraph(run.graph);
  if (run.graph.instances.length !== Object.keys(run.nodes).length || run.graph.instances.some(({ id }) =>
      run.nodes[id]?.nodeId !== id || !["ready","succeeded","failed","stale"].includes(run.nodes[id].status)) ||
      Object.keys(run.artifacts).some(id => !Object.hasOwn(run.nodes,id))) throw new Error("Invalid Unit workflow graph");
  if (item.data.kind === kind) {
    await restoreUnitCandidates(row, item.blobs, signal);
    return resumable(row);
  }
  assertCandidateMarkers(row, undefined, signal);
  return resumable(decodePersistenceRow("workflowRuns", row) as ExecutionRow);
}

/** Re-key only the imported copy. A stale run must stay stale after generation resets to one. */
export function rebindUnitRun(row: ExecutionRow, projectId: string, sourceRevision: number, generation: number) {
  const copy = structuredClone(resumable(row));
  copy.id = copy.run.projectId = projectId;
  if (copy.execution) copy.execution.generation = copy.execution.generation === sourceRevision ? generation : 0;
  for (const artifact of Object.values(copy.run.artifacts)) {
    if (artifact && "candidate" in artifact) artifact.candidate.projectId = projectId;
    if (artifact && "base" in artifact) {
      artifact.base.projectId = projectId;
      artifact.base.baseGeneration = generation;
    }
  }
  return copy;
}
