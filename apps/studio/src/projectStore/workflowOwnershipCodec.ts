import type { OwnedSpan, PartOwnershipRecord } from "../../../../packages/core/src/workflow.ts";
import { guideLimit, label } from "../../../../packages/core/src/workflowGeometry.ts";
import {
  ownershipCellLimit, ownershipFields, ownershipSpanLimit, readOwnershipBlockState,
} from "../../../../packages/core/src/workflowOwnership.ts";
import { maxPlotAxis } from "../../../../packages/agent-tools/src/build-limits.ts";
import { byteView } from "../../../../packages/project-file/src/v6Records.ts";
import { CandidateByteChunks, candidateLimit, candidateObject, checkBatch, coordinate, ownCandidateData } from "./workflowCandidateCodec.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const magic = encoder.encode("VSOWNR01");
const partLimit = 4 * guideLimit;
const layerLimit = 64;
const safePriority = BigInt(Number.MAX_SAFE_INTEGER);
const intervalRadix = 1024;
export const ownershipHeaderBytes = 20;
export const maxOwnershipBytes = 256 * 1024 ** 2;
export const ownershipCost = (length: number, spans: number, layers: number) => length + 32 * (spans + layers);

export function ownershipBudget(limit = maxOwnershipBytes) {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > maxOwnershipBytes) invalid("budget");
  let used = 0;
  return {
    get remaining() { return limit - used; },
    charge(bytes: number) {
      used += bytes;
      if (used > limit) candidateLimit("ownership byte budget", "ownershipBudgetBytes", limit, used);
    },
  };
}
export type OwnershipBudget = ReturnType<typeof ownershipBudget>;

function invalid(field: string): never { throw new TypeError(`Invalid workflow candidate ownership ${field}`); }

function fields(input: unknown, allowed: readonly string[]) {
  if (!candidateObject(input)) invalid("object");
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !allowed.includes(key)) invalid("field");
    ownCandidateData(input, key);
  }
  return input;
}

function optional(input: Record<string, unknown>, key: string) {
  return Object.hasOwn(input, key) ? ownCandidateData(input, key) : undefined;
}

function integer(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid("integer");
  return value === 0 ? 0 : value;
}

function priority(value: unknown) {
  return integer(value, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
}

function ownershipString(value: unknown, state: boolean) {
  const text = state ? readOwnershipBlockState(value, "ownership state") : label(value, "ownership label");
  if (/[\uD800-\uDFFF]/u.test(text)) invalid("Unicode");
  return text;
}

function interval({ x, y, z }: OwnedSpan["start"], length: number) {
  return ((y * intervalRadix + z) * intervalRadix + x) * intervalRadix + x + length;
}

function validateIntervals(intervals: number[], signal?: AbortSignal) {
  intervals.sort((a, b) => a - b);
  for (let index = 1; index < intervals.length; index++) {
    checkBatch(index, signal);
    const previous = intervals[index - 1], next = intervals[index];
    const previousStart = Math.floor(previous / intervalRadix);
    const nextStart = Math.floor(next / intervalRadix);
    if (Math.floor(previousStart / intervalRadix) === Math.floor(nextStart / intervalRadix) &&
        previous % intervalRadix > nextStart % intervalRadix) invalid("overlapping visible spans");
  }
  signal?.throwIfAborted();
}

function addOwner(owners: Set<string>, owner: string) {
  if (owners.has(owner)) invalid("duplicate owner");
  owners.add(owner);
}

class OwnershipWriter {
  readonly chunks = new CandidateByteChunks();
  readonly #scratch = new Uint8Array(6146);
  readonly view = byteView(this.#scratch);
  length = ownershipHeaderBytes;

  readonly #budget: OwnershipBudget;
  constructor(budget: OwnershipBudget) {
    this.#budget = budget;
    budget.charge(ownershipHeaderBytes);
  }

  append(length: number, spans = 0, layers = 0) {
    this.#budget.charge(ownershipCost(length, spans, layers));
    this.length += length;
    this.chunks.append(this.#scratch.subarray(0, length));
  }

  string(value: unknown, state = false) {
    const { written } = encoder.encodeInto(ownershipString(value, state), this.#scratch.subarray(2));
    this.view.setUint16(0, written, true);
    this.append(written + 2);
  }

  u32(value: number) {
    this.view.setUint32(0, value, true);
    this.append(4);
  }

  hash(value: unknown) {
    if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) invalid("entity hash");
    for (let index = 0; index < 32; index++) this.#scratch[index] = Number.parseInt(value.slice(2 * index, 2 * index + 2), 16);
    this.append(32);
  }
}

function writeLayer(writer: OwnershipWriter, input: unknown, owners: Set<string>) {
  const layer = fields(input, ownershipFields.layer);
  const rawOwner = optional(layer, "partId"), rawPriority = optional(layer, "priority");
  const owner = rawOwner === undefined ? undefined : ownershipString(rawOwner, false);
  if (owner !== undefined) addOwner(owners, owner);
  writer.view.setUint8(0, Number(owner !== undefined) | (Number(rawPriority !== undefined) << 1));
  writer.append(1, 0, 1);
  writer.string(ownCandidateData(layer, "state"), true);
  if (owner !== undefined) writer.string(owner);
  if (rawPriority !== undefined) {
    writer.view.setBigInt64(0, BigInt(priority(rawPriority)), true);
    writer.append(8);
  }
}

function writeSpan(writer: OwnershipWriter, input: unknown, partId: string) {
  const span = fields(input, ownershipFields.span);
  const point = fields(ownCandidateData(span, "start"), ownershipFields.start);
  const start = { x: coordinate(ownCandidateData(point, "x")), y: coordinate(ownCandidateData(point, "y")),
    z: coordinate(ownCandidateData(point, "z")) };
  const length = integer(ownCandidateData(span, "length"), 1, maxPlotAxis - start.x);
  const hash = optional(span, "entityHash");
  const under = ownCandidateData(span, "under");
  if (!Array.isArray(under) || under.length > layerLimit) invalid("layer count");
  writer.view.setUint16(0, start.x, true);
  writer.view.setUint16(2, start.y, true);
  writer.view.setUint16(4, start.z, true);
  writer.view.setUint16(6, length, true);
  writer.view.setBigInt64(8, BigInt(priority(ownCandidateData(span, "priority"))), true);
  writer.view.setUint8(16, Number(hash !== undefined));
  writer.view.setUint8(17, under.length);
  writer.append(18, 1);
  writer.string(ownCandidateData(span, "state"), true);
  if (hash !== undefined) writer.hash(hash);
  const owners = new Set([partId]);
  for (let index = 0; index < under.length; index++) writeLayer(writer, ownCandidateData(under, String(index)), owners);
  return { length, interval: interval(start, length), layers: under.length };
}

export function encodeCandidateOwnership(input: unknown, budget = ownershipBudget(), signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!Array.isArray(input) || !input.length || input.length > partLimit) invalid("part count");
  const writer = new OwnershipWriter(budget);
  const parts = new Set<string>();
  const intervals: number[] = [];
  let count = 0, layers = 0, cells = 0;
  for (let at = 0; at < input.length; at++) {
    signal?.throwIfAborted();
    const part = fields(ownCandidateData(input, String(at)), ownershipFields.part);
    const id = ownershipString(ownCandidateData(part, "partId"), false);
    addOwner(parts, id);
    if (ownCandidateData(part, "engineVersion") !== "scoped_v2") invalid("engine version");
    const spans = ownCandidateData(part, "spans");
    if (!Array.isArray(spans)) invalid("spans array");
    count += spans.length;
    if (count > ownershipSpanLimit) candidateLimit("ownership span count", "ownershipSpans", ownershipSpanLimit, count);
    writer.string(id);
    writer.string(ownCandidateData(part, "guideId"));
    writer.u32(integer(ownCandidateData(part, "seed"), 0, 0xffffffff));
    writer.string(ownCandidateData(part, "inputHash"));
    writer.string(ownCandidateData(part, "historyMarker"));
    writer.u32(spans.length);
    for (let index = 0; index < spans.length; index++) {
      checkBatch(index, signal);
      const row = writeSpan(writer, ownCandidateData(spans, String(index)), id);
      cells += row.length;
      if (cells > ownershipCellLimit) candidateLimit("ownership cell count", "ownershipCells", ownershipCellLimit, cells);
      intervals.push(row.interval);
      layers += row.layers;
    }
  }
  validateIntervals(intervals, signal);
  const header = new Uint8Array(ownershipHeaderBytes), view = byteView(header);
  header.set(magic);
  view.setUint32(8, parts.size, true);
  view.setUint32(12, count, true);
  view.setUint32(16, layers, true);
  return { codec: "ownership-v1" as const, count, entityBytes: 0, length: writer.length,
    cost: ownershipCost(writer.length, count, layers), *chunks() { yield header.slice(); yield* writer.chunks; } };
}

export function readOwnershipHeader(bytes: Uint8Array, length: number, expected: number, budget?: OwnershipBudget) {
  if (bytes.length < ownershipHeaderBytes || !magic.every((byte, index) => bytes[index] === byte)) invalid("binary header");
  const view = byteView(bytes);
  const parts = view.getUint32(8, true), count = view.getUint32(12, true), layers = view.getUint32(16, true);
  if (!parts || parts > partLimit || count !== expected || count > ownershipSpanLimit || layers > layerLimit * count ||
      length < ownershipHeaderBytes + 20 * parts + 21 * count + 4 * layers) invalid("binary counts");
  const cost = ownershipCost(length, count, layers);
  if (cost > maxOwnershipBytes && !budget) invalid("binary byte budget");
  budget?.charge(cost);
  return { parts, count, layers, cost };
}

class OwnershipReader {
  offset = ownershipHeaderBytes;
  readonly #view: DataView;
  readonly #bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#view = byteView(bytes);
  }

  take(length: number) {
    const offset = this.offset;
    this.offset += length;
    if (this.offset > this.#bytes.length) invalid("truncated body");
    return offset;
  }

  u8() { return this.#view.getUint8(this.take(1)); }
  u16() { return this.#view.getUint16(this.take(2), true); }
  u32() { return this.#view.getUint32(this.take(4), true); }

  priority() {
    const value = this.#view.getBigInt64(this.take(8), true);
    if (value < -safePriority || value > safePriority) invalid("priority");
    return Number(value);
  }

  string(state = false) {
    const length = this.u16();
    if (!length || length > 3 * (state ? 2048 : 256)) invalid("string bytes");
    const offset = this.take(length);
    return ownershipString(decoder.decode(this.#bytes.subarray(offset, this.offset)), state);
  }

  hash() {
    const offset = this.take(32);
    let hash = "";
    for (let index = offset; index < this.offset; index++) hash += hexByte[this.#bytes[index]];
    return hash;
  }
}
const hexByte = Array.from({ length: 256 }, (_, index) => index.toString(16).padStart(2, "0"));

function readLayer(reader: OwnershipReader, owners: Set<string>): OwnedSpan["under"][number] {
  const mask = reader.u8();
  if (mask & ~3) invalid("layer flags");
  const state = reader.string(true);
  const partId = mask & 1 ? reader.string() : undefined;
  if (partId !== undefined) addOwner(owners, partId);
  const priority = mask & 2 ? reader.priority() : undefined;
  return { state, ...(partId !== undefined && { partId }), ...(priority !== undefined && { priority }) };
}

function readSpan(reader: OwnershipReader, partId: string, remainingLayers: number): OwnedSpan {
  const start = { x: coordinate(reader.u16()), y: coordinate(reader.u16()), z: coordinate(reader.u16()) };
  const length = integer(reader.u16(), 1, maxPlotAxis - start.x);
  const priority = reader.priority();
  const flags = reader.u8(), count = reader.u8();
  if (flags & ~1 || count > layerLimit || count > remainingLayers) invalid("span flags or layer count");
  const state = reader.string(true);
  const entityHash = flags ? reader.hash() : undefined;
  const under: OwnedSpan["under"] = [];
  const owners = new Set([partId]);
  for (let layer = 0; layer < count; layer++) under.push(readLayer(reader, owners));
  return { start, length, priority, state, under, ...(entityHash !== undefined && { entityHash }) };
}

type PartHead = Omit<PartOwnershipRecord, "spans">;
type PartLocation = { head: PartHead; offset: number; count: number };
function readParts(bytes: Uint8Array, header: ReturnType<typeof readOwnershipHeader>, signal?: AbortSignal) {
  const reader = new OwnershipReader(bytes);
  const parts: PartLocation[] = [], intervals: number[] = [];
  const owners = new Set<string>();
  let spans = header.count, layers = header.layers, cells = 0;
  for (let part = 0; part < header.parts; part++) {
    signal?.throwIfAborted();
    const head: PartHead = { partId: reader.string(), guideId: reader.string(), engineVersion: "scoped_v2",
      seed: reader.u32(), inputHash: reader.string(), historyMarker: reader.string() };
    addOwner(owners, head.partId);
    const count = reader.u32();
    if (count > spans) invalid("part span count");
    spans -= count;
    parts.push({ head, offset: reader.offset, count });
    for (let index = 0; index < count; index++) {
      checkBatch(index, signal);
      const row = readSpan(reader, head.partId, layers);
      layers -= row.under.length;
      cells += row.length;
      if (cells > ownershipCellLimit) invalid("cell count");
      intervals.push(interval(row.start, row.length));
    }
  }
  if (spans || layers || reader.offset !== bytes.length) invalid("trailing body or counts");
  validateIntervals(intervals, signal);
  return parts;
}

export function openCandidateOwnership(bytes: Uint8Array, count: number, budget?: OwnershipBudget, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const header = readOwnershipHeader(bytes, bytes.length, count, budget);
  const parts = readParts(bytes, header, signal);
  return { codec: "ownership-v1" as const, count, entityBytes: 0, cost: header.cost, *parts() {
    for (const { head, offset, count } of parts) {
      signal?.throwIfAborted();
      yield { head: { ...head }, *rows() {
        const reader = new OwnershipReader(bytes);
        reader.offset = offset;
        for (let index = 0; index < count; index++) {
          checkBatch(index, signal);
          yield readSpan(reader, head.partId, layerLimit);
        }
      } };
    }
  } };
}
