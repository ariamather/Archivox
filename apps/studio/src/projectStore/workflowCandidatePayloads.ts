import { ownershipSpanLimit, validatePartOwnership } from "../../../../packages/core/src/workflowOwnership.ts";
import { maxPlacedBlocks } from "../../../../packages/agent-tools/src/build-limits.ts";
import type { ByteSource } from "../../../../packages/project-file/src/v6Container.ts";
import { MAX_V6_IO_BYTES } from "../../../../packages/project-file/src/v6Records.ts";
import { V6_SIDE_CHUNK_BYTES } from "../../../../packages/project-file/src/v6SideRecords.ts";
import {
  candidateObject, copyCandidateObject, encodeCandidateChanges, maxCandidateBytes, openCandidateChanges, ownCandidateData,
} from "./workflowCandidateCodec.ts";
import {
  encodeCandidateOwnership, maxOwnershipBytes, openCandidateOwnership, ownershipHeaderBytes, readOwnershipHeader, type OwnershipBudget,
} from "./workflowOwnershipCodec.ts";

export type EncodedCandidate = ReturnType<typeof encodeCandidateChanges> | ReturnType<typeof encodeCandidateOwnership>;
export type OpenCandidate = ReturnType<typeof openCandidateChanges> | ReturnType<typeof openCandidateOwnership>;
export type CandidateCodec = OpenCandidate["codec"];
type CandidateField = "changes" | "ownership";
const codecFor = { changes: "changes-v1", ownership: "ownership-v1" } as const;
const text = new TextEncoder();

function invalid(field: string): never { throw new TypeError(`Invalid workflow candidate ${field}`); }

function candidateId(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    !/[\uD800-\uDFFF]/u.test(value) && text.encode(value).length <= 512;
}

function* workflowCandidates(run: unknown, signal?: AbortSignal) {
  if (!candidateObject(run)) invalid("run");
  const artifacts = ownCandidateData(run, "artifacts");
  if (!candidateObject(artifacts)) invalid("artifacts");
  for (const nodeId of Object.keys(artifacts)) {
    signal?.throwIfAborted();
    const artifact = ownCandidateData(artifacts, nodeId);
    if (!candidateId(nodeId) || !candidateObject(artifact) || ownCandidateData(artifact, "nodeId") !== nodeId) invalid("artifact ID");
    if (!Object.hasOwn(artifact, "candidate")) continue;
    const candidate = ownCandidateData(artifact, "candidate");
    if (!candidateObject(candidate) || ownCandidateData(candidate, "projectId") !== ownCandidateData(run, "projectId") ||
        ownCandidateData(candidate, "nodeId") !== nodeId || !candidateId(ownCandidateData(candidate, "candidateId"))) invalid("owner or ID");
    yield { nodeId, artifact, candidate };
  }
}

export function projectWorkflowCandidatePayloads(run: unknown, map: (codec: CandidateCodec, value: unknown) => unknown, signal?: AbortSignal) {
  if (!candidateObject(run)) invalid("run");
  const output = copyCandidateObject(run);
  if (!candidateObject(output.artifacts)) invalid("artifacts");
  const artifacts = copyCandidateObject(output.artifacts);
  output.artifacts = artifacts;
  for (const { nodeId, artifact, candidate } of workflowCandidates(run, signal)) {
    const copy = copyCandidateObject(candidate);
    copy.changes = map(codecFor.changes, ownCandidateData(candidate, "changes"));
    if (copy.ownership !== undefined) {
      if (!Array.isArray(copy.ownership)) invalid("ownership array");
      if (copy.ownership.length) copy.ownership = map(codecFor.ownership, copy.ownership);
    }
    artifacts[nodeId] = { ...copyCandidateObject(artifact), candidate: copy };
  }
  return output;
}

type CandidateDescriptor = Readonly<{ codec: CandidateCodec; count: number; bytes: unknown }>;
type CandidateBinding = { candidate: Record<string, unknown>; field: CandidateField; descriptor: object } & CandidateDescriptor;

function binding(candidate: Record<string, unknown>, field: CandidateField, input: unknown): CandidateBinding {
  const codec = codecFor[field];
  if (!candidateObject(input) || Reflect.ownKeys(input).length !== 3 || ownCandidateData(input, "codec") !== codec) {
    invalid(`${field} descriptor`);
  }
  const count = ownCandidateData(input, "count");
  const max = field === "changes" ? maxPlacedBlocks : ownershipSpanLimit;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > max) invalid(`${field} count`);
  return { candidate, field, descriptor: input, codec, count, bytes: ownCandidateData(input, "bytes") };
}

/** Check only bounded storage metadata, including side fields outside the run. */
export function assertCandidateMarkers(value: unknown, consumed: ReadonlySet<object> = new Set(), signal?: AbortSignal) {
  const pending = new Set(consumed);
  function visit(item: unknown) {
    signal?.throwIfAborted();
    if (!item || typeof item !== "object" || item instanceof Uint8Array) return;
    if (Object.hasOwn(item, "codec")) {
      const codec = ownCandidateData(item, "codec");
      if ((codec === codecFor.changes || codec === codecFor.ownership) && !pending.delete(item)) invalid("reserved descriptor position");
    }
    for (const key of Object.keys(item)) visit(ownCandidateData(item, key));
  }
  visit(value);
}

export function candidateBindings(value: unknown, run: unknown, signal?: AbortSignal) {
  const bindings: CandidateBinding[] = [];
  for (const { candidate } of workflowCandidates(run, signal)) {
    bindings.push(binding(candidate, "changes", ownCandidateData(candidate, "changes")));
    if (!Object.hasOwn(candidate, "ownership")) continue;
    const ownership = ownCandidateData(candidate, "ownership");
    if (Array.isArray(ownership)) {
      if (ownership.length) validatePartOwnership(ownership);
    } else {
      bindings.push(binding(candidate, "ownership", ownership));
    }
  }
  const consumed = new Set<object>(bindings.map(({ descriptor }) => descriptor));
  assertCandidateMarkers(value, consumed, signal);
  return bindings;
}

export function candidateBodyLimit(codec: CandidateCodec, budget?: OwnershipBudget) {
  return codec === "changes-v1" ? maxCandidateBytes : budget?.remaining ?? maxOwnershipBytes;
}

export function candidateTableLimit(codec: CandidateCodec, budget?: OwnershipBudget) {
  return 48 + Math.ceil(candidateBodyLimit(codec, budget) / V6_SIDE_CHUNK_BYTES) * 32;
}

export function openCandidatePayload(bytes: Uint8Array, { codec, count }: CandidateDescriptor, signal?: AbortSignal): OpenCandidate {
  return codec === "changes-v1" ? openCandidateChanges(bytes, count, undefined, signal) : openCandidateOwnership(bytes, count, undefined, signal);
}

export function chargeCandidatePayload(payload: EncodedCandidate | OpenCandidate, chargeEntities: (bytes: number) => void,
  budget: OwnershipBudget, ownershipAlreadyCharged = false) {
  if (payload.codec === "changes-v1") chargeEntities(payload.entityBytes);
  else if (!ownershipAlreadyCharged) budget.charge(payload.cost);
}

export async function openCandidatePayloadSource(source: ByteSource, descriptor: CandidateDescriptor,
  budget: OwnershipBudget, signal?: AbortSignal, ownershipAlreadyCharged = false) {
  signal?.throwIfAborted();
  const length = Number(source.length);
  if (!ownershipAlreadyCharged && source.length > BigInt(candidateBodyLimit(descriptor.codec, budget))) invalid("body length");
  if (descriptor.codec === "ownership-v1" && !ownershipAlreadyCharged) {
    const header = await source.read(0n, Math.min(length, ownershipHeaderBytes));
    readOwnershipHeader(header, length, descriptor.count, budget);
  }
  const bytes = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += MAX_V6_IO_BYTES) {
    signal?.throwIfAborted();
    const expected = Math.min(MAX_V6_IO_BYTES, length - offset);
    const chunk = await source.read(BigInt(offset), expected);
    if (chunk.length !== expected) invalid("body length");
    bytes.set(chunk, offset);
  }
  return openCandidatePayload(bytes, descriptor, signal);
}

export function restoreCandidateBindings(bindings: readonly CandidateBinding[], opened: ReadonlyMap<unknown, OpenCandidate>,
  signal?: AbortSignal) {
  const restored = bindings.map(({ descriptor }) => {
    signal?.throwIfAborted();
    const payload = opened.get(descriptor);
    if (!payload) invalid("missing payload");
    return payload.codec === "changes-v1" ? Array.from(payload.rows()) :
      Array.from(payload.parts(), part => ({ ...part.head, spans: Array.from(part.rows()) }));
  });
  signal?.throwIfAborted();
  for (const [index, { candidate, field }] of bindings.entries()) candidate[field] = restored[index];
}
