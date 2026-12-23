import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoords, scenePageLocalIndex, type ScenePageCoords } from "@voxel/core/renderProtocol";
import { AIR, readBlock, validCoordinates } from "../../core/src/sceneValues.ts";
import { checkJavaCompound } from "@voxel-studio/schematic/nbt-limits";

export type PageRecordRef = Readonly<{ type: number; hash: string; rawBytes: number }>;
/** Per-page payload and working-copy budget in bytes, independent of file expansion. Defaults to 32 MiB.
 * Includes one exported copy of cell IDs and entity bytes. Callers own any additional copies or concurrent pages.
 */
export type PageResidentOptions = Readonly<{ maxResidentBytes?: number }>;
/** The callback takes ownership of canonical raw bytes and returns their content address. */
export type InternPageRecordSync = (type: number, raw: Uint8Array) => PageRecordRef;
export type InternPageRecord = (type: number, raw: Uint8Array) => PageRecordRef | Promise<PageRecordRef>;
/** The caller resolves the content address and verifies the record type, hash and raw length. */
export type CheckedPageRecordReaderSync = (ref: PageRecordRef) => Uint8Array;
export type CheckedPageRecordReader = (ref: PageRecordRef) => Uint8Array | Promise<Uint8Array>;
export type PageDirectoryEntry = Readonly<ScenePageCoords & { page: PageRecordRef }>;
export type PageBlockEntity = Readonly<{ index: number; bytes: Uint8Array }>;
export type LocalPage = Readonly<{
  palette: readonly string[];
  stateIds: Uint8Array | Uint16Array;
  entities?: readonly PageBlockEntity[];
}>;
export type DecodedPage = Readonly<{
  palette: readonly string[];
  nonEmptyCount: number;
  stateIdAt(index: number): number;
  copyStateIds(): Uint16Array;
  copyBlockEntities(): readonly PageBlockEntity[];
}>;

const DIRECTORY = 2;
const PAGE = 3;
const DICTIONARY = 4;
const BLOCK_ENTITY = 5;
const MIB = 1024 ** 2;
const MAX_RECORD_BYTES = 4 * MIB;
const MAX_DIRECTORY_BYTES = 128 * MIB;
const MAX_EXPANDED_BYTES = 4 * 1024 * MIB;
const DEFAULT_PAGE_RESIDENT_BYTES = 32 * MIB;
const STATE_ID_BYTES = SCENE_PAGE_VOLUME * Uint16Array.BYTES_PER_ELEMENT;
// Keep a single decoded JS string within a portable representation bound.
const MAX_STATE_CODE_UNITS = 2 ** 28 - 16;
const CHUNK_BYTES = MAX_RECORD_BYTES - 1;
const REF_BYTES = 36; // hash32, u32 raw length. The enclosing field fixes the record type.
const SHARD_ROOT_BYTES = 41; // kind, u64 body length, SHA-256 of the ordered body bytes.
const DIRECTORY_ROW_BYTES = 24 + REF_BYTES;
const PAGE_HEADER_BYTES = 5 + REF_BYTES;
const ENTITY_ROW_BYTES = 2 + REF_BYTES;
const MIN_PAGE_COORD = Math.floor(Number.MIN_SAFE_INTEGER / SCENE_PAGE_SIZE);
const MAX_PAGE_COORD = Math.floor(Number.MAX_SAFE_INTEGER / SCENE_PAGE_SIZE);
const utf8 = new TextEncoder();

function invalid(field: string): never {
  throw new RangeError(`Invalid page codec ${field}.`);
}

/** Split safe signed block coordinates into a page key and an index in Y/Z/X order. */
export function pageCellAddress(x: number, y: number, z: number): ScenePageCoords & { index: number } {
  if (!validCoordinates(x, y, z)) invalid("cell coordinates");
  return { ...scenePageCoords(x, y, z), index: scenePageLocalIndex(x, y, z) };
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function checkRef(ref: PageRecordRef, type: number): PageRecordRef {
  const max = type === BLOCK_ENTITY ? MIB : MAX_RECORD_BYTES;
  if (!ref || ref.type !== type || typeof ref.hash !== "string" || ref.hash.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(ref.hash) || !Number.isInteger(ref.rawBytes) || ref.rawBytes < 1 || ref.rawBytes > max) {
    invalid(`record reference (type ${type})`);
  }
  return Object.freeze({ type, hash: ref.hash, rawBytes: ref.rawBytes });
}

function getRef(bytes: Uint8Array, offset: number, type: number): PageRecordRef {
  return checkRef({ type, hash: bytesToHex(bytes.subarray(offset, offset + 32)), rawBytes: view(bytes).getUint32(offset + 32, true) }, type);
}

function setRef(bytes: Uint8Array, offset: number, ref: PageRecordRef): void {
  bytes.set(hexToBytes(ref.hash), offset);
  view(bytes).setUint32(offset + 32, ref.rawBytes, true);
}

// The encoder yields only at record boundaries. The driver supplies the interned reference.
type PageWrite<T> = Generator<{ type: number; raw: Uint8Array }, T, PageRecordRef>;

function* internRecord(type: number, raw: Uint8Array): PageWrite<PageRecordRef> {
  const rawBytes = raw.length;
  const ref = checkRef(yield { type, raw }, type);
  if (ref.rawBytes !== rawBytes) invalid("interned record length");
  return ref;
}

async function internAsync<T>(write: PageWrite<T>, intern: InternPageRecord): Promise<T> {
  let step = write.next();
  while (!step.done) step = write.next(await intern(step.value.type, step.value.raw));
  return step.value;
}

function internSync<T>(write: PageWrite<T>, intern: InternPageRecordSync): T {
  let step = write.next();
  while (!step.done) step = write.next(intern(step.value.type, step.value.raw));
  return step.value;
}

function leInteger(size: 2 | 4, value: number): Uint8Array {
  const raw = new Uint8Array(size);
  if (size === 2) view(raw).setUint16(0, value, true);
  else view(raw).setUint32(0, value, true);
  return raw;
}

function bodyRecordBytes(length: number): number {
  if (length <= CHUNK_BYTES) return length + 1;
  return length + SHARD_ROOT_BYTES + Math.ceil(length / CHUNK_BYTES) * (REF_BYTES + 1);
}

function checkResidentLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) invalid("maxResidentBytes option");
}

function checkResident(required: number, limit: number, part: string): void {
  if (required > limit) {
    throw new RangeError(`Page ${part} needs ${required} bytes of resident budget (limit ${limit}). ` +
      "Reduce the data in this page or raise maxResidentBytes.");
  }
}

function pageResidentBytes(rawBytes: number, entityBytes: number): number {
  // Include source and owned page bytes, cell IDs and one copy, and source, owned and exported entity bytes.
  // Charge each BE occurrence, even when the original bytes or content address are shared.
  return 2 * (rawBytes + STATE_ID_BYTES) + 3 * entityBytes;
}

function dictionaryResidentBytes(length: number): number {
  // Count source and owned record bytes plus decoded UTF-16 pieces and their joined string.
  return 2 * bodyRecordBytes(length) + 4 * length;
}

function checkStateLength(length: number): void {
  if (length > MAX_STATE_CODE_UNITS) {
    throw new RangeError(`Page state exceeds ${MAX_STATE_CODE_UNITS} UTF-16 code units. Shorten the state string.`);
  }
}

// Dictionary and directory share the same envelope. Kind 0 holds the body inline.
// Kind 1 holds ordered type-matched refs to raw kind-2 slices of that same body.
// Fixed slice sizes give a single encoding and limit the graph to one sharding level.
class BodyWriter {
  readonly #type: number;
  readonly #length: number;
  readonly #digest: ReturnType<typeof sha256.create> | undefined;
  readonly #refs: PageRecordRef[] = [];
  #remaining: number;
  #chunk: Uint8Array;
  #offset = 1;

  constructor(type: number, length: number) {
    this.#type = type;
    this.#length = this.#remaining = length;
    this.#digest = length > CHUNK_BYTES ? sha256.create() : undefined;
    this.#chunk = this.#newChunk();
  }

  #newChunk(): Uint8Array {
    const chunk = new Uint8Array(1 + Math.min(this.#remaining, CHUNK_BYTES));
    if (this.#digest) chunk[0] = 2;
    return chunk;
  }

  *append(part: Uint8Array): PageWrite<void> {
    if (part.length > this.#remaining) invalid("logical body length");
    for (let at = 0; at < part.length;) {
      const length = Math.min(this.#chunk.length - this.#offset, part.length - at);
      this.#chunk.set(part.subarray(at, at + length), this.#offset);
      this.#offset += length;
      at += length;
      this.#remaining -= length;
      if (this.#digest && this.#offset === this.#chunk.length) {
        this.#digest.update(this.#chunk.subarray(1));
        this.#refs.push(yield* internRecord(this.#type, this.#chunk));
        if (this.#remaining > 0) {
          this.#chunk = this.#newChunk();
          this.#offset = 1;
        }
      }
    }
  }

  *finish(): PageWrite<PageRecordRef> {
    if (this.#remaining !== 0) invalid("logical body length");
    if (!this.#digest) return yield* internRecord(this.#type, this.#chunk);
    const root = new Uint8Array(SHARD_ROOT_BYTES + this.#refs.length * REF_BYTES);
    root[0] = 1;
    view(root).setBigUint64(1, BigInt(this.#length), true);
    root.set(this.#digest.digest(), 9);
    this.#refs.forEach((ref, index) => setRef(root, SHARD_ROOT_BYTES + index * REF_BYTES, ref));
    return yield* internRecord(this.#type, root);
  }
}

function* writeBody(type: number, length: number, parts: Iterable<Uint8Array>): PageWrite<PageRecordRef> {
  const writer = new BodyWriter(type, length);
  for (const part of parts) yield* writer.append(part);
  return yield* writer.finish();
}

// The decoder requests checked bytes from its driver and may also yield directory rows.
type ReadRequest = { ref: PageRecordRef; type: number };
type PageRead<T, Row = never> = Generator<ReadRequest | Row, T, Uint8Array>;

/** A cursor across fixed-size shard bodies. Finish verifies that the ordered digest matches. */
class BodyCursor {
  #chunk: Uint8Array = new Uint8Array();
  #offset = 0;
  #remaining: number;
  readonly #takeChunk: () => PageRead<Uint8Array | undefined>;

  constructor(length: number, takeChunk: () => PageRead<Uint8Array | undefined>) {
    this.#remaining = length;
    this.#takeChunk = takeChunk;
  }

  get remaining() { return this.#remaining; }

  *take(length: number): PageRead<Uint8Array> {
    if (length > this.#remaining) invalid("truncated logical body");
    this.#remaining -= length;
    if (this.#offset === this.#chunk.length) yield* this.#nextChunk();
    if (length <= this.#chunk.length - this.#offset) {
      const part = this.#chunk.subarray(this.#offset, this.#offset + length);
      this.#offset += length;
      return part;
    }
    const joined = new Uint8Array(length);
    for (let at = 0; at < length;) {
      const size = Math.min(length - at, this.#chunk.length - this.#offset);
      joined.set(this.#chunk.subarray(this.#offset, this.#offset + size), at);
      this.#offset += size;
      at += size;
      if (at < length) yield* this.#nextChunk();
    }
    return joined;
  }

  *takeText(length: number): PageRead<string> {
    // UTF-8 takes at most three bytes per UTF-16 code unit.
    checkStateLength(Math.ceil(length / 3));
    if (length > this.#remaining) invalid("truncated dictionary state");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const pieces = [];
    let codeUnits = 0;
    while (length > 0) {
      if (this.#offset === this.#chunk.length) yield* this.#nextChunk();
      const size = Math.min(length, this.#chunk.length - this.#offset);
      length -= size;
      const piece = decoder.decode(this.#chunk.subarray(this.#offset, this.#offset + size), { stream: length > 0 });
      codeUnits += piece.length;
      checkStateLength(codeUnits);
      pieces.push(piece);
      this.#offset += size;
      this.#remaining -= size;
    }
    return pieces.join("");
  }

  *finish(): PageRead<void> {
    if (this.#remaining || (yield* this.#takeChunk()) !== undefined) invalid("trailing logical body bytes");
  }

  *#nextChunk(): PageRead<void> {
    const chunk = yield* this.#takeChunk();
    if (!chunk) invalid("missing logical body chunk");
    this.#chunk = chunk;
    this.#offset = 0;
  }
}

function* readBody(ref: PageRecordRef, type: number, bodyBudget: number,
  checkBodySize?: (length: number) => void): PageRead<BodyCursor> {
  const raw = yield { ref, type };
  const maxBody = Math.min(bodyBudget, type === DIRECTORY ? MAX_DIRECTORY_BYTES : MAX_EXPANDED_BYTES);
  if (raw[0] === 0) {
    if (raw.length - 1 > maxBody) invalid("logical body expansion budget");
    checkBodySize?.(raw.length - 1);
    let body: Uint8Array | undefined = raw.subarray(1);
    return new BodyCursor(raw.length - 1, function* () {
      const chunk = body;
      body = undefined;
      return chunk;
    });
  }
  if (raw[0] !== 1 || raw.length < SHARD_ROOT_BYTES) invalid("logical body kind");
  const size = view(raw).getBigUint64(1, true);
  if (size <= BigInt(CHUNK_BYTES) || size > BigInt(maxBody)) invalid("sharded logical body length");
  const length = Number(size);
  checkBodySize?.(length);
  const count = Math.ceil(length / CHUNK_BYTES);
  if (raw.length !== SHARD_ROOT_BYTES + count * REF_BYTES) invalid("shard reference count");
  const refs = Array.from({ length: count }, (_, index) => {
    const ref = getRef(raw, SHARD_ROOT_BYTES + index * REF_BYTES, type);
    if (ref.rawBytes !== 1 + Math.min(CHUNK_BYTES, length - index * CHUNK_BYTES)) invalid("shard reference length");
    return ref;
  });
  const digest = sha256.create();
  let next = 0;
  return new BodyCursor(length, function* () {
    if (next === refs.length) {
      if (!digest.digest().every((byte, index) => byte === raw[9 + index])) invalid("ordered shard digest");
      return;
    }
    const chunk = yield { ref: refs[next++], type };
    if (chunk[0] !== 2) invalid("logical shard kind");
    const data = chunk.subarray(1);
    digest.update(data);
    return data;
  });
}

function pageOrder(a: ScenePageCoords, b: ScenePageCoords): number {
  return a.px - b.px || a.py - b.py || a.pz - b.pz;
}

function checkPageCoordinate(value: number): number {
  if (!Number.isSafeInteger(value) || value < MIN_PAGE_COORD || value > MAX_PAGE_COORD) invalid("page coordinate");
  return value + 0;
}

function directoryBodyBytes(count: number): number {
  const length = 4 + count * DIRECTORY_ROW_BYTES;
  if (!Number.isSafeInteger(count) || count < 0 || length > MAX_DIRECTORY_BYTES) invalid("directory size or count");
  return length;
}

function checkDirectoryEntry({ px, py, pz, page }: PageDirectoryEntry): PageDirectoryEntry {
  return { px: checkPageCoordinate(px), py: checkPageCoordinate(py), pz: checkPageCoordinate(pz), page: checkRef(page, PAGE) };
}

function directoryRow({ px, py, pz, page }: PageDirectoryEntry): Uint8Array {
  const row = new Uint8Array(DIRECTORY_ROW_BYTES);
  const fields = view(row);
  fields.setBigInt64(0, BigInt(px), true);
  fields.setBigInt64(8, BigInt(py), true);
  fields.setBigInt64(16, BigInt(pz), true);
  setRef(row, 24, page);
  return row;
}

function encodeDirectory(entries: readonly PageDirectoryEntry[]): PageWrite<PageRecordRef> {
  const length = directoryBodyBytes(entries.length);
  const sorted = Array.from(entries, checkDirectoryEntry).sort(pageOrder);
  for (let i = 1; i < sorted.length; i++) {
    if (pageOrder(sorted[i - 1], sorted[i]) === 0) invalid("duplicate directory page");
  }
  return writeBody(DIRECTORY, length, rows());

  function* rows(): Generator<Uint8Array> {
    yield leInteger(4, sorted.length);
    for (const entry of sorted) yield directoryRow(entry);
  }
}

/** Canonicalize signed numeric page order. Empty pages have no entries, even in an empty directory. */
export function writePageDirectory(entries: readonly PageDirectoryEntry[], intern: InternPageRecord): Promise<PageRecordRef> {
  return internAsync(encodeDirectory(entries), intern);
}

/** Bounded-memory counterpart to writePageDirectory. */
export function writePageDirectorySync(entries: readonly PageDirectoryEntry[], intern: InternPageRecordSync): PageRecordRef {
  return internSync(encodeDirectory(entries), intern);
}

/** Consume already sorted pages one at a time. A failed stream may leave interned shards without a root. */
export function writeOrderedPageDirectory(entries: Iterable<PageDirectoryEntry> | AsyncIterable<PageDirectoryEntry>,
  count: number, intern: InternPageRecord): Promise<PageRecordRef> {
  const length = directoryBodyBytes(count);
  return write();

  async function write(): Promise<PageRecordRef> {
    const writer = new BodyWriter(DIRECTORY, length);
    const rows = orderedDirectoryRows(count);
    await internAsync(writer.append(leInteger(4, count)), intern);
    for await (const value of entries) {
      await internAsync(writer.append(rows.encode(value)), intern);
    }
    rows.finish();
    return internAsync(writer.finish(), intern);
  }
}

/** Consume a synchronous iterable of already sorted pages one at a time. */
export function writeOrderedPageDirectorySync(entries: Iterable<PageDirectoryEntry>, count: number,
  intern: InternPageRecordSync): PageRecordRef {
  const writer = new BodyWriter(DIRECTORY, directoryBodyBytes(count));
  const rows = orderedDirectoryRows(count);
  internSync(writer.append(leInteger(4, count)), intern);
  for (const entry of entries) internSync(writer.append(rows.encode(entry)), intern);
  rows.finish();
  return internSync(writer.finish(), intern);
}

function orderedDirectoryRows(count: number) {
  let previous: PageDirectoryEntry | undefined;
  let seen = 0;
  return {
    encode(value: PageDirectoryEntry): Uint8Array {
      if (seen === count) invalid("directory row count");
      const entry = checkDirectoryEntry(value);
      if (previous && pageOrder(previous, entry) >= 0) invalid("directory page order");
      previous = entry;
      seen++;
      return directoryRow(entry);
    },
    finish() {
      if (seen !== count) invalid("directory row count");
    },
  };
}

function checkState(state: string): void {
  if (state === AIR) invalid("dictionary air state");
  readBlock({ x: 0, y: 0, z: 0, state });
}

// Well-formed UTF-8 byte order is Unicode scalar order. UTF-16's default sort
// would incorrectly order supplementary characters before some BMP characters.
function stateOrder(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length;) {
    const left = a.codePointAt(i)!;
    const right = b.codePointAt(i)!;
    if (left !== right) return left - right;
    i += left >= 0x10000 ? 2 : 1;
  }
  return a.length - b.length;
}

function stateByteLength(state: string): number {
  let length = 0;
  for (const char of state) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) invalid("dictionary UTF-8 state");
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return length;
}

type DictionaryState = { id: number; state: string; byteLength: number };

function canonicalPalette(ids: Uint16Array, palette: readonly string[], residentBase: number, maxResidentBytes: number): {
  states: DictionaryState[]; length: number;
} {
  if (!Array.isArray(palette) || palette.length > SCENE_PAGE_VOLUME) invalid("palette size");
  const used = new Set<number>();
  for (const id of ids) {
    if (id > palette.length) invalid("cell state index");
    if (id > 0) used.add(id);
  }
  const unique = new Set<string>();
  const states: DictionaryState[] = [];
  let length = 2;
  for (let index = 0; index < palette.length; index++) {
    const state = palette[index];
    if (typeof state !== "string") invalid("dictionary block state");
    checkStateLength(state.length);
    const isUsed = used.has(index + 1);
    const stateCost = isUsed ? dictionaryResidentBytes(length + 4 + state.length) : 2 * state.length;
    checkResident(residentBase + stateCost, maxResidentBytes, "state dictionary");
    checkState(state);
    if (unique.has(state)) invalid("duplicate dictionary state");
    unique.add(state);
    const byteLength = stateByteLength(state);
    if (!isUsed) continue;
    length += 4 + byteLength;
    if (length > MAX_EXPANDED_BYTES) invalid("dictionary size");
    checkResident(residentBase + dictionaryResidentBytes(length), maxResidentBytes, "state dictionary");
    states.push({ id: index + 1, state, byteLength });
  }
  states.sort((a, b) => stateOrder(a.state, b.state));
  const canonicalIds = new Uint16Array(palette.length + 1);
  states.forEach(({ id }, index) => { canonicalIds[id] = index + 1; });
  for (let index = 0; index < ids.length; index++) ids[index] = canonicalIds[ids[index]];
  return { states, length };
}

function* dictionaryParts(states: readonly DictionaryState[]): Generator<Uint8Array> {
  yield leInteger(2, states.length);
  for (const { state, byteLength } of states) {
    yield leInteger(4, byteLength);
    for (let start = 0; start < state.length;) {
      let end = Math.min(start + 65_536, state.length);
      const next = state.charCodeAt(end);
      if (next >= 0xdc00 && next <= 0xdfff) end--;
      yield utf8.encode(state.slice(start, end));
      start = end;
    }
  }
}

const PageKind = { Uniform: 0, Sparse: 1, U8: 2, U16: 3 } as const;
type PageKind = typeof PageKind[keyof typeof PageKind];

function pageKind(occupied: number, paletteSize: number): PageKind {
  if (occupied === SCENE_PAGE_VOLUME && paletteSize === 1) return PageKind.Uniform;
  const denseBytes = paletteSize <= 255 ? SCENE_PAGE_VOLUME : 2 * SCENE_PAGE_VOLUME;
  if (occupied * 4 <= denseBytes) return PageKind.Sparse;
  return paletteSize <= 255 ? PageKind.U8 : PageKind.U16;
}

function cellBytes(kind: number, count: number): number {
  switch (kind) {
    case PageKind.Uniform: return 2;
    case PageKind.Sparse: return count * 4;
    case PageKind.U8: return SCENE_PAGE_VOLUME;
    case PageKind.U16: return SCENE_PAGE_VOLUME * 2;
    default: return invalid("cell encoding kind");
  }
}

function checkLocalIndex(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= SCENE_PAGE_VOLUME) invalid("local index");
}

function checkEntity(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes.length > MIB) invalid("block entity length");
  // The type-5 payload is the original named Java NBT Compound, including its TAG_Compound byte.
  checkJavaCompound(bytes);
}

function orderEntities(input: readonly PageBlockEntity[], ids: Uint16Array): { ordered: PageBlockEntity[]; byteLength: number } {
  const seen = new Set<number>();
  let byteLength = 0;
  const ordered = Array.from(input, ({ index, bytes }) => {
    checkLocalIndex(index);
    if (!ids[index] || seen.has(index)) invalid("block entity on air or duplicate index");
    seen.add(index);
    if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes.length > MIB) invalid("block entity length");
    byteLength += bytes.length;
    return { index, bytes };
  }).sort((a, b) => a.index - b.index);
  return { ordered, byteLength };
}

function captureEntities(ordered: readonly PageBlockEntity[]): PageBlockEntity[] {
  const captured = new Map<Uint8Array, Uint8Array>();
  return ordered.map(({ index, bytes }) => {
    let snapshot = captured.get(bytes);
    if (!snapshot) {
      snapshot = new Uint8Array(bytes);
      checkEntity(snapshot);
      captured.set(bytes, snapshot);
    }
    return { index, bytes: snapshot };
  });
}

function writeCells(raw: Uint8Array, kind: PageKind, ids: Uint16Array): void {
  const fields = view(raw);
  if (kind === PageKind.Uniform) fields.setUint16(PAGE_HEADER_BYTES, ids[0], true);
  else if (kind === PageKind.U8) raw.set(ids, PAGE_HEADER_BYTES);
  else if (kind === PageKind.U16) ids.forEach((id, index) => fields.setUint16(PAGE_HEADER_BYTES + 2 * index, id, true));
  else {
    let offset = PAGE_HEADER_BYTES;
    ids.forEach((id, index) => {
      if (!id) return;
      fields.setUint16(offset, index, true);
      fields.setUint16(offset + 2, id, true);
      offset += 4;
    });
  }
}

function* encodePage(input: LocalPage,
  { maxResidentBytes = DEFAULT_PAGE_RESIDENT_BYTES }: PageResidentOptions): PageWrite<PageRecordRef | null> {
  checkResidentLimit(maxResidentBytes);
  if (!(input.stateIds instanceof Uint8Array || input.stateIds instanceof Uint16Array) ||
      input.stateIds.length !== SCENE_PAGE_VOLUME) invalid("state buffer");
  checkResident(pageResidentBytes(PAGE_HEADER_BYTES, 0), maxResidentBytes, "cell data");
  const ids = new Uint16Array(input.stateIds);
  const count = ids.reduce((total, id) => total + Number(id !== 0), 0);
  const sourceEntities = input.entities ?? [];
  if (!Array.isArray(sourceEntities) || sourceEntities.length > count) invalid("block entity count for occupied cells");
  const headerBytes = PAGE_HEADER_BYTES + sourceEntities.length * ENTITY_ROW_BYTES;
  checkResident(pageResidentBytes(headerBytes, 0), maxResidentBytes, "page metadata");
  const { ordered, byteLength } = orderEntities(sourceEntities, ids);
  const residentBase = pageResidentBytes(headerBytes, byteLength);
  checkResident(residentBase, maxResidentBytes, "block entities");
  const { states, length } = canonicalPalette(ids, input.palette, residentBase, maxResidentBytes);
  if (count === 0) return null;
  const kind = pageKind(count, states.length);
  const entityOffset = PAGE_HEADER_BYTES + cellBytes(kind, count);
  const rawBytes = headerBytes + cellBytes(kind, count);
  if (rawBytes + bodyRecordBytes(length) + byteLength > MAX_EXPANDED_BYTES) invalid("page expansion budget");
  checkResident(pageResidentBytes(rawBytes, byteLength) + dictionaryResidentBytes(length), maxResidentBytes, "payload");
  const entities = captureEntities(ordered);
  const raw = new Uint8Array(rawBytes);
  raw[0] = kind;
  const fields = view(raw);
  fields.setUint16(1, count, true);
  fields.setUint16(3, entities.length, true);
  writeCells(raw, kind, ids);
  setRef(raw, 5, yield* writeBody(DICTIONARY, length, dictionaryParts(states)));
  const entityRefs = new Map<Uint8Array, PageRecordRef>();
  for (const [row, { index, bytes }] of entities.entries()) {
    const offset = entityOffset + row * ENTITY_ROW_BYTES;
    fields.setUint16(offset, index, true);
    let ref = entityRefs.get(bytes);
    if (!ref) {
      ref = yield* internRecord(BLOCK_ENTITY, bytes);
      entityRefs.set(bytes, ref);
    }
    setRef(raw, offset + 2, ref);
  }
  return yield* internRecord(PAGE, raw);
}

/** Write one local page, its canonical dictionary and any block entities. Null denotes an empty page. */
export async function writePage(input: LocalPage, intern: InternPageRecord,
  options: PageResidentOptions = {}): Promise<PageRecordRef | null> {
  return internAsync(encodePage(input, options), intern);
}

/** Bounded-memory counterpart to writePage. */
export function writePageSync(input: LocalPage, intern: InternPageRecordSync,
  options: PageResidentOptions = {}): PageRecordRef | null {
  return internSync(encodePage(input, options), intern);
}

function* readDictionary(body: BodyCursor, expectedCount: number): PageRead<readonly string[]> {
  const count = view(yield* body.take(2)).getUint16(0, true);
  if (count !== expectedCount) invalid("dictionary size for page");
  const states = [];
  let previous: string | undefined;
  for (let i = 0; i < count; i++) {
    const length = view(yield* body.take(4)).getUint32(0, true);
    if (length === 0) invalid("empty dictionary state");
    const state = yield* body.takeText(length);
    if (previous !== undefined && stateOrder(previous, state) >= 0) invalid("dictionary state order");
    checkState(state);
    previous = state;
    states.push(state);
  }
  yield* body.finish();
  return Object.freeze(states);
}

function readCells(raw: Uint8Array, kind: number, count: number): Uint16Array {
  const fields = view(raw);
  const ids = new Uint16Array(SCENE_PAGE_VOLUME);
  if (kind === PageKind.Uniform) return ids.fill(fields.getUint16(PAGE_HEADER_BYTES, true));
  if (kind === PageKind.U8) {
    ids.set(raw.subarray(PAGE_HEADER_BYTES, PAGE_HEADER_BYTES + SCENE_PAGE_VOLUME));
  } else if (kind === PageKind.U16) {
    for (let i = 0; i < ids.length; i++) ids[i] = fields.getUint16(PAGE_HEADER_BYTES + i * 2, true);
  } else {
    let previous = -1;
    for (let i = 0; i < count; i++) {
      const offset = PAGE_HEADER_BYTES + i * 4;
      const index = fields.getUint16(offset, true);
      const id = fields.getUint16(offset + 2, true);
      checkLocalIndex(index);
      if (index <= previous || !id) invalid("sparse cell order or air entry");
      previous = index;
      ids[index] = id;
    }
  }
  return ids;
}

function parsePage(raw: Uint8Array) {
  if (raw.length < PAGE_HEADER_BYTES) invalid("page header");
  const fields = view(raw);
  const kind = raw[0];
  const count = fields.getUint16(1, true);
  const entities = fields.getUint16(3, true);
  if (count === 0 || count > SCENE_PAGE_VOLUME || entities > count) invalid("page cell or entity count");
  const entityOffset = PAGE_HEADER_BYTES + cellBytes(kind, count);
  if (raw.length !== entityOffset + entities * ENTITY_ROW_BYTES) invalid("page length");
  const ids = readCells(raw, kind, count);
  const used = new Set<number>();
  let occupied = 0;
  let highest = 0;
  for (const id of ids) {
    if (!id) continue;
    occupied++;
    used.add(id);
    highest = Math.max(highest, id);
  }
  if (occupied !== count || highest !== used.size || kind !== pageKind(occupied, highest)) invalid("noncanonical cell data");
  const entityRefs = [];
  let previous = -1;
  for (let row = 0; row < entities; row++) {
    const offset = entityOffset + row * ENTITY_ROW_BYTES;
    const index = fields.getUint16(offset, true);
    checkLocalIndex(index);
    if (index <= previous || !ids[index]) invalid("block entity order or air index");
    previous = index;
    entityRefs.push({ index, ref: getRef(raw, offset + 2, BLOCK_ENTITY) });
  }
  return { ids, count, highest, dictionary: getRef(raw, 5, DICTIONARY), entityRefs };
}

function createPageDecoder(maxExpandedBytes = MAX_EXPANDED_BYTES,
  { maxResidentBytes = DEFAULT_PAGE_RESIDENT_BYTES }: PageResidentOptions = {}) {
  if (!Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes < 1 || maxExpandedBytes > MAX_EXPANDED_BYTES) {
    invalid("reader expansion budget");
  }
  checkResidentLimit(maxResidentBytes);
  let remaining = maxExpandedBytes;

  function charge({ ref, type }: ReadRequest): PageRecordRef {
    const checked = checkRef(ref, type);
    remaining -= checked.rawBytes;
    if (remaining < 0) invalid("record expansion budget");
    return checked;
  }

  function* readPage(ref: PageRecordRef): PageRead<DecodedPage> {
    const checked = checkRef(ref, PAGE);
    checkResident(pageResidentBytes(checked.rawBytes, 0), maxResidentBytes, "cell data");
    const { ids, count, highest, dictionary, entityRefs } = parsePage(yield { ref: checked, type: PAGE });
    const entityBytes = entityRefs.reduce((total, { ref }) => total + ref.rawBytes, 0);
    const residentBase = pageResidentBytes(checked.rawBytes, entityBytes);
    checkResident(residentBase, maxResidentBytes, "block entities");
    const checkDictionary = (length: number) => {
      checkResident(residentBase + dictionaryResidentBytes(length), maxResidentBytes, "state dictionary");
    };
    // The root's wire length is a lower bound for the dictionary body plus its tag in either form.
    checkDictionary(dictionary.rawBytes - 1);
    const body = yield* readBody(dictionary, DICTIONARY, remaining, checkDictionary);
    const palette = yield* readDictionary(body, highest);
    const entities: PageBlockEntity[] = [];
    for (const { index, ref } of entityRefs) {
      const bytes = yield { ref, type: BLOCK_ENTITY };
      checkEntity(bytes);
      entities.push({ index, bytes });
    }
    return Object.freeze({
      palette,
      nonEmptyCount: count,
      stateIdAt(index: number) { checkLocalIndex(index); return ids[index]; },
      copyStateIds() { return ids.slice(); },
      copyBlockEntities() { return entities.map(({ index, bytes }) => ({ index, bytes: bytes.slice() })); },
    });
  }

  function* readDirectory(ref: PageRecordRef): PageRead<void, PageDirectoryEntry> {
    const body = yield* readBody(ref, DIRECTORY, remaining);
    const count = view(yield* body.take(4)).getUint32(0, true);
    if (body.remaining !== count * DIRECTORY_ROW_BYTES) invalid("directory row count");
    let previous: ScenePageCoords | undefined;
    for (let i = 0; i < count; i++) {
      const row = yield* body.take(DIRECTORY_ROW_BYTES);
      const fields = view(row);
      const coords = {
        px: checkPageCoordinate(Number(fields.getBigInt64(0, true))),
        py: checkPageCoordinate(Number(fields.getBigInt64(8, true))),
        pz: checkPageCoordinate(Number(fields.getBigInt64(16, true))),
      };
      if (previous && pageOrder(previous, coords) >= 0) invalid("directory page order");
      previous = coords;
      yield Object.freeze({ ...coords, page: getRef(row, 24, PAGE) });
    }
    yield* body.finish();
  }

  return { charge, readPage, readDirectory };
}

function captureRecord(ref: PageRecordRef, bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ref.rawBytes) invalid("missing record or returned length");
  return new Uint8Array(bytes);
}

/** All dereferences charge the session expansion budget. Each page also has its own resident budget.
 * Exhaust readDirectory to verify the digest. Use readPage to resolve its page references.
 */
export function createPageReader(readChecked: CheckedPageRecordReader, maxExpandedBytes?: number, options?: PageResidentOptions) {
  const decoder = createPageDecoder(maxExpandedBytes, options);

  async function readRecord(request: ReadRequest): Promise<Uint8Array> {
    const ref = decoder.charge(request);
    return captureRecord(ref, await readChecked(ref));
  }

  async function readPage(ref: PageRecordRef): Promise<DecodedPage> {
    const page = decoder.readPage(ref);
    let step = page.next();
    while (!step.done) step = page.next(await readRecord(step.value));
    return step.value;
  }

  async function* readDirectory(ref: PageRecordRef): AsyncGenerator<PageDirectoryEntry> {
    const directory = decoder.readDirectory(ref);
    let step = directory.next();
    while (!step.done) {
      if ("ref" in step.value) step = directory.next(await readRecord(step.value));
      else {
        yield step.value;
        step = directory.next();
      }
    }
  }

  return Object.freeze({ readPage, readDirectory });
}

/** Bounded-memory counterpart to createPageReader, with the same cumulative expansion budget.
 * Exhaust readDirectory to verify the digest. Use readPage to resolve its page references.
 */
export function createPageReaderSync(readChecked: CheckedPageRecordReaderSync, maxExpandedBytes?: number, options?: PageResidentOptions) {
  const decoder = createPageDecoder(maxExpandedBytes, options);

  function readRecord(request: ReadRequest): Uint8Array {
    const ref = decoder.charge(request);
    return captureRecord(ref, readChecked(ref));
  }

  function readPage(ref: PageRecordRef): DecodedPage {
    const page = decoder.readPage(ref);
    let step = page.next();
    while (!step.done) step = page.next(readRecord(step.value));
    return step.value;
  }

  function* readDirectory(ref: PageRecordRef): Generator<PageDirectoryEntry> {
    const directory = decoder.readDirectory(ref);
    let step = directory.next();
    while (!step.done) {
      if ("ref" in step.value) step = directory.next(readRecord(step.value));
      else {
        yield step.value;
        step = directory.next();
      }
    }
  }

  return Object.freeze({ readPage, readDirectory });
}
