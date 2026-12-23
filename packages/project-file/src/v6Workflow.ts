import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  workflowStateRef, type WorkflowMetadata, type WorkflowPartRef, type WorkflowStateIndex, type WorkflowStateRef,
} from "../../core/src/historySteps.ts";
import type { WorkflowSceneState } from "../../core/src/workflow.ts";
import { guideLimit, integer, label, list, object, readSha256, sameWorkflowValue } from "../../core/src/workflowGeometry.ts";
import { ownershipFields } from "../../core/src/workflowOwnership.ts";
import {
  canonicalJsonBytes, compareBytes, MAX_V6_RECORD_BYTES, parseCanonicalJson, recordRef, sameRecordRef,
  type Hash, type RecordRef,
} from "./v6Records.ts";

export type InternWorkflowRecord = (type: number, raw: Uint8Array) => RecordRef | Promise<RecordRef>;
export type InternWorkflowRecordSync = (type: number, raw: Uint8Array) => RecordRef;
type WorkflowRecord = { header: RecordRef; raw: Uint8Array };
export type WorkflowRecordLookup = (hash: Hash) => Promise<WorkflowRecord>;
export type WorkflowRecordLookupSync = (hash: Hash) => WorkflowRecord;

const SIDE = 10;
const MAX_OWNERSHIP_BYTES = 64 * 1024 ** 2;
// The normalized S1 guide, plan, and lock lists fit within this upper bound even with JSON escapes.
const MAX_METADATA_BYTES = 128 * 1024 ** 2;
const MAX_PARTS = guideLimit * 4;
const utf8 = new TextEncoder();
const INDEX_PREFIX = utf8.encode('WFI1{"externalOrder":');
const INDEX_MAGIC = INDEX_PREFIX.subarray(0, 4);
const METADATA_KEY = utf8.encode(',"metadata":');
const OWNERSHIP_KEY = utf8.encode(',"ownership":');
const INDEX_END = utf8.encode("}");
const PART_MAGIC = utf8.encode("WOP1");
const METADATA_MAGIC = utf8.encode("WFM1");
const ORDINAL_OFFSET = PART_MAGIC.length;
const PART_DIGEST_OFFSET = ORDINAL_OFFSET + 1;
const CHUNK_HEADER_BYTES = PART_DIGEST_OFFSET + 32;
const CHUNK_BODY_BYTES = MAX_V6_RECORD_BYTES - CHUNK_HEADER_BYTES;
const METADATA_HEADER_BYTES = ORDINAL_OFFSET + 1;
const METADATA_BODY_BYTES = MAX_V6_RECORD_BYTES - METADATA_HEADER_BYTES;
const metadataFields = ["guides", "macro", "interiorPlan", "interior", "shellLock", "scopeLock"];
const bodyFields = ["byteLength", "digest", "chunks"];
const spansPrefix = utf8.encode(',"spans":[');
const partEnd = utf8.encode("]}");
const comma = utf8.encode(",");
const empty = new Uint8Array(0);

type BodyDescriptor = Readonly<{ byteLength: number; digest: Hash; chunks: readonly Hash[] }>;
type PartDescriptor = WorkflowStateIndex<Hash>["ownership"][number] & BodyDescriptor;
type WorkflowWrite<T> = Generator<[type: number, raw: Uint8Array], T, RecordRef>;
type WorkflowRead<T> = Generator<[hash: Hash], T, WorkflowRecord>;
type WriterCache = {
  parts: WeakMap<object, PartDescriptor>;
  partsById: ReadonlyMap<string, PartDescriptor>;
  metadata: WeakMap<object, BodyDescriptor | null>;
};

// The codec yields only interner or lookup arguments. Each driver supplies the same response shape.
function runSync<Args extends unknown[], Reply, Result>(steps: Generator<Args, Result, Reply>,
  io: (...args: Args) => Reply): Result {
  let step = steps.next();
  while (!step.done) step = steps.next(io(...step.value));
  return step.value;
}

async function runAsync<Args extends unknown[], Reply, Result>(steps: Generator<Args, Result, Reply>,
  io: (...args: Args) => Reply | Promise<Reply>): Promise<Result> {
  let step = steps.next();
  while (!step.done) step = steps.next(await io(...step.value));
  return step.value;
}

function invalid(field: string): never {
  throw new TypeError(`Invalid v6 workflow ${field}`);
}

function checkBudget(bytes: number): void {
  if (bytes > MAX_OWNERSHIP_BYTES) throw new RangeError("v6 workflow ownership exceeds 64 MiB");
}

function checkOrder<T extends { partId: string }>(parts: readonly T[], externalOrder: readonly string[]): Map<string, number> {
  const ids = new Map<string, number>();
  let previous: Uint8Array | undefined;
  for (let index = 0; index < parts.length; index++) {
    if (!Object.hasOwn(parts, index) || !Object.hasOwn(parts[index], "partId")) invalid("part ID");
    const { partId } = parts[index];
    const key = utf8.encode(label(partId, "workflow part ID"));
    if (previous && compareBytes(previous, key) >= 0) invalid("part ID order or duplicate ID");
    ids.set(partId, ids.size);
    previous = key;
  }
  if (externalOrder.length !== ids.size) invalid("external order permutation");
  const external = new Set<string>();
  for (let index = 0; index < externalOrder.length; index++) {
    const id = externalOrder[index];
    if (!Object.hasOwn(externalOrder, index) || external.has(id) || !ids.has(id)) invalid("external order permutation");
    external.add(id);
  }
  return ids;
}

function checkMetadata(value: unknown): Record<string, unknown> {
  const metadata = object(value, "workflow index metadata", metadataFields);
  list(metadata.guides, "workflow index guides", guideLimit);
  return metadata;
}

// The canonical key order puts spans last. Encode the span array one row at a time.
function* partBytes(part: WorkflowPartRef): Iterable<Uint8Array> {
  object(part, "workflow ownership part", ownershipFields.part);
  if (!Object.hasOwn(part, "spans")) invalid("ownership spans");
  const { spans, ...fields } = part;
  yield canonicalJsonBytes(fields).subarray(0, -1);
  yield spansPrefix;
  for (let index = 0; index < spans.length; index++) {
    if (!Object.hasOwn(spans, index)) invalid("ownership span");
    if (index) yield comma;
    yield canonicalJsonBytes(spans[index]);
  }
  yield partEnd;
}

function* ownershipChunks(bytes: Iterable<Uint8Array>, budget: number): Iterable<Uint8Array> {
  let buffer = empty;
  let used = 0;
  for (const segment of bytes) {
    budget -= segment.length;
    checkBudget(MAX_OWNERSHIP_BYTES - budget);
    for (let offset = 0; offset < segment.length;) {
      const count = Math.min(segment.length - offset, CHUNK_BODY_BYTES - used);
      const end = used + count;
      if (end > buffer.length) {
        const larger = new Uint8Array(Math.min(CHUNK_BODY_BYTES, Math.max(256, end, buffer.length * 2)));
        larger.set(buffer.subarray(0, used));
        buffer = larger;
      }
      buffer.set(segment.subarray(offset, offset + count), used);
      used = end;
      offset += count;
      if (used === CHUNK_BODY_BYTES) {
        yield buffer;
        buffer = empty;
        used = 0;
      }
    }
  }
  if (used) yield buffer.subarray(0, used);
}

function* internSide(raw: Uint8Array, priorHash?: Hash): WorkflowWrite<RecordRef> {
  const ref = recordRef(SIDE, raw);
  if (ref.hash === priorHash) return ref;
  if (!sameRecordRef(ref, yield [SIDE, raw])) invalid("interned record reference");
  return ref;
}

function* writePart(part: WorkflowPartRef, previousBytes: number, priorChunks?: readonly Hash[]): WorkflowWrite<PartDescriptor> {
  const chunks: Hash[] = [];
  const partDigest = sha256(utf8.encode(part.partId));
  const digest = sha256.create();
  let byteLength = 0;
  for (const body of ownershipChunks(partBytes(part), MAX_OWNERSHIP_BYTES - previousBytes)) {
    byteLength += body.length;
    digest.update(body);
    const ordinal = chunks.length;
    const raw = new Uint8Array(CHUNK_HEADER_BYTES + body.length);
    raw.set(PART_MAGIC);
    raw[ORDINAL_OFFSET] = ordinal;
    raw.set(partDigest, PART_DIGEST_OFFSET);
    raw.set(body, CHUNK_HEADER_BYTES);
    chunks.push((yield* internSide(raw, priorChunks?.[ordinal])).hash);
  }
  return { partId: part.partId, chunks, byteLength, digest: bytesToHex(digest.digest()) };
}

function* writeMetadata(bytes: Uint8Array): WorkflowWrite<BodyDescriptor> {
  const chunks: Hash[] = [];
  const digest = bytesToHex(sha256(bytes));
  for (let offset = 0; offset < bytes.length; offset += METADATA_BODY_BYTES) {
    const body = bytes.subarray(offset, offset + METADATA_BODY_BYTES);
    const raw = new Uint8Array(METADATA_HEADER_BYTES + body.length);
    raw.set(METADATA_MAGIC);
    raw[ORDINAL_OFFSET] = chunks.length;
    raw.set(body, METADATA_HEADER_BYTES);
    chunks.push((yield* internSide(raw)).hash);
  }
  return { byteLength: bytes.length, digest, chunks };
}

function joinIndex(segments: readonly Uint8Array[]): Uint8Array {
  const size = segments.reduce((length, bytes) => length + bytes.length, 0);
  if (size > MAX_V6_RECORD_BYTES) invalid("index size");
  const raw = new Uint8Array(size);
  let offset = 0;
  for (const bytes of segments) {
    raw.set(bytes, offset);
    offset += bytes.length;
  }
  return raw;
}

function* indexMetadata(metadata: WorkflowMetadata, inlineBudget: number,
  previous?: BodyDescriptor): WorkflowWrite<{ bytes: Uint8Array; descriptor?: BodyDescriptor }> {
  if (previous && previous.byteLength > inlineBudget) return { bytes: canonicalJsonBytes(previous), descriptor: previous };
  const bytes = canonicalJsonBytes(metadata);
  if (bytes.length > MAX_METADATA_BYTES) invalid("metadata byte length");
  if (bytes.length <= inlineBudget) return { bytes };
  const descriptor = yield* writeMetadata(bytes);
  return { bytes: canonicalJsonBytes(descriptor), descriptor };
}

function* storeIndex(input: WorkflowStateRef, cache?: WriterCache): WorkflowWrite<RecordRef> {
  checkMetadata(input.metadata);
  list(input.ownership, "workflow index ownership", MAX_PARTS);
  list(input.externalOrder, "workflow index external order", MAX_PARTS);
  const ids = checkOrder(input.ownership, input.externalOrder);
  // A leased writer already receives validated immutable S1 refs and reuses unchanged descriptors.
  const ref = cache ? input : validateWorkflow(input.metadata, input.ownership, input.externalOrder, ids);
  let byteLength = 0;
  const ownership: PartDescriptor[] = [];
  for (let index = 0; index < ref.ownership.length; index++) {
    const part = ref.ownership[index];
    const descriptor = cache?.parts.get(part) ??
      (yield* writePart(part, byteLength, cache?.partsById.get(part.partId)?.chunks));
    byteLength += descriptor.byteLength;
    checkBudget(byteLength);
    ownership.push(descriptor);
  }
  const leading = [INDEX_PREFIX, canonicalJsonBytes(ref.externalOrder), METADATA_KEY];
  const trailing = [OWNERSHIP_KEY, canonicalJsonBytes(ownership), INDEX_END];
  const inlineBudget = [...leading, ...trailing].reduce((remaining, bytes) => remaining - bytes.length, MAX_V6_RECORD_BYTES);
  const priorMetadata = cache?.metadata.get(ref.metadata);
  const metadata = yield* indexMetadata(ref.metadata, inlineBudget, priorMetadata ?? undefined);
  const record = yield* internSide(joinIndex([...leading, metadata.bytes, ...trailing]));
  if (cache) {
    const parts = new WeakMap<object, PartDescriptor>();
    const partsById = new Map<string, PartDescriptor>();
    for (const [index, descriptor] of ownership.entries()) {
      parts.set(ref.ownership[index], descriptor);
      partsById.set(descriptor.partId, descriptor);
    }
    cache.parts = parts;
    cache.partsById = partsById;
    cache.metadata.set(ref.metadata, metadata.descriptor ?? priorMetadata ?? null);
  }
  return record;
}

/** Validates an S1 ref and interns all records without retaining store state. */
export function writeWorkflowIndex(ref: WorkflowStateRef, intern: InternWorkflowRecord): Promise<RecordRef> {
  return runAsync(storeIndex(ref), intern);
}

/** Interns the same U1 records through the bounded adapter's synchronous interner. */
export function writeWorkflowIndexSync(ref: WorkflowStateRef, intern: InternWorkflowRecordSync): RecordRef {
  return runSync(storeIndex(ref), intern);
}

function verifyImmutable(value: unknown, cache: WriterCache, active: Set<object>, depth = 0): void {
  if (value === null || typeof value !== "object" || cache.parts.has(value) || cache.metadata.has(value)) return;
  if (!Object.isFrozen(value) || active.has(value) || depth >= 128) invalid("writer session requires immutable data");
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) invalid("writer session data prototype");
  active.add(value);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === "length") continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !field?.enumerable || !("value" in field)) invalid("writer session requires immutable data fields");
    verifyImmutable(field.value, cache, active, depth + 1);
  }
  active.delete(value);
}

/** Holds descriptors for a single interner and lease. Pin all records from successful writes until
 * discarding the session. Writes are serialized and replace ownership descriptors with those of the
 * latest successful index. Failed writes may leave orphan records. Retry while the same lease holds.
 */
export function createWorkflowIndexWriter(intern: InternWorkflowRecord): {
  write(ref: WorkflowStateRef): Promise<RecordRef>;
} {
  const cache: WriterCache = { parts: new WeakMap(), partsById: new Map(), metadata: new WeakMap() };
  let tail = Promise.resolve();
  return {
    write(ref) {
      const result = tail.then(() => {
        verifyImmutable(ref, cache, new Set());
        if (!["metadata", "ownership", "externalOrder"].every(key => Object.hasOwn(ref, key))) invalid("writer session workflow fields");
        return runAsync(storeIndex(ref, cache), intern);
      });
      tail = result.then(() => {}, () => {});
      return result;
    },
  };
}

function* readSide(hash: Hash, expectedBytes?: number): WorkflowRead<Uint8Array> {
  const { header, raw } = yield [hash];
  if (!(raw instanceof Uint8Array) || header.type !== SIDE || header.hash !== hash || raw.byteLength !== header.rawBytes ||
      (expectedBytes !== undefined && raw.byteLength !== expectedBytes) || !sameRecordRef(header, recordRef(SIDE, raw))) {
    invalid("record type, length or hash");
  }
  return raw;
}

function checkMagic(raw: Uint8Array, magic: Uint8Array): void {
  if (compareBytes(raw.subarray(0, magic.length), magic) !== 0) invalid("side record kind or version");
}

function parseWorkflowJson(body: Uint8Array): unknown {
  try {
    return parseCanonicalJson(body);
  } catch (error) {
    if (error instanceof TypeError && error.message.startsWith("v6 JSON nesting exceeds ")) {
      throw new TypeError("Invalid v6 workflow JSON depth", { cause: error });
    }
    throw error;
  }
}

function readBodyDescriptor(row: Record<string, unknown>, field: string, limit: number, chunkBytes: number): BodyDescriptor {
  const byteLength = integer(row.byteLength, `workflow ${field} byte length`, 1, limit);
  const digest = readSha256(row.digest, `workflow ordered ${field} digest`);
  const count = Math.ceil(byteLength / chunkBytes);
  const chunks = list(row.chunks, `workflow ${field} chunks`, count, count).map(hash => readSha256(hash, "workflow chunk hash"));
  return { byteLength, digest, chunks };
}

function readDescriptor(value: unknown): PartDescriptor {
  const row = object(value, "workflow ownership descriptor", ["partId", ...bodyFields]);
  const partId = label(row.partId, "workflow part ID");
  return { partId, ...readBodyDescriptor(row, "part", MAX_OWNERSHIP_BYTES, CHUNK_BODY_BYTES) };
}

function readMetadataDescriptor(value: unknown, indexLength: number):
  { inline: Record<string, unknown> } | { sharded: BodyDescriptor } {
  const row = object(value, "workflow index metadata", [...metadataFields, ...bodyFields]);
  if (!Object.hasOwn(row, "byteLength")) return { inline: checkMetadata(row) };
  const descriptor = readBodyDescriptor(object(row, "workflow metadata descriptor", bodyFields),
    "metadata", MAX_METADATA_BYTES, METADATA_BODY_BYTES);
  if (indexLength - canonicalJsonBytes(row).length + descriptor.byteLength <= MAX_V6_RECORD_BYTES) invalid("unnecessary metadata shards");
  return { sharded: descriptor };
}

function readIndex(raw: Uint8Array, hash: Hash) {
  checkMagic(raw, INDEX_MAGIC);
  const index = object(parseWorkflowJson(raw.subarray(INDEX_MAGIC.length)), "workflow index", ["metadata", "ownership", "externalOrder"]);
  const metadata = readMetadataDescriptor(index.metadata, raw.length);
  const ownership = list(index.ownership, "workflow index ownership", MAX_PARTS).map(readDescriptor);
  const externalOrder = list(index.externalOrder, "workflow index external order", MAX_PARTS).map(id => label(id, "workflow external part ID"));
  const ids = checkOrder(ownership, externalOrder);
  const referenced = new Set([hash]);
  if ("sharded" in metadata) {
    for (const chunk of metadata.sharded.chunks) {
      if (referenced.has(chunk)) invalid("duplicate or cyclic chunk reference");
      referenced.add(chunk);
    }
  }
  let total = 0;
  for (const part of ownership) {
    total += part.byteLength;
    checkBudget(total);
    for (const chunk of part.chunks) {
      if (referenced.has(chunk)) invalid("duplicate or cyclic chunk reference");
      referenced.add(chunk);
    }
  }
  return { metadata, ownership, externalOrder, ids };
}

function* readBody(descriptor: BodyDescriptor, partId?: string): WorkflowRead<Uint8Array> {
  const identity = partId === undefined ? undefined : sha256(utf8.encode(partId));
  const headerBytes = identity ? CHUNK_HEADER_BYTES : METADATA_HEADER_BYTES;
  const bodyBytes = MAX_V6_RECORD_BYTES - headerBytes;
  const magic = identity ? PART_MAGIC : METADATA_MAGIC;
  const digest = sha256.create();
  let offset = 0;
  let body: Uint8Array = descriptor.chunks.length === 1 ? empty : new Uint8Array(descriptor.byteLength);
  for (const [ordinal, hash] of descriptor.chunks.entries()) {
    const size = Math.min(bodyBytes, descriptor.byteLength - offset);
    const raw = yield* readSide(hash, headerBytes + size);
    checkMagic(raw, magic);
    if (raw[ORDINAL_OFFSET] !== ordinal) invalid("chunk ordinal");
    if (identity && compareBytes(raw.subarray(PART_DIGEST_OFFSET, headerBytes), identity) !== 0) invalid("chunk part identity");
    const chunk = raw.subarray(headerBytes);
    digest.update(chunk);
    if (descriptor.chunks.length === 1) body = chunk;
    else body.set(chunk, offset);
    offset += size;
  }
  if (bytesToHex(digest.digest()) !== descriptor.digest) invalid(identity ? "ordered part digest" : "ordered metadata digest");
  return body;
}

function* readPart(part: PartDescriptor): WorkflowRead<Record<string, unknown>> {
  const value = object(parseWorkflowJson(yield* readBody(part, part.partId)), "workflow ownership part", ownershipFields.part);
  if (value.partId !== part.partId) invalid("decoded part identity");
  return value;
}

function validateWorkflow(metadata: object, parts: readonly unknown[], externalOrder: readonly string[],
  ids: ReadonlyMap<string, number>): WorkflowStateRef {
  const externalParts = externalOrder.map(id => parts[ids.get(id)!]);
  const state = { ...metadata, ownership: externalParts } as unknown as WorkflowSceneState;
  const ref = workflowStateRef(state);
  if (!sameWorkflowValue(ref.metadata, metadata) || !sameWorkflowValue(ref.ownership, parts)) invalid("noncanonical state");
  return ref;
}

function* loadIndex(hash: Hash): WorkflowRead<WorkflowStateRef> {
  readSha256(hash, "workflow index hash");
  const index = readIndex(yield* readSide(hash), hash);
  const metadata = "inline" in index.metadata ? index.metadata.inline :
    checkMetadata(parseWorkflowJson(yield* readBody(index.metadata.sharded)));
  const parts: Record<string, unknown>[] = [];
  for (const descriptor of index.ownership) parts.push(yield* readPart(descriptor));
  return validateWorkflow(metadata, parts, index.externalOrder, index.ids);
}

/** Validates every reachable side record before returning a frozen, S1-validated workflow ref. */
export function readWorkflowIndex(hash: Hash, lookup: WorkflowRecordLookup): Promise<WorkflowStateRef> {
  return runAsync(loadIndex(hash), lookup);
}

/** Reads the same U1 records and validates the graph through a synchronous lookup. */
export function readWorkflowIndexSync(hash: Hash, lookup: WorkflowRecordLookupSync): WorkflowStateRef {
  return runSync(loadIndex(hash), lookup);
}
