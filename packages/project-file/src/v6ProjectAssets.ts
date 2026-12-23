import type { SceneBlock } from "../../core/src/index.ts";
import { SCENE_PAGE_VOLUME, scenePagePosition, type ScenePageCoords } from "../../core/src/renderProtocol.ts";
import { AIR, readBlock } from "../../core/src/sceneValues.ts";
import type { PortableAsset, PortableProject, PortableRecipe } from "./index.ts";
import { readInspection, type InspectionSettings } from "./inspection.ts";
import {
  createPageReader, createPageReaderSync, pageCellAddress, writeOrderedPageDirectory, writeOrderedPageDirectorySync,
  writePage, writePageSync, type DecodedPage, type LocalPage, type PageDirectoryEntry,
} from "./pageCodec.ts";
import { readScopedProgramOptions } from "./programRecipe.ts";
import {
  decodeReferenceBase64, isReferenceIdentifier, maxReferenceBytes, maxReferenceDimension, maxReferenceNodeBytes,
  readReferenceAssets, readReferenceMetadata, referenceAssetMetadata, type ReferenceAsset, type ReferenceAssetMetadata,
} from "./referenceAssets.ts";
import { storedSourceFormats, type StoredSourceFormat } from "./sourceFormat.ts";
import { DEFAULT_V6_FILE_LIMITS, type ByteSource } from "./v6Container.ts";
import type { V6BaseRecipeItem, V6ProjectManifest } from "./v6Manifest.ts";
import {
  canonicalJsonBytes, checkRecordRawLength, compareBytes, hashToBytes, MAX_V6_IO_BYTES,
  type RecordReader, type RecordRef,
} from "./v6Records.ts";
import {
  MAX_V6_SIDE_JSON_BYTES, MAX_V6_SIDE_JSON_VALUES, openV6SideBytes, openV6SideBytesSync, readV6SideJson, readV6SideJsonSync,
  readV6SideRefs, readV6SideRefsSync, V6_SIDE_DATA_TYPE, V6_SIDE_REF_TABLE_TYPE, writeV6SideBytes, writeV6SideBytesSync,
  writeV6SideJson, writeV6SideJsonSync, writeV6SideRefs, writeV6SideRefsSync, type InternSideRecord,
  type InternSideRecordSync, type VerifiedV6SideBytes, type VerifiedV6SideBytesSync,
} from "./v6SideRecords.ts";

type Ordered<T> = Iterable<T> | AsyncIterable<T>;
type Bytes = ByteSource | Uint8Array;
type ByteSourceSync = Omit<VerifiedV6SideBytesSync, "sha256">;
type Mode = "async" | "sync";
type Input<T, M extends Mode> = M extends "sync" ? Iterable<T> : Ordered<T>;
type Output<T, M extends Mode> = M extends "sync" ? Iterable<T> : AsyncIterable<T>;
type AssetBytes<M extends Mode> = Uint8Array | (M extends "sync" ? ByteSourceSync : ByteSource);
type VerifiedBytes<M extends Mode> = M extends "sync" ? VerifiedV6SideBytesSync : VerifiedV6SideBytes;
type ReadRecordSync = (ref: RecordRef) => Uint8Array;
type ManifestContext = Pick<V6ProjectManifest, "mode" | "size" | "sourceFormat">;
type Size = ManifestContext["size"];
type MarkerLookup = (marker: string) => boolean | Promise<boolean>;
type ArchiveRole = "workflowRun" | "workflowHistory" | "skillSnapshots" | "evidence";
type DirectList = "originals" | "attachments" | "sideRefs";
type Collection = "recipes" | "assets" | "referenceAssets" | Exclude<ArchiveRole, "workflowRun">;
type ItemRole = DirectList | Collection | "workflowBlobs";

export type V6ProjectAssetRefs = Pick<V6ProjectManifest, DirectList | Collection | "inspection" | "workflowRun">;
export type V6ProjectJson = null | boolean | number | string | readonly V6ProjectJson[] | V6ProjectJsonObject;
export interface V6ProjectJsonObject { readonly [key: string]: V6ProjectJson }
export type V6ProjectAssetPage = ScenePageCoords & LocalPage;
type VoxelAsset<M extends Mode> = Omit<PortableAsset, "blocks"> & {
  readonly pageCount: number; readonly pages: Input<V6ProjectAssetPage, M>;
};
export type V6ProjectVoxelAsset = VoxelAsset<"async">;
export type V6ProjectVoxelAssetSync = VoxelAsset<"sync">;
export type V6ProjectOriginal<B = Bytes> = Readonly<{
  id: string; name?: string; format?: StoredSourceFormat; primary?: true; bytes: B;
}>;
export type V6ProjectAttachment<B = Bytes> = Readonly<{ id: string; name?: string; mediaType?: string; bytes: B }>;
export type V6ProjectSideRef<B = Bytes> = Readonly<{ id: string; category: string } & (
  { kind: "metadata"; data: V6ProjectJsonObject } | { kind: "binary"; bytes: B }
)>;
export type V6ProjectReferenceAsset<B = Bytes> = ReferenceAssetMetadata & Readonly<{ bytes: B }>;
export type V6ProjectApprovalBinding = Readonly<{ id: string; binding: V6ProjectJsonObject }>;
type ArchiveItem<B, M extends Mode> = Readonly<{
  id: string;
  /** Original project, run, revision, candidate and digest fields supplied by the producer. */
  originalBinding: V6ProjectJsonObject & { readonly projectId: string };
  data: V6ProjectJsonObject;
  /** Recorded claims from the source project. The file grants no authority. */
  approvalBindings?: readonly V6ProjectApprovalBinding[];
  blobs?: Input<V6ProjectAttachment<B>, M>;
}>;
export type V6ProjectArchiveItem<B = Bytes> = ArchiveItem<B, "async">;

type SideData<B, M extends Mode> = Readonly<{
  recipes?: Input<PortableRecipe, M>;
  assets?: Input<VoxelAsset<M>, M>;
  originals?: Input<V6ProjectOriginal<B>, M>;
  attachments?: Input<V6ProjectAttachment<B>, M>;
  inspection?: InspectionSettings;
  referenceAssets?: Input<V6ProjectReferenceAsset<B>, M>;
  workflowRun?: ArchiveItem<B, M>;
  workflowHistory?: Input<ArchiveItem<B, M>, M>;
  skillSnapshots?: Input<ArchiveItem<B, M>, M>;
  evidence?: Input<ArchiveItem<B, M>, M>;
  sideRefs?: Input<V6ProjectSideRef<B>, M>;
}>;

type AssetsInput<M extends Mode> = ManifestContext & SideData<AssetBytes<M>, M>;
type AssetsOutput<M extends Mode> = SideData<VerifiedBytes<M>, M> & Readonly<{ readonlyReason: null }>;
export type V6ProjectAssetsInput = AssetsInput<"async">;
export type V6ProjectAssetsInputSync = AssetsInput<"sync">;
/** Ordered sequences can be traversed again while the verified record source remains pinned. */
export type ReadV6ProjectAssets = AssetsOutput<"async">;
export type ReadV6ProjectAssetsSync = AssetsOutput<"sync">;
export interface V6ProjectAssetsOptions {
  readonly signal?: AbortSignal;
  /** Full-mode recipes require a lookup across the retained path, including redo. */
  readonly hasRecipeMarker?: MarkerLookup;
  /** Aggregate raw-byte work, including repeated reference occurrences and verification reads. */
  readonly maxExpandedBytes?: bigint;
  readonly maxItems?: number;
  readonly maxIdentityBytes?: number;
  readonly maxMetadataBytes?: number;
  readonly maxResidentBytes?: number;
}
interface ReadV6ProjectAssetsOptions extends V6ProjectAssetsOptions {
  /** Observe the exact item address after payload and marker validation, during the verification pass only. */
  readonly visitRecipeItem?: (item: V6BaseRecipeItem) => void;
}
type V6ProjectAssetsOptionsSync = Omit<V6ProjectAssetsOptions, "hasRecipeMarker"> & {
  readonly hasRecipeMarker?: (marker: string) => boolean;
};
export type ReadV6ProjectAssetsOptionsSync = V6ProjectAssetsOptionsSync & Pick<ReadV6ProjectAssetsOptions, "visitRecipeItem">;
type ApprovalSelection<T> = (role: ArchiveRole, item: Pick<V6ProjectArchiveItem, "id" | "originalBinding">,
  approval: V6ProjectApprovalBinding) => T;
export interface WriteV6ProjectAssetsOptions extends V6ProjectAssetsOptions {
  readonly current?: Readonly<{
    /** Effective links supplied by the caller's pinned cursor. */
    retainRecipeMarker?: MarkerLookup;
    /** If absent, current export omits all explicit approval bindings. */
    retainApprovalBinding?: ApprovalSelection<boolean | Promise<boolean>>;
  }>;
}
export type WriteV6ProjectAssetsOptionsSync = V6ProjectAssetsOptionsSync & {
  readonly current?: Readonly<{
    retainRecipeMarker?: (marker: string) => boolean;
    retainApprovalBinding?: ApprovalSelection<boolean>;
  }>;
};

const PAGE_DIRECTORY = 2;
const ID_LIMIT = 512;
const TITLE_LIMIT = 1024;
const IDENTITY_BYTES = 32 * 1024 ** 2;
const arrayRoleTag = (role: Collection) => `project.${role}@1`;
const itemTag = (role: ItemRole) => `project.${role}.item@1`;

function invalid(field: string): never {
  throw new TypeError(`Invalid v6 project ${field}`);
}

function object(value: unknown, field: string, keys?: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(field);
  if (keys && Object.keys(value).some(key => !keys.includes(key))) invalid(`${field} fields`);
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, max = ID_LIMIT): string {
  if (typeof value !== "string" || value.length > max || !value.trim() || /[\u0000\uD800-\uDFFF]/u.test(value)) invalid(field);
  return value;
}

function whole(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid(field);
  return value + 0;
}

function format(value: unknown): StoredSourceFormat | undefined {
  if (value === undefined) return;
  if (!storedSourceFormats.includes(value as StoredSourceFormat)) invalid("original format");
  return value as StoredSourceFormat;
}

function typedRef(value: unknown, type: number, field: string): RecordRef {
  const ref = object(value, field, ["type", "hash", "rawBytes"]);
  if (ref.type !== type || typeof ref.hash !== "string") invalid(field);
  hashToBytes(ref.hash);
  const rawBytes = whole(ref.rawBytes, field, 1);
  checkRecordRawLength(type, rawBytes);
  return { type, hash: ref.hash, rawBytes };
}

function validateContext({ mode, size, sourceFormat }: ManifestContext, originals: unknown): void {
  if (mode !== "full" && mode !== "current") invalid("asset selection mode");
  format(sourceFormat);
  if (sourceFormat !== undefined && originals === undefined) invalid("source format without originals");
  for (const axis of ["width", "height", "length"] as const) whole(size?.[axis], `size ${axis}`, 1);
}

class ScanBudget {
  readonly maxItems: number;
  readonly maxExpandedBytes: bigint;
  readonly metaOptions: { signal?: AbortSignal; maxExpandedBytes: bigint };
  readonly #signal?: AbortSignal;
  readonly #identityLimit: number;
  #identityBytes = 0;
  #items = 0;
  #remaining: number;

  constructor(options: V6ProjectAssetsOptions) {
    this.#signal = options.signal;
    const max = DEFAULT_V6_FILE_LIMITS.maxExpandedBytes;
    this.maxExpandedBytes = options.maxExpandedBytes ?? max;
    if (typeof this.maxExpandedBytes !== "bigint" || this.maxExpandedBytes < 1n || this.maxExpandedBytes > max) {
      invalid("side expanded byte limit");
    }
    this.maxItems = whole(options.maxItems ?? DEFAULT_V6_FILE_LIMITS.maxRecords, "side item limit", 0, DEFAULT_V6_FILE_LIMITS.maxRecords);
    this.#identityLimit = whole(options.maxIdentityBytes ?? IDENTITY_BYTES, "side identity byte limit", 0, IDENTITY_BYTES);
    const meta = whole(options.maxMetadataBytes ?? MAX_V6_SIDE_JSON_BYTES, "side metadata byte limit", 1, MAX_V6_SIDE_JSON_BYTES);
    this.#remaining = Number(this.maxExpandedBytes);
    this.metaOptions = { signal: options.signal, maxExpandedBytes: BigInt(Math.min(meta, this.#remaining)) };
    this.#signal?.throwIfAborted();
  }

  chargeBytes(rawBytes: number): void {
    this.checkBytes(rawBytes);
    this.#remaining -= rawBytes;
  }

  checkBytes(rawBytes: number): void {
    if (rawBytes > this.#remaining) throw new RangeError("v6 project side graph exceeds its expanded byte budget");
  }

  countItem(): void {
    if (++this.#items > this.maxItems) throw new RangeError("v6 project side graph exceeds its item budget");
    this.#signal?.throwIfAborted();
  }

  reserveIdentity(bytes: number): void {
    if (this.#identityBytes + bytes > this.#identityLimit) throw new RangeError("v6 project side graph exceeds its identity working set");
    this.#identityBytes += bytes;
  }

  releaseIdentity(bytes: number): void {
    this.#identityBytes -= bytes;
  }
}

// Only the I/O drivers decide how to resolve a codec operation. The operation
// itself defines the record order, canonical payloads and validation.
type Result<T> = T | Promise<T>;
type IOResult<T, M extends Mode> = M extends "sync" ? T : Result<T>;
type Operation<T> = Generator<unknown, T, unknown>;

function* resolve<T>(result: Result<T>): Operation<T> {
  return (yield result) as T;
}

function runSync<T>(operation: Operation<T>): T {
  let step = operation.next();
  while (!step.done) step = operation.next(step.value);
  return step.value;
}

async function runAsync<T>(operation: Operation<T>): Promise<T> {
  let step = operation.next();
  while (!step.done) step = operation.next(await step.value);
  return step.value;
}

type IOConfig = ReturnType<typeof ioConfig>;
type BinarySource = { readonly length: bigint; read(offset: bigint, length: number): Result<Uint8Array> };

type WriteIO<M extends Mode> = IOConfig & {
  json(kind: string, value: unknown): IOResult<RecordRef, M>;
  bytes(value: unknown, field: string): IOResult<RecordRef, M>;
  list<T>(role: ItemRole, input: Input<T, M>, item: ItemWriter<T>, finish?: () => void): IOResult<RecordRef, M>;
  directory(input: Input<V6ProjectAssetPage, M>, count: number, metadata: AssetMetadata): IOResult<RecordRef, M>;
};

type ReadIO<M extends Mode> = IOConfig & {
  json(ref: RecordRef, kind: string): IOResult<unknown, M>;
  bytes(ref: RecordRef, limit: bigint, verify?: (source: VerifiedBytes<M>) => Operation<void>): IOResult<VerifiedBytes<M>, M>;
  items<T>(role: ItemRole, root: RecordRef, item: ItemReader<T>, finish?: () => void): Output<T, M>;
  sequence<T>(collect: () => Operation<Output<T, M>>): Output<T, M>;
  drain(items: Output<unknown, M>): IOResult<void, M>;
  pages<T>(root: RecordRef, asset: AssetMetadata, count: number, map: (entry: PageDirectoryEntry, page: DecodedPage) => T): Output<T, M>;
  forTraversal(): ReadIO<M>;
};

function ioConfig(options: V6ProjectAssetsOptions) {
  const budget = new ScanBudget(options);
  const side = { signal: options.signal, maxExpandedBytes: budget.maxExpandedBytes };
  return { budget, side, refOptions: { ...side, expectedType: V6_SIDE_DATA_TYPE, maxRefs: budget.maxItems } };
}

function writer(save: InternSideRecord, options: WriteV6ProjectAssetsOptions): WriteIO<"async"> {
  const config = ioConfig(options);
  const { budget, side, refOptions } = config;
  const { signal } = options;
  const intern: InternSideRecord = async (type, raw) => {
    signal?.throwIfAborted();
    budget.chargeBytes(raw.length);
    const ref = await save(type, raw);
    signal?.throwIfAborted();
    return ref;
  };
  return {
    ...config,
    bytes(value, field) {
      const source = byteSource(value, field);
      return writeV6SideBytes({ length: source.length, async read(offset, length) { return source.read(offset, length); } }, intern, side);
    },
    json: (kind: string, value: unknown) => writeV6SideJson({ kind, value }, intern, budget.metaOptions),
    list: (role, input, item, finish) => writeV6SideRefs(writeItems(role, input, budget, item, finish), intern, refOptions),
    directory: (input, count, metadata) => writeOrderedPageDirectory(writeAssetPages(input, metadata, budget,
      (page, observe) => writePage(page, (type, raw) => {
        observe(type, raw);
        return intern(type, raw);
      }, options), signal), count, intern),
  };
}

function writerSync(save: InternSideRecordSync, options: WriteV6ProjectAssetsOptionsSync): WriteIO<"sync"> {
  const config = ioConfig(options);
  const { budget, side, refOptions } = config;
  const { signal } = options;
  const intern: InternSideRecordSync = (type, raw) => {
    signal?.throwIfAborted();
    budget.chargeBytes(raw.length);
    const ref = save(type, raw);
    signal?.throwIfAborted();
    return ref;
  };
  return {
    ...config,
    bytes: (value, field) => writeV6SideBytesSync(byteSourceSync(value, field), intern, side),
    json: (kind, value) => writeV6SideJsonSync({ kind, value }, intern, budget.metaOptions),
    list: (role, input, item, finish) => writeV6SideRefsSync(writeItemsSync(role, input, budget, item, finish), intern, refOptions),
    directory: (input, count, metadata) => writeOrderedPageDirectorySync(writeAssetPagesSync(input, metadata, budget,
      (page, observe) => writePageSync(page, (type, raw) => {
        observe(type, raw);
        return intern(type, raw);
      }, options), signal), count, intern),
  };
}

function reader(load: RecordReader, options: V6ProjectAssetsOptions): ReadIO<"async"> {
  const config = ioConfig(options);
  const { budget, side, refOptions } = config;
  const { signal } = options;
  const readStable: RecordReader = async ref => {
    signal?.throwIfAborted();
    const bytes = await load(ref);
    signal?.throwIfAborted();
    return bytes;
  };
  const read: RecordReader = ref => {
    budget.chargeBytes(ref.rawBytes);
    return readStable(ref);
  };
  return {
    ...config,
    async json(ref, kind) { return jsonValue(await readV6SideJson(ref, read, budget.metaOptions), kind); },
    async bytes(ref, maxExpandedBytes, verify) {
      let opening = true;
      const source = await openV6SideBytes(ref, item => opening ? read(item) : readStable(item), { ...side, maxExpandedBytes });
      // Async views can keep reading from the stable pin after the eager walk.
      opening = false;
      if (verify) await runAsync(verify(source));
      return seekable(source);
    },
    items: (role, root, item, finish) => readItems(role, readV6SideRefs(root, read, refOptions), budget,
      async ref => jsonValue(await readV6SideJson(ref, read, budget.metaOptions), itemTag(role)), item, finish),
    sequence: collect => ({ async *[Symbol.asyncIterator]() { yield* await runAsync(collect()); } }),
    drain,
    pages: (root, asset, count, map) => scanAssetPages(root, asset, count, createPageReader(read, Number(side.maxExpandedBytes), options), map),
    forTraversal: () => reader(load, options),
  };
}

function readerSync(load: ReadRecordSync, options: V6ProjectAssetsOptionsSync): ReadIO<"sync"> {
  const config = ioConfig(options);
  const { budget, side, refOptions } = config;
  const { signal } = options;
  const read: ReadRecordSync = ref => {
    signal?.throwIfAborted();
    budget.chargeBytes(ref.rawBytes);
    const bytes = load(ref);
    signal?.throwIfAborted();
    return bytes;
  };
  const io: ReadIO<"sync"> = {
    ...config,
    json: (ref, kind) => jsonValue(readV6SideJsonSync(ref, read, budget.metaOptions), kind),
    bytes(ref, maxExpandedBytes, verify) {
      const source = openV6SideBytesSync(ref, read, { ...side, maxExpandedBytes });
      if (verify) runSync(verify(source));
      return seekable(source);
    },
    items: (role, root, item, finish) => readItemsSync(role, readV6SideRefsSync(root, read, refOptions), budget,
      ref => jsonValue(readV6SideJsonSync(ref, read, budget.metaOptions), itemTag(role)), item, finish),
    sequence: collect => ({ *[Symbol.iterator]() { yield* runSync(collect()); } }),
    drain(items) { for (const _ of items) { /* Check every reachable payload. */ } },
    pages: (root, asset, count, map) => scanAssetPagesSync(root, asset, count, createPageReaderSync(read, Number(side.maxExpandedBytes), options), map),
    // The bounded adapter shares one meter across verification and DTO expansion,
    // including repeated refs, nested iterators and reads through returned ranges.
    forTraversal: () => io,
  };
  return io;
}

function jsonValue(value: unknown, kind: string): unknown {
  const envelope = object(value, kind, ["kind", "value"]);
  if (envelope.kind !== kind || !Object.hasOwn(envelope, "value")) invalid(`${kind} record kind`);
  return envelope.value;
}

class Identities {
  readonly #seen = new Set<string>();
  readonly #budget: ScanBudget;
  readonly #role: string;
  #bytes = 0;
  constructor(budget: ScanBudget, role: string) {
    this.#budget = budget;
    this.#role = role;
  }
  add(id: string, retainedBytes = 0): void {
    if (this.#seen.has(id)) invalid(`${this.#role} duplicate identity ${id}`);
    const bytes = 64 + 2 * id.length + retainedBytes;
    this.#budget.reserveIdentity(bytes);
    this.#bytes += bytes;
    this.#seen.add(id);
  }
  close(): void {
    this.#budget.releaseIdentity(this.#bytes);
    this.#seen.clear();
  }
}

type ItemWriter<T> = (item: T, identities: Identities) => Operation<RecordRef | undefined>;
type ItemReader<T> = (value: unknown, identities: Identities, ref: RecordRef) => Operation<T>;

async function* writeItems<T>(role: ItemRole, input: Ordered<T>, budget: ScanBudget, item: ItemWriter<T>, finish?: () => void) {
  const ids = new Identities(budget, role);
  try {
    for await (const row of input) {
      budget.countItem();
      const ref = await runAsync(item(row, ids));
      if (ref) yield ref;
    }
    finish?.();
  } finally {
    ids.close();
  }
}

function* writeItemsSync<T>(role: ItemRole, input: Iterable<T>, budget: ScanBudget, item: ItemWriter<T>, finish?: () => void) {
  const ids = new Identities(budget, role);
  try {
    for (const row of input) {
      budget.countItem();
      const ref = runSync(item(row, ids));
      if (ref) yield ref;
    }
    finish?.();
  } finally {
    ids.close();
  }
}

async function* readItems<T>(role: ItemRole, refs: AsyncIterable<RecordRef>, budget: ScanBudget,
  json: (ref: RecordRef) => Promise<unknown>, item: ItemReader<T>, finish?: () => void): AsyncGenerator<T> {
  const ids = new Identities(budget, role);
  try {
    for await (const ref of refs) {
      budget.countItem();
      yield await runAsync(item(await json(ref), ids, ref));
    }
    finish?.();
  } finally {
    ids.close();
  }
}

function* readItemsSync<T>(role: ItemRole, refs: Iterable<RecordRef>, budget: ScanBudget,
  json: (ref: RecordRef) => unknown, item: ItemReader<T>, finish?: () => void): Generator<T> {
  const ids = new Identities(budget, role);
  try {
    for (const ref of refs) {
      budget.countItem();
      yield runSync(item(json(ref), ids, ref));
    }
    finish?.();
  } finally {
    ids.close();
  }
}

function* writeCollection<T, M extends Mode>(role: Collection, input: Input<T, M>, io: WriteIO<M>, item: ItemWriter<T>): Operation<RecordRef> {
  const items = yield* resolve(io.list(role, input, item));
  return yield* resolve(io.json(arrayRoleTag(role), { items }));
}

function* readCollection<T, M extends Mode>(role: Collection, root: RecordRef, io: ReadIO<M>, item: ItemReader<T>): Operation<Output<T, M>> {
  const { items } = object(yield* resolve(io.json(root, arrayRoleTag(role))), role, ["items"]);
  return io.items(role, typedRef(items, V6_SIDE_REF_TABLE_TYPE, role), item);
}

function byteSource(value: unknown, field: string): BinarySource {
  if (value instanceof Uint8Array) {
    return { length: BigInt(value.length), read(offset, length) { return value.subarray(Number(offset), Number(offset) + length); } };
  }
  if (!value || typeof value !== "object" || !("read" in value) || typeof value.read !== "function" ||
      !("length" in value) || typeof value.length !== "bigint" || value.length < 0n) invalid(`${field} byte source`);
  return value as BinarySource;
}

function byteSourceSync(value: unknown, field: string): ByteSourceSync {
  // The side byte codec checks the result of every synchronous range read.
  return byteSource(value, field) as ByteSourceSync;
}

function seekable<T>(source: { length: bigint; sha256: string; read(offset: bigint, length: number): T }) {
  return {
    length: source.length, sha256: source.sha256,
    read(offset: bigint, length: number) {
      if (length > MAX_V6_IO_BYTES) throw new RangeError("Read v6 project side bytes in ranges of at most 64 KiB");
      return source.read(offset, length);
    },
  };
}

function openBytes<M extends Mode>(value: unknown, io: ReadIO<M>, field: string, max?: number,
  verify?: (source: VerifiedBytes<M>) => Operation<void>): Result<VerifiedBytes<M>> {
  const limit = max === undefined ? io.side.maxExpandedBytes : BigInt(max);
  return io.bytes(typedRef(value, V6_SIDE_DATA_TYPE, `${field} binary table`),
    limit < io.side.maxExpandedBytes ? limit : io.side.maxExpandedBytes, verify);
}

function originalMetadata(row: Record<string, unknown>, ids: Identities): Omit<V6ProjectOriginal, "bytes"> {
  const id = text(row.id, "original identity");
  ids.add(id);
  const sourceFormat = format(row.format);
  if (row.primary !== undefined && row.primary !== true) invalid("original primary flag");
  return { id, ...(row.name !== undefined && { name: text(row.name, "original name", TITLE_LIMIT) }),
    ...(sourceFormat && { format: sourceFormat }), ...(row.primary && { primary: true }) };
}

function primaryOriginal(sourceFormat: StoredSourceFormat | undefined) {
  let found = false;
  return {
    add(original: Omit<V6ProjectOriginal, "bytes">) {
      if (!original.primary) return;
      if (found || original.format !== sourceFormat) invalid("primary original identity or source format mismatch");
      found = true;
    },
    finish() {
      if (sourceFormat !== undefined && !found) invalid("source format without a primary original");
    },
  };
}

function attachmentMetadata(value: unknown, ids: Identities, role: string): Omit<V6ProjectAttachment, "bytes"> {
  const { id: rawId, name, mediaType } = object(value, role, ["id", "name", "mediaType", "bytes"]);
  const id = text(rawId, `${role} identity`);
  ids.add(id);
  if (mediaType !== undefined && (typeof mediaType !== "string" || mediaType.length > 255 ||
      !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/u.test(mediaType))) invalid(`${role} media type`);
  return { id, ...(name !== undefined && { name: text(name, `${role} name`, TITLE_LIMIT) }),
    ...(mediaType !== undefined && { mediaType }) };
}

function writeAttachments<M extends Mode>(role: "attachments" | "workflowBlobs",
  rows: Input<V6ProjectAttachment<AssetBytes<M>>, M>, io: WriteIO<M>) {
  return io.list(role, rows, function* (row, ids) {
    const metadata = attachmentMetadata(row, ids, role);
    const bytes = yield* resolve(io.bytes(row.bytes, role));
    return yield* resolve(io.json(itemTag(role), { ...metadata, bytes }));
  });
}

function readAttachments<M extends Mode>(role: "attachments" | "workflowBlobs", root: RecordRef, io: ReadIO<M>) {
  return io.items(role, root, function* (value, ids) {
    const metadata = attachmentMetadata(value, ids, role);
    const bytes = yield* resolve(openBytes((value as Record<string, unknown>).bytes, io, role));
    return { ...metadata, bytes };
  });
}

function sideMetadata(row: Record<string, unknown>, ids: Identities) {
  const id = text(row.id, "side reference identity");
  ids.add(id);
  return { id, category: text(row.category, "side reference category") };
}

function sideReference(value: unknown, ids: Identities): V6ProjectSideRef<unknown> {
  const row = object(value, "side reference", ["id", "category", "kind", "data", "bytes"]);
  const metadata = sideMetadata(row, ids);
  if (row.kind === "metadata" && row.bytes === undefined) {
    return { ...metadata, kind: row.kind, data: object(row.data, "side reference data") as V6ProjectJsonObject };
  }
  if (row.kind !== "binary" || row.data !== undefined) invalid("side reference kind");
  return { ...metadata, kind: row.kind, bytes: row.bytes };
}

function writeSideRefs<M extends Mode>(rows: Input<V6ProjectSideRef<AssetBytes<M>>, M>, io: WriteIO<M>) {
  return io.list("sideRefs", rows, function* (value, ids) {
    const row = sideReference(value, ids);
    const payload = row.kind === "metadata" ? row : { ...row, bytes: yield* resolve(io.bytes(row.bytes, "side reference")) };
    return yield* resolve(io.json(itemTag("sideRefs"), payload));
  });
}

function readSideRefs<M extends Mode>(root: RecordRef, io: ReadIO<M>): Output<V6ProjectSideRef<VerifiedBytes<M>>, M> {
  return io.items("sideRefs", root, function* (value, ids) {
    const row = sideReference(value, ids);
    if (row.kind === "metadata") return row;
    return { ...row, bytes: yield* resolve(openBytes(row.bytes, io, "side reference")) };
  });
}

function writeOriginals<M extends Mode>(rows: Input<V6ProjectOriginal<AssetBytes<M>>, M>, io: WriteIO<M>, sourceFormat?: StoredSourceFormat) {
  const primary = primaryOriginal(sourceFormat);
  return io.list("originals", rows, function* (value, ids) {
    const row = object(value, "original", ["id", "name", "format", "primary", "bytes"]);
    const metadata = originalMetadata(row, ids);
    primary.add(metadata);
    const bytes = yield* resolve(io.bytes(row.bytes, "original"));
    return yield* resolve(io.json(itemTag("originals"), { ...metadata, bytes }));
  }, primary.finish);
}

function readOriginals<M extends Mode>(root: RecordRef, io: ReadIO<M>, sourceFormat?: StoredSourceFormat) {
  const primary = primaryOriginal(sourceFormat);
  return io.items("originals", root, function* (value, ids) {
    const row = object(value, "original", ["id", "name", "format", "primary", "bytes"]);
    const metadata = originalMetadata(row, ids);
    primary.add(metadata);
    const bytes = yield* resolve(openBytes(row.bytes, io, "original"));
    return { ...metadata, bytes };
  }, primary.finish);
}

function point(value: unknown, size: Size, label: string) {
  const { x, y, z } = object(value, label, ["x", "y", "z"]);
  return { x: whole(x, `${label} x`, 0, size.width - 1), y: whole(y, `${label} y`, 0, size.height - 1),
    z: whole(z, `${label} z`, 0, size.length - 1) };
}

function recipeBox(value: unknown, size: Size) {
  const row = object(value, "recipe box", ["from", "to"]);
  const from = point(row.from, size, "recipe box start"), to = point(row.to, size, "recipe box end");
  if (from.x > to.x || from.y > to.y || from.z > to.z) invalid("recipe box order");
  return { from, to };
}

function recipeSource(row: Record<string, unknown>) {
  const { source, engine, catalogHash, options } = row;
  if (source === "program") {
    if (engine !== "scoped_v2" || typeof catalogHash !== "string") invalid("recipe program engine or catalog hash");
    hashToBytes(catalogHash);
    return { source, engine, catalogHash, options: readScopedProgramOptions(options) } as const;
  }
  if ((source !== undefined && source !== "gmv1") || engine !== undefined || catalogHash !== undefined || options !== undefined) {
    invalid("recipe source");
  }
  return source === "gmv1" ? { source } as const : {};
}

function recipe(value: unknown, size: Size, ids: Identities): PortableRecipe {
  const { marker, recipe: body } = object(value, "recipe link", ["marker", "recipe"]);
  if (typeof marker !== "string" || !/^program-[a-f0-9]{64}$/u.test(marker) || marker.length !== 72) invalid("recipe marker");
  ids.add(marker);
  const row = object(body, "recipe", ["code", "seed", "parts", "source", "engine", "catalogHash", "options"]);
  const { code } = row;
  if (typeof code !== "string" || !code.trim() || code.length > 160_000) invalid("recipe code");
  const seed = whole(row.seed, "recipe seed", 0, 0xffffffff);
  if (!Array.isArray(row.parts) || row.parts.length > 256) invalid("recipe parts");
  const paths = new Set<string>();
  const parts = Array.from(row.parts, value => {
    const { name, bounds, own, writes } = object(value, "recipe part", ["name", "bounds", "own", "writes"]);
    const path = text(name, "recipe part path", 240);
    if (paths.has(path) || path.split("/").some(segment => !segment || segment.trim() !== segment || segment.length > 80)) {
      invalid("recipe part path");
    }
    paths.add(path);
    return { name: path, bounds: recipeBox(bounds, size), writes: whole(writes, "recipe part writes", 1),
      ...(own !== undefined && { own: recipeBox(own, size) }) };
  });
  return { marker, recipe: { code, seed, parts, ...recipeSource(row) } };
}

function* checkRecipeMarker(marker: string, context: ManifestContext, options: V6ProjectAssetsOptions): Operation<void> {
  if (context.mode === "full" && !options.hasRecipeMarker) invalid("full recipe links require a history marker lookup");
  if (options.hasRecipeMarker && (yield* resolve(options.hasRecipeMarker(marker))) !== true) invalid(`orphan recipe marker ${marker}`);
  options.signal?.throwIfAborted();
}

function writeRecipes<M extends Mode>(rows: Input<PortableRecipe, M>, context: ManifestContext, io: WriteIO<M>,
  options: WriteV6ProjectAssetsOptions) {
  return writeCollection("recipes", rows, io, function* (value, ids) {
    const link = recipe(value, context.size, ids);
    yield* checkRecipeMarker(link.marker, context, options);
    if (context.mode === "current") {
      const select = options.current?.retainRecipeMarker;
      if (!select) invalid("current recipes require an explicit cursor marker selection");
      const retain = yield* resolve(select(link.marker));
      options.signal?.throwIfAborted();
      if (retain !== true) return;
    }
    return yield* resolve(io.json(itemTag("recipes"), link));
  });
}

function assertNormalized(value: unknown, normalized: unknown, field: string): void {
  if (compareBytes(canonicalJsonBytes(value), canonicalJsonBytes(normalized)) !== 0) invalid(`${field} canonical fields`);
}

function normalizedRecipe(value: unknown, size: Size, ids: Identities): PortableRecipe {
  const link = recipe(value, size, ids);
  assertNormalized(value, link, "recipe");
  return link;
}

/** Decode one item whose collection membership has already been established by the caller. */
export async function readV6ProjectRecipeItem(ref: RecordRef, size: Size, read: RecordReader,
  options: Pick<V6ProjectAssetsOptions, "signal"> = {}): Promise<PortableRecipe> {
  const io = reader(read, options);
  io.budget.countItem();
  const ids = new Identities(io.budget, "recipes");
  try {
    const value = await io.json(typedRef(ref, V6_SIDE_DATA_TYPE, "recipe"), itemTag("recipes"));
    return normalizedRecipe(value, size, ids);
  } finally {
    ids.close();
  }
}

function readRecipes<M extends Mode>(root: RecordRef, context: ManifestContext, io: ReadIO<M>, verify: boolean,
  options: ReadV6ProjectAssetsOptions) {
  return readCollection("recipes", root, io, function* (value, ids, ref) {
    const link = normalizedRecipe(value, context.size, ids);
    if (verify) {
      yield* checkRecipeMarker(link.marker, context, options);
      options.visitRecipeItem?.({ marker: link.marker, recipe: { ...ref, type: V6_SIDE_DATA_TYPE } });
    }
    return link;
  });
}

const assetFields = ["id", "title", "width", "height", "length", "version", "lineageId", "sourceId",
  "sourceProjectId", "sourceProjectTitle", "sourceVersion", "created"] as const;
type AssetMetadata = Omit<PortableAsset, "blocks">;

function assetMetadata(row: Record<string, unknown>): AssetMetadata {
  const { height, version, lineageId, sourceId, sourceProjectId, sourceProjectTitle, sourceVersion, created } = row;
  if (sourceId === undefined && (sourceProjectId !== undefined || sourceProjectTitle !== undefined || sourceVersion !== undefined)) {
    invalid("asset source identity");
  }
  return {
    id: text(row.id, "asset identity"), title: text(row.title, "asset title", TITLE_LIMIT),
    width: whole(row.width, "asset width", 1), length: whole(row.length, "asset length", 1),
    ...(height !== undefined && { height: whole(height, "asset height", 1) }),
    ...(version !== undefined && { version: whole(version, "asset version", 1) }),
    ...(lineageId !== undefined && { lineageId: text(lineageId, "asset lineage") }),
    ...(sourceId !== undefined && { sourceId: text(sourceId, "asset source ID") }),
    ...(sourceProjectId !== undefined && { sourceProjectId: text(sourceProjectId, "asset source project ID") }),
    ...(sourceProjectTitle !== undefined && { sourceProjectTitle: text(sourceProjectTitle, "asset source project title", TITLE_LIMIT) }),
    ...(sourceVersion !== undefined && { sourceVersion: whole(sourceVersion, "asset source version", 1) }),
    ...(created !== undefined && { created: whole(created, "asset creation time") }),
  };
}

function assetIdentities() {
  const lineages = new Map<string, { title: string; versions: Set<number> }>();
  return (asset: AssetMetadata, ids: Identities) => {
    ids.add(`asset:${asset.id}`);
    const lineage = asset.lineageId ?? asset.id;
    let group = lineages.get(lineage);
    if (!group) {
      ids.add(`lineage:${lineage}`, 128 + 2 * asset.title.length);
      group = { title: asset.title, versions: new Set() };
      lineages.set(lineage, group);
    }
    const version = asset.version ?? 1;
    if (group.title !== asset.title || group.versions.has(version)) invalid(`asset lineage title or duplicate version for ${asset.id}`);
    group.versions.add(version);
  };
}

function pageBounds(coords: ScenePageCoords, stateIdAt: (index: number) => number, bounds: AssetMetadata): void {
  const { px, py, pz } = coords;
  const maxY = bounds.height === undefined ? Number.MAX_SAFE_INTEGER : bounds.height - 1;
  if (![px, py, pz].every(Number.isSafeInteger) || px < 0 || py < 0 || pz < 0 ||
      px > Math.floor((bounds.width - 1) / 16) || py > Math.floor(maxY / 16) ||
      pz > Math.floor((bounds.length - 1) / 16)) invalid(`asset ${bounds.id} page outside bounds (${px},${py},${pz})`);
  if (16 * px + 15 < bounds.width && 16 * py + 15 <= maxY && 16 * pz + 15 < bounds.length) return;
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    if (!stateIdAt(index)) continue;
    const { x, y, z } = scenePagePosition(coords, index);
    if (x >= bounds.width || y > maxY || z >= bounds.length) invalid(`asset ${bounds.id} occupied cell outside bounds (${x},${y},${z})`);
  }
}

type SavePage<T> = (page: LocalPage, observe: (type: number, raw: Uint8Array) => void) => T;

function* writeAssetPage(page: V6ProjectAssetPage, asset: AssetMetadata, budget: ScanBudget,
  save: SavePage<Result<RecordRef | null>>, signal?: AbortSignal): Operation<PageDirectoryEntry> {
  signal?.throwIfAborted();
  const { px, py, pz, stateIds } = page;
  if (!(stateIds instanceof Uint8Array || stateIds instanceof Uint16Array) || stateIds.length !== SCENE_PAGE_VOLUME) {
    invalid(`asset ${asset.id} page state IDs`);
  }
  pageBounds(page, index => stateIds[index], asset);
  let storedEntityBytes = 0;
  const ref = yield* resolve(save(page, (type, raw) => {
    if (type === 5) storedEntityBytes += raw.length;
  }));
  if (!ref) invalid(`empty page in asset ${asset.id}`);
  // A single page can refer to one encoded entity record at several cells.
  const entityBytes = page.entities?.reduce((total, { bytes }) => total + bytes.length, 0) ?? 0;
  budget.chargeBytes(entityBytes - storedEntityBytes);
  return { px, py, pz, page: ref };
}

async function* writeAssetPages(input: Ordered<V6ProjectAssetPage>, metadata: AssetMetadata, budget: ScanBudget,
  save: SavePage<Promise<RecordRef | null>>, signal?: AbortSignal) {
  for await (const page of input) yield await runAsync(writeAssetPage(page, metadata, budget, save, signal));
}

function* writeAssetPagesSync(input: Iterable<V6ProjectAssetPage>, metadata: AssetMetadata, budget: ScanBudget,
  save: SavePage<RecordRef | null>, signal?: AbortSignal) {
  for (const page of input) yield runSync(writeAssetPage(page, metadata, budget, save, signal));
}

function pageCounter(asset: AssetMetadata, pageCount: number) {
  let count = 0;
  const label = `asset ${asset.id} page count`;
  return {
    next() { if (++count > pageCount) invalid(label); },
    finish() { if (count !== pageCount) invalid(label); },
  };
}

async function* scanAssetPages<T>(root: RecordRef, asset: AssetMetadata, pageCount: number, pages: ReturnType<typeof createPageReader>,
  map: (entry: PageDirectoryEntry, page: DecodedPage) => T) {
  const count = pageCounter(asset, pageCount);
  for await (const entry of pages.readDirectory(root)) {
    count.next();
    const page = await pages.readPage(entry.page);
    pageBounds(entry, page.stateIdAt, asset);
    yield map(entry, page);
  }
  count.finish();
}

function* scanAssetPagesSync<T>(root: RecordRef, asset: AssetMetadata, pageCount: number, pages: ReturnType<typeof createPageReaderSync>,
  map: (entry: PageDirectoryEntry, page: DecodedPage) => T) {
  const count = pageCounter(asset, pageCount);
  for (const entry of pages.readDirectory(root)) {
    count.next();
    const page = pages.readPage(entry.page);
    pageBounds(entry, page.stateIdAt, asset);
    yield map(entry, page);
  }
  count.finish();
}

function writeAssets<M extends Mode>(rows: Input<VoxelAsset<M>, M>, io: WriteIO<M>) {
  const identity = assetIdentities();
  return writeCollection("assets", rows, io, function* (value, ids) {
    const metadata = assetMetadata(object(value, "asset", [...assetFields, "pageCount", "pages"]));
    identity(metadata, ids);
    const pageCount = whole(value.pageCount, `asset ${metadata.id} page count`, 1);
    const pageDirectory = yield* resolve(io.directory(value.pages, pageCount, metadata));
    return yield* resolve(io.json(itemTag("assets"), { ...metadata, pageCount, pageDirectory }));
  });
}

function readAssets<M extends Mode>(root: RecordRef, io: ReadIO<M>, verify: boolean) {
  const identity = assetIdentities();
  return readCollection("assets", root, io, function* (value, ids) {
    const row = object(value, "asset", [...assetFields, "pageCount", "pageDirectory"]);
    const metadata = assetMetadata(row);
    identity(metadata, ids);
    const pageDirectory = typedRef(row.pageDirectory, PAGE_DIRECTORY, "asset page directory");
    const pageCount = whole(row.pageCount, `asset ${metadata.id} page count`, 1);
    if (verify) yield* resolve(io.drain(io.pages(pageDirectory, metadata, pageCount, () => {})));
    const pages = io.sequence(function* () {
      return io.forTraversal().pages(pageDirectory, metadata, pageCount, ({ px, py, pz }, page) => ({
        px, py, pz, palette: page.palette, stateIds: page.copyStateIds(), entities: page.copyBlockEntities(),
      }));
    });
    return { ...metadata, pageCount, pages };
  });
}

const referenceFields = ["nodeId", "refId", "mimeType", "width", "height", "byteLength", "sha256", "sourceUrl", "facing", "crop"] as const;

function referenceMetadata(row: Record<string, unknown>): ReferenceAssetMetadata {
  const { nodeId, refId, sha256, mimeType } = row;
  if (!isReferenceIdentifier(nodeId) || !isReferenceIdentifier(refId) || mimeType !== "image/png" || typeof sha256 !== "string") {
    invalid("reference asset identity or PNG metadata");
  }
  hashToBytes(sha256);
  return { nodeId, refId, sha256, mimeType, ...readReferenceMetadata(row),
    width: whole(row.width, "reference image width", 1, maxReferenceDimension),
    height: whole(row.height, "reference image height", 1, maxReferenceDimension),
    byteLength: whole(row.byteLength, "reference image byte length", 1, maxReferenceBytes) };
}

function referenceQuota() {
  const nodes = new Map<string, number>();
  return ({ refId, nodeId, byteLength }: ReferenceAssetMetadata, ids: Identities) => {
    ids.add(`reference:${refId}`);
    const previous = nodes.get(nodeId);
    if (previous === undefined) ids.add(`node:${nodeId}`);
    const used = (previous ?? 0) + byteLength;
    if (used > maxReferenceNodeBytes) invalid(`reference image ${nodeId} byte quota`);
    nodes.set(nodeId, used);
  };
}

function* readPngBytes(source: BinarySource, length: number, signal?: AbortSignal): Operation<Uint8Array> {
  whole(length, "reference image byte length", 1, maxReferenceBytes);
  signal?.throwIfAborted();
  if (source.length !== BigInt(length)) invalid("reference image byte length");
  const bytes = new Uint8Array(length);
  for (let offset = 0; offset < length;) {
    signal?.throwIfAborted();
    const size = Math.min(length - offset, MAX_V6_IO_BYTES);
    const chunk = yield* resolve(source.read(BigInt(offset), size));
    signal?.throwIfAborted();
    if (!(chunk instanceof Uint8Array) || chunk.length !== size) invalid("reference image byte source length");
    bytes.set(chunk, offset);
    offset += size;
  }
  return bytes;
}

function pngBase64(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?(): string };
  if (native.toBase64) return native.toBase64();
  let text = "";
  // A multiple of three keeps padding confined to the final slice.
  const stride = 3 * 4096;
  for (let i = 0; i < bytes.length; i += stride) text += btoa(String.fromCharCode(...bytes.subarray(i, i + stride)));
  return text;
}

function writeReferences<M extends Mode>(rows: Input<V6ProjectReferenceAsset<AssetBytes<M>>, M>, io: WriteIO<M>) {
  const quota = referenceQuota();
  return writeCollection("referenceAssets", rows, io, function* (value, ids) {
    const metadata = referenceMetadata(object(value, "reference asset", [...referenceFields, "bytes"]));
    quota(metadata, ids);
    io.budget.checkBytes(metadata.byteLength);
    const bytes = yield* readPngBytes(byteSource(value.bytes, "reference image"), metadata.byteLength, io.side.signal);
    readReferenceAssets([{ ...metadata, base64: pngBase64(bytes) }]);
    const binary = yield* resolve(io.bytes(bytes, "reference image"));
    return yield* resolve(io.json(itemTag("referenceAssets"), { ...metadata, bytes: binary }));
  });
}

function readReferences<M extends Mode>(root: RecordRef, io: ReadIO<M>) {
  const quota = referenceQuota();
  return readCollection("referenceAssets", root, io, function* (value, ids) {
    const row = object(value, "reference asset", [...referenceFields, "bytes"]);
    const metadata = referenceMetadata(row);
    quota(metadata, ids);
    const bytes = yield* resolve(openBytes(row.bytes, io, "reference image", metadata.byteLength, function* (binary) {
      if (binary.sha256 !== metadata.sha256) invalid("reference image SHA-256");
      const payload = yield* readPngBytes(binary, metadata.byteLength, io.side.signal);
      readReferenceAssets([{ ...metadata, base64: pngBase64(payload) }]);
    }));
    return { ...metadata, bytes };
  });
}

function archiveTag(role: ArchiveRole): string {
  return role === "workflowRun" ? "project.workflowRun@1" : itemTag(role);
}

function archiveMetadata(row: Record<string, unknown>, role: ArchiveRole, budget: ScanBudget): Omit<V6ProjectArchiveItem, "blobs"> {
  const binding = object(row.originalBinding, `${role} original binding`);
  text(binding.projectId, `${role} original project identity`);
  const approvalBindings = row.approvalBindings === undefined ? undefined : readApprovalBindings(row.approvalBindings, role, budget);
  return { id: text(row.id, `${role} identity`), originalBinding: binding as V6ProjectArchiveItem["originalBinding"],
    data: object(row.data, `${role} data`) as V6ProjectJsonObject,
    ...(approvalBindings !== undefined && { approvalBindings }) };
}

function readApprovalBindings(value: unknown, role: ArchiveRole, budget: ScanBudget): V6ProjectApprovalBinding[] {
  if (!Array.isArray(value) || value.length > MAX_V6_SIDE_JSON_VALUES) invalid(`${role} approval binding list`);
  const ids = new Identities(budget, `${role} approval`);
  try {
    const result: V6ProjectApprovalBinding[] = [];
    for (const approval of value) {
      budget.countItem();
      const row = object(approval, `${role} approval`, ["id", "binding"]);
      const id = text(row.id, `${role} approval identity`);
      ids.add(id);
      result.push({ id, binding: object(row.binding, `${role} approval binding`) as V6ProjectJsonObject });
    }
    return result;
  } finally {
    ids.close();
  }
}

function* selectedApprovals(role: ArchiveRole, item: Omit<V6ProjectArchiveItem, "blobs">,
  context: ManifestContext, options: WriteV6ProjectAssetsOptions): Operation<readonly V6ProjectApprovalBinding[] | undefined> {
  if (context.mode === "full") return item.approvalBindings;
  const retain = options.current?.retainApprovalBinding;
  if (!retain || !item.approvalBindings) return;
  const selected: V6ProjectApprovalBinding[] = [];
  const source = { id: item.id, originalBinding: item.originalBinding };
  for (const approval of item.approvalBindings) {
    options.signal?.throwIfAborted();
    if ((yield* resolve(retain(role, source, approval))) === true) selected.push(approval);
  }
  return selected.length ? selected : undefined;
}

const archiveFields = ["id", "originalBinding", "data", "approvalBindings", "blobs"];

function* writeArchiveItem<M extends Mode>(role: ArchiveRole, item: ArchiveItem<AssetBytes<M>, M>, context: ManifestContext,
  io: WriteIO<M>, options: WriteV6ProjectAssetsOptions, ids?: Identities): Operation<RecordRef> {
  const metadata = archiveMetadata(object(item, role, archiveFields), role, io.budget);
  ids?.add(metadata.id);
  const approvalBindings = yield* selectedApprovals(role, metadata, context, options);
  options.signal?.throwIfAborted();
  const blobs = item.blobs === undefined ? undefined : yield* resolve(writeAttachments("workflowBlobs", item.blobs, io));
  const { id, originalBinding, data } = metadata;
  return yield* resolve(io.json(archiveTag(role), {
    id, originalBinding, data, ...(approvalBindings && { approvalBindings }), ...(blobs && { blobs }),
  }));
}

function* readArchiveItem<M extends Mode>(role: ArchiveRole, value: unknown, io: ReadIO<M>, verify: boolean,
  ids?: Identities): Operation<ArchiveItem<VerifiedBytes<M>, M>> {
  const row = object(value, role, archiveFields);
  const metadata = archiveMetadata(row, role, io.budget);
  ids?.add(metadata.id);
  if (row.blobs === undefined) return metadata;
  const root = typedRef(row.blobs, V6_SIDE_REF_TABLE_TYPE, `${role} binary items`);
  if (verify) yield* resolve(io.drain(readAttachments("workflowBlobs", root, io)));
  return { ...metadata, blobs: io.sequence(function* () { return readAttachments("workflowBlobs", root, io.forTraversal()); }) };
}

async function drain(items: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of items) { /* Verify before exposing a new iterator. */ }
}

function* verifiedSequence<T, M extends Mode>(ref: RecordRef | undefined, io: ReadIO<M>,
  sequence: (ref: RecordRef, io: ReadIO<M>, verify: boolean) => Operation<Output<T, M>>): Operation<Output<T, M> | undefined> {
  if (ref === undefined) return;
  yield* resolve(io.drain(yield* sequence(ref, io, true)));
  return io.sequence(() => sequence(ref, io.forTraversal(), false));
}

/** Stage side data from a stable source. Discard the stage if any record or logical validation fails. */
export async function writeV6ProjectAssets(input: V6ProjectAssetsInput, intern: InternSideRecord,
  options: WriteV6ProjectAssetsOptions = {}): Promise<V6ProjectAssetRefs> {
  return runAsync(writeAssetsGraph(input, writer(intern, options), options));
}

/** Stage assets from a bounded memory source using the same canonical record order. */
export function writeV6ProjectAssetsSync(input: V6ProjectAssetsInputSync, intern: InternSideRecordSync,
  options: WriteV6ProjectAssetsOptionsSync = {}): V6ProjectAssetRefs {
  return runSync(writeAssetsGraph(input, writerSync(intern, options), options));
}

function* writeAssetsGraph<M extends Mode>(input: AssetsInput<M>, io: WriteIO<M>,
  options: WriteV6ProjectAssetsOptions): Operation<V6ProjectAssetRefs> {
  validateContext(input, input.originals);
  const refs: Partial<Record<keyof V6ProjectAssetRefs, RecordRef>> = {};
  if (input.recipes !== undefined) refs.recipes = yield* writeRecipes(input.recipes, input, io, options);
  if (input.assets !== undefined) refs.assets = yield* writeAssets(input.assets, io);
  if (input.originals !== undefined) refs.originals = yield* resolve(writeOriginals(input.originals, io, input.sourceFormat));
  if (input.attachments !== undefined) refs.attachments = yield* resolve(writeAttachments("attachments", input.attachments, io));
  if (input.inspection !== undefined) refs.inspection = yield* resolve(io.json("project.inspection@1", readInspection(input.inspection)));
  if (input.referenceAssets !== undefined) refs.referenceAssets = yield* writeReferences(input.referenceAssets, io);
  if (input.workflowRun !== undefined) {
    io.budget.countItem();
    refs.workflowRun = yield* writeArchiveItem("workflowRun", input.workflowRun, input, io, options);
  }
  for (const role of ["workflowHistory", "skillSnapshots", "evidence"] as const) {
    const rows = input[role];
    if (rows !== undefined) refs[role] = yield* writeCollection(role, rows, io,
      (item, ids) => writeArchiveItem(role, item, input, io, options, ids));
  }
  if (input.sideRefs !== undefined) refs.sideRefs = yield* resolve(writeSideRefs(input.sideRefs, io));
  options.signal?.throwIfAborted();
  return refs;
}

/** Deeply verify the owned roles before publication. The caller checks physical orphans against its complete project walk. */
export async function readV6ProjectAssets(manifest: V6ProjectManifest, readRecord: RecordReader,
  options: ReadV6ProjectAssetsOptions = {}): Promise<ReadV6ProjectAssets> {
  return runAsync(readAssetsGraph(manifest, reader(readRecord, options), options));
}

/** Verify all asset records before returning views that share the bounded read budget. */
export function readV6ProjectAssetsSync(manifest: V6ProjectManifest, readRecord: ReadRecordSync,
  options: ReadV6ProjectAssetsOptionsSync = {}): ReadV6ProjectAssetsSync {
  return runSync(readAssetsGraph(manifest, readerSync(readRecord, options), options));
}

function* readAssetsGraph<M extends Mode>(manifest: V6ProjectManifest, io: ReadIO<M>,
  options: ReadV6ProjectAssetsOptions): Operation<AssetsOutput<M>> {
  validateContext(manifest, manifest.originals);
  const recipes = yield* verifiedSequence(manifest.recipes, io, (root, io, verify) => readRecipes(root, manifest, io, verify, options));
  const assets = yield* verifiedSequence(manifest.assets, io, readAssets);
  const originals = yield* verifiedSequence(manifest.originals, io, function* (root, io) {
    return readOriginals(root, io, manifest.sourceFormat);
  });
  const attachments = yield* verifiedSequence(manifest.attachments, io, function* (root, io) {
    return readAttachments("attachments", root, io);
  });
  const inspection = manifest.inspection && (yield* readProjectInspection(manifest.inspection, io));
  const referenceAssets = yield* verifiedSequence(manifest.referenceAssets, io, readReferences);
  const workflowRun = manifest.workflowRun && (yield* readProjectRun(manifest.workflowRun, io));
  const archived: Partial<Record<Exclude<ArchiveRole, "workflowRun">, Output<ArchiveItem<VerifiedBytes<M>, M>, M>>> = {};
  for (const role of ["workflowHistory", "skillSnapshots", "evidence"] as const) {
    const rows = yield* verifiedSequence(manifest[role], io, (root, io, verify) => readCollection(role, root, io,
      (value, ids) => readArchiveItem(role, value, io, verify, ids)));
    if (rows) archived[role] = rows;
  }
  const sideRefs = yield* verifiedSequence(manifest.sideRefs, io, function* (root, io) { return readSideRefs(root, io); });
  options.signal?.throwIfAborted();
  return { readonlyReason: null, ...archived, ...(recipes && { recipes }), ...(assets && { assets }),
    ...(originals && { originals }), ...(attachments && { attachments }), ...(inspection && { inspection }),
    ...(referenceAssets && { referenceAssets }), ...(workflowRun && { workflowRun }), ...(sideRefs && { sideRefs }) };
}

function* readProjectRun<M extends Mode>(ref: RecordRef, io: ReadIO<M>) {
  io.budget.countItem();
  const value = yield* resolve(io.json(ref, archiveTag("workflowRun")));
  return yield* readArchiveItem("workflowRun", value, io, true);
}

function* readProjectInspection<M extends Mode>(ref: RecordRef, io: ReadIO<M>): Operation<InspectionSettings> {
  const value = yield* resolve(io.json(ref, "project.inspection@1"));
  const result = readInspection(value);
  assertNormalized(value, result, "inspection");
  return result;
}

type PortableSideData = Pick<PortableProject, "size" | "source" | "sourceFormat" | "recipes" | "assets" | "inspection" | "referenceAssets">;
const PORTABLE_ASSET_BLOCK_LIMIT = 10_000_000;

function comparePage(left: ScenePageCoords, right: ScenePageCoords): number {
  return left.px - right.px || left.py - right.py || left.pz - right.pz;
}

/** Adapt bounded PortableProject DTOs without consulting their scene history or archive budgets. */
export function projectAssetsFromPortable(project: PortableSideData, mode: ManifestContext["mode"], signal?: AbortSignal): V6ProjectAssetsInput {
  return portableSideData(project, mode, signal);
}

/** The DTO, including its originals and lazy page views, needs no asynchronous input. */
export function projectAssetsFromPortableSync(project: PortableSideData, mode: ManifestContext["mode"],
  signal?: AbortSignal): V6ProjectAssetsInputSync {
  return portableSideData(project, mode, signal);
}

function portableSideData(project: PortableSideData, mode: ManifestContext["mode"], signal?: AbortSignal) {
  const { size, source, sourceFormat, recipes, assets, inspection, referenceAssets } = project;
  signal?.throwIfAborted();
  if (source !== undefined && !(source instanceof Uint8Array)) invalid("portable original byte source");
  if (!Array.isArray(assets)) invalid("portable asset list");
  return { mode, size, ...(sourceFormat !== undefined && { sourceFormat }),
    ...(source !== undefined && { originals: [{ id: "source", primary: true, format: sourceFormat, bytes: source }] }),
    ...(recipes !== undefined && { recipes }), ...(inspection !== undefined && { inspection }),
    assets: { *[Symbol.iterator]() {
      for (const asset of assets) yield portableAssetPages(asset, signal);
    } },
    ...(referenceAssets !== undefined && { referenceAssets: { *[Symbol.iterator]() {
      for (const reference of referenceAssets) {
        signal?.throwIfAborted();
        yield { ...referenceAssetMetadata(reference), bytes: decodeReferenceBase64(reference.base64) };
      }
    } } }),
  } satisfies V6ProjectAssetsInputSync;
}

/** For the in-memory adapter only. Page-native callers supply the ordered directory directly. */
export function portableAssetPages(asset: PortableAsset, signal?: AbortSignal): V6ProjectVoxelAssetSync {
  const { blocks, ...metadata } = asset;
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > PORTABLE_ASSET_BLOCK_LIMIT) invalid("portable asset block count");
  const bounds = assetMetadata(metadata);
  const order = new Uint32Array(blocks.length);
  const address = ({ x, y, z }: SceneBlock) => pageCellAddress(x, y, z);
  for (let index = 0; index < blocks.length; index++) {
    signal?.throwIfAborted();
    const { x, y, z, state, entity } = readPortableBlock(blocks[index]);
    if (x < 0 || x >= bounds.width || y < 0 || (bounds.height !== undefined && y >= bounds.height) || z < 0 || z >= bounds.length) {
      invalid(`asset ${bounds.id} block outside bounds (${x},${y},${z})`);
    }
    if (state === AIR || (entity !== undefined && !(entity instanceof Uint8Array))) invalid(`asset ${bounds.id} block state or typed entity`);
    order[index] = index;
  }
  order.sort((a, b) => {
    signal?.throwIfAborted();
    const left = address(blocks[a]), right = address(blocks[b]);
    return comparePage(left, right) || left.index - right.index;
  });
  let pageCount = 0;
  let previous: ReturnType<typeof address> | undefined;
  for (const index of order) {
    signal?.throwIfAborted();
    const cell = address(blocks[index]);
    if (!previous || comparePage(previous, cell)) pageCount++;
    else if (previous.index === cell.index) invalid(`asset ${bounds.id} duplicate block coordinate`);
    previous = cell;
  }
  return { ...bounds, pageCount, pages: { [Symbol.iterator]: pages } };

  function* pages(): Generator<V6ProjectAssetPage> {
    for (let start = 0; start < order.length;) {
      signal?.throwIfAborted();
      const { px, py, pz } = address(blocks[order[start]]);
      const coords = { px, py, pz };
      const stateIds = new Uint16Array(SCENE_PAGE_VOLUME);
      const palette: string[] = [];
      const dictionary = new Map<string, number>();
      const entities: { index: number; bytes: Uint8Array }[] = [];
      while (start < order.length) {
        const block = blocks[order[start]];
        const cell = address(block);
        if (comparePage(coords, cell)) break;
        let id = dictionary.get(block.state);
        if (id === undefined) {
          id = palette.push(block.state);
          dictionary.set(block.state, id);
        }
        stateIds[cell.index] = id;
        if (block.entity !== undefined) entities.push({ index: cell.index, bytes: block.entity });
        start++;
      }
      yield { ...coords, stateIds, palette, entities };
    }
  }
}

function readPortableBlock(value: unknown): SceneBlock {
  const { x, y, z, state, entity } = object(value, "portable asset block");
  return { ...readBlock({ x, y, z, state }), ...(entity !== undefined && { entity: entity as Uint8Array }) };
}

/** Bridge a verified voxel asset to block consumers without materializing the entire asset. */
export async function* iterateV6AssetBlocks({ pages }: V6ProjectVoxelAsset): AsyncGenerator<SceneBlock> {
  for await (const page of pages) yield* assetPageBlocks(page);
}

export function* iterateV6AssetBlocksSync({ pages }: V6ProjectVoxelAssetSync): IterableIterator<SceneBlock> {
  for (const page of pages) yield* assetPageBlocks(page);
}

function* assetPageBlocks(page: V6ProjectAssetPage): IterableIterator<SceneBlock> {
  const entities = new Map(page.entities?.map(({ index, bytes }) => [index, bytes]));
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    const id = page.stateIds[index];
    if (!id) continue;
    const entity = entities.get(index);
    yield { ...scenePagePosition(page, index), state: page.palette[id - 1], ...(entity !== undefined && { entity }) };
  }
}

/** Compatibility conversion for one already verified, bounded PNG. */
export async function portableReferenceAsset(reference: V6ProjectReferenceAsset<VerifiedV6SideBytes>,
  signal?: AbortSignal): Promise<ReferenceAsset> {
  return runAsync(referenceDTO(reference, signal));
}

export function portableReferenceAssetSync(reference: V6ProjectReferenceAsset<VerifiedV6SideBytesSync>,
  signal?: AbortSignal): ReferenceAsset {
  return runSync(referenceDTO(reference, signal));
}

function* referenceDTO({ bytes, ...metadata }: V6ProjectReferenceAsset<BinarySource>, signal?: AbortSignal): Operation<ReferenceAsset> {
  const png = yield* readPngBytes(bytes, metadata.byteLength, signal);
  return { ...metadata, base64: pngBase64(png) };
}
