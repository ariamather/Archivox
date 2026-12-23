import { createPageReader, type PageDirectoryEntry, type DecodedPage } from "./pageCodec.ts";
import {
  DEFAULT_V6_FILE_LIMITS, openV6Container, SeenRecords, V6_PAGE_MAGIC, writeV6RecordStream,
  type ByteSink, type ByteSource, type FileLimits,
} from "./v6Container.ts";
import {
  canonicalJsonBytes, checkRecordRawLength, compareBytes, hashToBytes, parseCanonicalJson,
  sameRecordRef, type Hash, type RecordReader, type RecordRef,
} from "./v6Records.ts";

type XYZ = readonly [number, number, number];
export type PageBundleBounds = Readonly<{ min: XYZ; max: XYZ }>;

type PageBundleManifest = Readonly<{
  version: 1;
  bounds: PageBundleBounds;
  origin: XYZ;
  pageRoot: RecordRef;
}>;

export type PageBundle = PageBundleManifest & Readonly<{
  readRecord: RecordReader;
  readonlyReason?: string | null;
}>;

export type OpenedPageBundle = PageBundle & Readonly<{
  contentId: Hash;
  optionalFlags: number;
  readonlyReason: string | null;
}>;

export type PageBundleOptions = Readonly<{
  limits?: Partial<FileLimits>;
  maxResidentBytes?: number;
}>;

export type VerifyPageRootOptions = Readonly<{
  bounds?: PageBundleBounds;
  maxExpandedBytes?: number;
  maxResidentBytes?: number;
  signal?: AbortSignal;
}>;

const MANIFEST = 1;
const PAGE_DIRECTORY = 2;
const PAGE_SIZE = 16;
const PAGE_VOLUME = PAGE_SIZE ** 3;

function invalid(field: string): never {
  throw new TypeError(`Invalid PageBundle ${field}`);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function xyz(value: unknown, field: string): XYZ {
  if (!Array.isArray(value) || value.length !== 3 ||
      ![value[0], value[1], value[2]].every(Number.isSafeInteger)) invalid(field);
  return Object.freeze([value[0] + 0, value[1] + 0, value[2] + 0] as const);
}

function checkedBounds(value: unknown): PageBundleBounds {
  const input = object(value, "bounds");
  const min = xyz(input.min, "bounds min");
  const max = xyz(input.max, "bounds max");
  if (min.some((coordinate, axis) => coordinate > max[axis])) invalid("bounds order");
  return Object.freeze({ min, max });
}

function manifestFields(value: unknown): PageBundleManifest {
  const { version, bounds, origin, pageRoot } = object(value, "manifest");
  if (version !== 1) invalid("manifest version");
  const { type, hash, rawBytes } = object(pageRoot, "page root reference");
  if (type !== PAGE_DIRECTORY || typeof hash !== "string" || typeof rawBytes !== "number" || rawBytes < 1) {
    invalid("page root reference");
  }
  hashToBytes(hash);
  checkRecordRawLength(type, rawBytes);
  return Object.freeze({ version, bounds: checkedBounds(bounds), origin: xyz(origin, "origin"),
    pageRoot: Object.freeze({ type, hash, rawBytes }) });
}

function checkOccupiedBounds(page: DecodedPage, entry: PageDirectoryEntry, { min, max }: PageBundleBounds): void {
  const base = [entry.px * PAGE_SIZE, entry.py * PAGE_SIZE, entry.pz * PAGE_SIZE];
  const end = base.map(coordinate => coordinate + (PAGE_SIZE - 1));
  if (base.some((coordinate, axis) => coordinate > max[axis] || end[axis] < min[axis])) {
    invalid("occupied cell outside declared bounds");
  }
  if (base.every((coordinate, axis) => coordinate >= min[axis] && end[axis] <= max[axis])) return;

  for (let index = 0; index < PAGE_VOLUME; index++) {
    if (!page.stateIdAt(index)) continue;
    const x = base[0] + index % PAGE_SIZE;
    const y = base[1] + Math.floor(index / PAGE_SIZE ** 2);
    const z = base[2] + Math.floor(index / PAGE_SIZE) % PAGE_SIZE;
    if (x < min[0] || x > max[0] || y < min[1] || y > max[1] || z < min[2] || z > max[2]) {
      invalid("occupied cell outside declared bounds");
    }
  }
}

/** Walk the full closure with a verified reader, including every reference occurrence and the final directory digest. */
export async function verifyPageRoot(root: RecordRef, readRecord: RecordReader, options: VerifyPageRootOptions = {}): Promise<void> {
  const { signal, maxExpandedBytes, maxResidentBytes } = options;
  signal?.throwIfAborted();
  const bounds = options.bounds && checkedBounds(options.bounds);
  const reader = createPageReader(async ref => {
    signal?.throwIfAborted();
    const raw = await readRecord(ref);
    signal?.throwIfAborted();
    return raw;
  }, maxExpandedBytes, { maxResidentBytes });

  for await (const entry of reader.readDirectory(root)) {
    const page = await reader.readPage(entry.page);
    if (bounds) checkOccupiedBounds(page, entry, bounds);
  }
  signal?.throwIfAborted();
}

function verificationOptions(bounds: PageBundleBounds, options: PageBundleOptions, signal?: AbortSignal): VerifyPageRootOptions {
  return { bounds, signal, maxResidentBytes: options.maxResidentBytes,
    maxExpandedBytes: Number(options.limits?.maxExpandedBytes ?? DEFAULT_V6_FILE_LIMITS.maxExpandedBytes) };
}

/** Verify the physical container and logical closure before exposing a bundle backed by the stable input. */
export async function readPageBundle(input: ByteSource, signal?: AbortSignal, options: PageBundleOptions = {}): Promise<OpenedPageBundle> {
  signal?.throwIfAborted();
  const container = await openV6Container(input, { magic: V6_PAGE_MAGIC, limits: options.limits, signal });
  const contentId = container.manifestHash;
  const { header, raw } = await container.readRecordByHash(contentId);
  if (header.type !== MANIFEST) invalid("manifest record type");
  const manifest = manifestFields(parseCanonicalJson(raw));
  const seen = new SeenRecords();
  seen.add(contentId);
  await verifyPageRoot(manifest.pageRoot, async ref => {
    const raw = await container.readRecord(ref);
    seen.add(ref.hash);
    return raw;
  }, verificationOptions(manifest.bounds, options, signal));

  let readonlyReason = container.readonlyReason;
  if (compareBytes(raw, canonicalJsonBytes(manifest)) !== 0) readonlyReason ??= "Unsupported PageBundle manifest fields";
  if (seen.count !== container.recordCount) readonlyReason ??= "Unreferenced PageBundle data records";
  return Object.freeze({ ...manifest, contentId, readonlyReason, optionalFlags: container.optionalFlags,
    readRecord: container.readRecord });
}

/** Publish the first occurrence of each reachable record and return the canonical manifest's content ID. */
export async function writePageBundle(bundle: PageBundle, out: ByteSink, signal?: AbortSignal,
  options: PageBundleOptions = {}): Promise<Hash> {
  let contentId: Hash;
  await writeV6RecordStream({
    magic: V6_PAGE_MAGIC, signal, limits: options.limits,
    async produce(intern) {
      if (bundle.readonlyReason) throw new TypeError(`Cannot rewrite read-only PageBundle: ${bundle.readonlyReason}`);
      const manifest = manifestFields(bundle);
      const manifestRef = await intern(MANIFEST, canonicalJsonBytes(manifest));
      await verifyPageRoot(manifest.pageRoot, async ref => {
        const bytes = await bundle.readRecord(ref);
        signal?.throwIfAborted();
        if (!(bytes instanceof Uint8Array) || bytes.length !== ref.rawBytes) invalid("missing record or returned length");
        const raw = new Uint8Array(bytes);
        if (!sameRecordRef(await intern(ref.type, raw), ref)) invalid("record hash mismatch");
        return raw;
      }, verificationOptions(manifest.bounds, options, signal));
      contentId = manifestRef.hash;
      return contentId;
    },
  }, out);
  return contentId!;
}
