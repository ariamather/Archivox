import type { SceneBlock } from "../../../../packages/core/src/index.ts";
import { utf8Length } from "../../../../packages/core/src/historySteps.ts";
import { maxPlacedBlocks, maxPlotAxis } from "../../../../packages/agent-tools/src/build-limits.ts";
import { MAX_V6_SMALL_RECORD_BYTES, byteView } from "../../../../packages/project-file/src/v6Records.ts";
import { V6_SIDE_CHUNK_BYTES } from "../../../../packages/project-file/src/v6SideRecords.ts";

const text = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const magic = text.encode("VSCAND01");
const headerBytes = 20;
const rowBytes = 10;
export const maxCandidateBytes = 512 * 1024 ** 2;
export const maxCandidateEntityBytes = 128 * 1024 ** 2;

export type CandidateEntityCharge = (bytes: number) => void;

function invalid(field: string): never { throw new TypeError(`Invalid workflow candidate ${field}`); }

export function isCandidateAir(state: string): boolean {
  return /^(?:minecraft:)?(?:air|cave_air|void_air)$/u.test(state);
}

export function ownCandidateData(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable || !("value" in descriptor)) invalid("data property");
  return descriptor.value;
}

export function candidateObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export function copyCandidateObject(input: Record<string, unknown>) {
  const output: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(input)) output[key] = ownCandidateData(input, key);
  return output;
}

export type EncodedCandidatePayload<Codec extends string> = Readonly<{
  codec: Codec; count: number; length: number; entityBytes: number; chunks(): Iterable<Uint8Array>;
}>;

export function candidateEntityBudget(limit = maxCandidateEntityBytes): CandidateEntityCharge {
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > maxCandidateEntityBytes) invalid("entity budget");
  let actual = 0;
  return bytes => {
    actual += bytes;
    if (actual > limit) candidateLimit("entity byte budget", "changesEntityBytes", limit, actual);
  };
}

export function coordinate(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value >= maxPlotAxis) invalid("coordinate");
  return value;
}

export function checkBatch(index: number, signal?: AbortSignal) {
  if (!(index % 2048)) signal?.throwIfAborted();
}

function u32(...values: number[]) {
  const bytes = new Uint8Array(values.length * 4);
  const view = byteView(bytes);
  values.forEach((value, index) => view.setUint32(index * 4, value, true));
  return bytes;
}

export function candidateLimit(field: string, metric: string, limit: number, actual: number): never {
  throw Object.assign(new TypeError(`Invalid workflow candidate ${field}`), { sideLimit: { metric, limit, actual } });
}

function checkedCount(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maxPlacedBlocks) invalid("count");
  return value;
}

function readBlock(input: unknown) {
  if (!candidateObject(input) || Reflect.ownKeys(input).some(key =>
    key !== "x" && key !== "y" && key !== "z" && key !== "state" && key !== "entity")) invalid("block");
  const state = ownCandidateData(input, "state");
  if (typeof state !== "string" || !state) invalid("state");
  const entity = Object.hasOwn(input, "entity") ? ownCandidateData(input, "entity") : undefined;
  if (entity !== undefined && (!(entity instanceof Uint8Array) || isCandidateAir(state))) invalid("entity");
  return { x: coordinate(ownCandidateData(input, "x")), y: coordinate(ownCandidateData(input, "y")),
    z: coordinate(ownCandidateData(input, "z")), state, entity };
}

export class CandidateByteChunks {
  readonly #full: Uint8Array[] = [];
  #buffer?: Uint8Array;
  #used = 0;

  append(bytes: Uint8Array) {
    for (let offset = 0; offset < bytes.length;) {
      const buffer = this.#buffer ??= new Uint8Array(V6_SIDE_CHUNK_BYTES);
      const size = Math.min(buffer.length - this.#used, bytes.length - offset);
      buffer.set(bytes.subarray(offset, offset + size), this.#used);
      this.#used += size;
      offset += size;
      if (this.#used !== buffer.length) continue;
      this.#full.push(buffer);
      this.#buffer = undefined;
      this.#used = 0;
    }
  }

  *[Symbol.iterator]() {
    yield* this.#full;
    if (this.#buffer) yield this.#buffer.subarray(0, this.#used);
  }
}

/** Own the encoded values synchronously so asynchronous staging never borrows caller memory. */
export function encodeCandidateChanges(changes: unknown, charge = candidateEntityBudget(), signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!Array.isArray(changes)) invalid("changes array");
  if (changes.length > maxPlacedBlocks) candidateLimit("count", "changesRows", maxPlacedBlocks, changes.length);
  const count = checkedCount(changes.length);
  const rows = new Uint8Array(count * rowBytes);
  const view = byteView(rows);
  const palette = new Map<string, number>();
  const states = new CandidateByteChunks();
  const entities = new CandidateByteChunks();
  let entityCount = 0;
  let entityBytes = 0;
  let length = headerBytes + rows.length;
  for (let index = 0; index < count; index++) {
    checkBatch(index, signal);
    const { x, y, z, state, entity } = readBlock(ownCandidateData(changes, String(index)));
    let stateIndex = palette.get(state);
    if (stateIndex === undefined) {
      if (/[\uD800-\uDFFF]/u.test(state)) invalid("state bytes");
      const next = length + 4 + utf8Length(state);
      if (next > maxCandidateBytes) candidateLimit("state bytes", "changesBytes", maxCandidateBytes, next);
      const encoded = text.encode(state);
      stateIndex = palette.size;
      palette.set(state, stateIndex);
      states.append(u32(encoded.length));
      states.append(encoded);
      length += 4 + encoded.length;
    }
    const offset = index * rowBytes;
    view.setUint16(offset, x, true);
    view.setUint16(offset + 2, y, true);
    view.setUint16(offset + 4, z, true);
    view.setUint32(offset + 6, stateIndex, true);
    if (entity !== undefined) {
      if (entity.length > MAX_V6_SMALL_RECORD_BYTES) {
        candidateLimit("entity byte budget", "changesEntityBytes", MAX_V6_SMALL_RECORD_BYTES, entity.length);
      }
      charge(entity.length);
      entityCount++;
      entityBytes += entity.length;
      entities.append(u32(index, entity.length));
      entities.append(entity);
      length += 8 + entity.length;
    }
    if (length > maxCandidateBytes) candidateLimit("byte budget", "changesBytes", maxCandidateBytes, length);
  }
  const header = u32(count, palette.size, entityCount);
  return { codec: "changes-v1" as const, count, entityBytes, length, *chunks() {
    yield magic.slice();
    yield header;
    yield* states;
    for (let offset = 0; offset < rows.length; offset += V6_SIDE_CHUNK_BYTES) {
      yield rows.subarray(offset, offset + V6_SIDE_CHUNK_BYTES);
    }
    yield* entities;
  } };
}

export function materializeCandidateBytes(encoded: EncodedCandidatePayload<string>, signal?: AbortSignal) {
  const bytes = new Uint8Array(encoded.length);
  let offset = 0;
  for (const chunk of encoded.chunks()) {
    signal?.throwIfAborted();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function readPalette(bytes: Uint8Array, count: number, limit: number, signal?: AbortSignal) {
  const view = byteView(bytes);
  const palette: string[] = [];
  const seen = new Set<string>();
  let offset = headerBytes;
  for (let index = 0; index < count; index++) {
    checkBatch(index, signal);
    if (offset + 4 > limit) invalid("palette length");
    const length = view.getUint32(offset, true);
    offset += 4;
    if (!length || offset + length > limit) invalid("palette state length");
    const state = utf8.decode(bytes.subarray(offset, offset + length));
    if (seen.has(state)) invalid("duplicate palette state");
    seen.add(state);
    palette.push(state);
    offset += length;
  }
  return { palette, offset };
}

function validateRows(view: DataView, rows: number, count: number, states: number, signal?: AbortSignal) {
  let nextState = 0;
  for (let index = 0; index < count; index++) {
    checkBatch(index, signal);
    const offset = rows + index * rowBytes;
    coordinate(view.getUint16(offset, true));
    coordinate(view.getUint16(offset + 2, true));
    coordinate(view.getUint16(offset + 4, true));
    const state = view.getUint32(offset + 6, true);
    if (state >= states || state > nextState) invalid("palette index");
    if (state === nextState) nextState++;
  }
  if (nextState !== states) invalid("unused palette state");
}

function validateEntities(view: DataView, rows: number, count: number, palette: readonly string[],
  entities: number, signal?: AbortSignal) {
  let offset = rows + count * rowBytes;
  let previous = -1;
  let entityBytes = 0;
  for (let index = 0; index < entities; index++) {
    checkBatch(index, signal);
    if (offset + 8 > view.byteLength) invalid("truncated entity");
    const row = view.getUint32(offset, true);
    const length = view.getUint32(offset + 4, true);
    offset += 8;
    if (row <= previous || row >= count || offset + length > view.byteLength) invalid("entity bounds");
    const state = palette[view.getUint32(rows + row * rowBytes + 6, true)];
    if (isCandidateAir(state)) invalid("air entity");
    if (length > MAX_V6_SMALL_RECORD_BYTES) invalid("entity byte budget");
    entityBytes += length;
    offset += length;
    previous = row;
  }
  if (offset !== view.byteLength) invalid("trailing bytes");
  return entityBytes;
}

/** Authenticate the structure before exposing rows. Callers own the already authenticated byte buffer. */
export function openCandidateChanges(bytes: Uint8Array, expected: number, charge = candidateEntityBudget(), signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (bytes.length < headerBytes || bytes.length > maxCandidateBytes || !magic.every((byte, index) => bytes[index] === byte)) {
    invalid("binary header");
  }
  const view = byteView(bytes);
  const count = checkedCount(view.getUint32(8, true));
  const states = view.getUint32(12, true);
  const entities = view.getUint32(16, true);
  const paletteEnd = bytes.length - count * rowBytes - entities * 8;
  if (count !== expected || states > count || entities > count || paletteEnd < headerBytes + states * 5) invalid("binary counts");
  const { palette, offset: rows } = readPalette(bytes, states, paletteEnd, signal);
  validateRows(view, rows, count, palette.length, signal);
  const entityBytes = validateEntities(view, rows, count, palette, entities, signal);
  charge(entityBytes);
  return { codec: "changes-v1" as const, count, entityBytes, *rows(): IterableIterator<SceneBlock> {
    let entityOffset = rows + count * rowBytes;
    for (let index = 0; index < count; index++) {
      checkBatch(index, signal);
      const offset = rows + index * rowBytes;
      const block: SceneBlock = { x: view.getUint16(offset, true), y: view.getUint16(offset + 2, true),
        z: view.getUint16(offset + 4, true), state: palette[view.getUint32(offset + 6, true)] };
      if (entityOffset < bytes.length && view.getUint32(entityOffset, true) === index) {
        const end = entityOffset + 8 + view.getUint32(entityOffset + 4, true);
        block.entity = bytes.slice(entityOffset + 8, end);
        entityOffset = end;
      }
      yield block;
    }
  } };
}
