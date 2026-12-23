import { DEFAULT_V6_FILE_LIMITS, type ByteSource } from "./v6Container.ts";
import { validateSiteLink, type SiteLink } from "./v6Manifest.ts";
import { readPageBundle, type OpenedPageBundle, type PageBundleOptions } from "./v6PageBundle.ts";
import { checkedV6Length, MAX_V6_IO_BYTES, sha256Hex, type Hash, type RecordReader, type RecordRef } from "./v6Records.ts";
import {
  openV6SideBytes, readV6SideJson, writeV6SideBytes, writeV6SideJson,
  type InternSideRecord, type V6SideOptions, type VerifiedV6SideBytes,
} from "./v6SideRecords.ts";

export interface ProjectSlotRefs {
  readonly "site.json"?: RecordRef;
  readonly "context.vpage"?: RecordRef;
}

/** A verified external page bundle and its original file bytes, including extensions. */
export interface ExternalProjectContext extends Readonly<VerifiedV6SideBytes> {
  readonly bundle: OpenedPageBundle;
}

export interface ProjectSlotInput {
  readonly "site.json"?: SiteLink;
  readonly "context.vpage"?: ByteSource;
}

export interface ProjectSlots extends ProjectSlotInput {
  readonly "context.vpage"?: ExternalProjectContext;
}

export interface ProjectSlotOptions extends V6SideOptions {
  /** Limits for the physical and logical verification inside context.vpage. */
  readonly pageBundle?: PageBundleOptions;
}

function ownSlot<T extends object, K extends keyof T>(slots: T, key: K): T[K] | undefined {
  return Object.hasOwn(slots, key) ? slots[key] : undefined;
}

function slotRef(refs: ProjectSlotRefs, key: keyof ProjectSlotRefs): RecordRef | undefined {
  const ref = ownSlot(refs, key);
  if (ref === undefined) return;
  if (!ref || !Object.hasOwn(ref, "type") || !Object.hasOwn(ref, "hash") || !Object.hasOwn(ref, "rawBytes")) {
    throw new TypeError(`Invalid ${key} record reference`);
  }
  return { type: ref.type, hash: ref.hash, rawBytes: ref.rawBytes };
}

function contextSideOptions({ signal, pageBundle,
  maxExpandedBytes = DEFAULT_V6_FILE_LIMITS.maxExpandedBytes }: ProjectSlotOptions) {
  const maxFileBytes = pageBundle?.limits?.maxFileBytes ?? DEFAULT_V6_FILE_LIMITS.maxFileBytes;
  if (typeof maxFileBytes !== "bigint" || typeof maxExpandedBytes !== "bigint") {
    throw new TypeError("Invalid context.vpage byte limit");
  }
  checkedV6Length(maxFileBytes, DEFAULT_V6_FILE_LIMITS.maxFileBytes, "context.vpage file byte limit");
  checkedV6Length(maxExpandedBytes, DEFAULT_V6_FILE_LIMITS.maxExpandedBytes, "context.vpage side byte limit");
  return { signal, maxExpandedBytes: maxFileBytes < maxExpandedBytes ? maxFileBytes : maxExpandedBytes };
}

/** Read the two optional roots from a verified, stable record reader. */
export async function readProjectSlots(refs: ProjectSlotRefs, read: RecordReader,
  options: ProjectSlotOptions = {}): Promise<ProjectSlots> {
  const { signal } = options;
  signal?.throwIfAborted();
  const siteRef = slotRef(refs, "site.json");
  const contextRef = slotRef(refs, "context.vpage");
  const slots: { "site.json"?: SiteLink; "context.vpage"?: ExternalProjectContext } = {};
  if (siteRef !== undefined) slots["site.json"] = validateSiteLink(await readV6SideJson(siteRef, read, options));
  if (contextRef !== undefined) {
    const source = await openV6SideBytes(contextRef, read, contextSideOptions(options));
    const bundle = await readPageBundle(source, signal, options.pageBundle);
    slots["context.vpage"] = Object.freeze({ ...source, bundle });
  }
  signal?.throwIfAborted();
  return slots;
}

function changedContext(): never {
  throw new TypeError("context.vpage source changed during validation or write");
}

async function* verifiedContextChunks(source: ByteSource, length: bigint,
  { signal, pageBundle }: ProjectSlotOptions): AsyncGenerator<Uint8Array> {
  const read = source.read.bind(source);
  const hashes: Hash[] = [];
  let cached: { index: number; bytes: Uint8Array } | undefined;

  async function loadBlock(index: number) {
    signal?.throwIfAborted();
    const offset = BigInt(index * MAX_V6_IO_BYTES);
    const size = Math.min(MAX_V6_IO_BYTES, Number(length - offset));
    const raw = await read(offset, size);
    signal?.throwIfAborted();
    if (!(raw instanceof Uint8Array) || raw.length !== size) throw new TypeError("Invalid context.vpage source read length");
    const bytes = new Uint8Array(raw);
    return { index, bytes, hash: sha256Hex(bytes) };
  }

  // Full PageBundle verification reads every physical block, then checks the logical page closure.
  await readPageBundle({ length, async read(offset, size) {
    const result = new Uint8Array(size);
    let position = Number(offset);
    for (let written = 0; written < size;) {
      const index = Math.floor(position / MAX_V6_IO_BYTES);
      if (cached?.index !== index) {
        const block = await loadBlock(index);
        const expected = hashes[index];
        if (expected !== undefined && expected !== block.hash) changedContext();
        hashes[index] = block.hash;
        cached = block;
      }
      const start = position % MAX_V6_IO_BYTES;
      const count = Math.min(cached.bytes.length - start, size - written);
      result.set(cached.bytes.subarray(start, start + count), written);
      position += count;
      written += count;
    }
    return result;
  } }, signal, pageBundle);

  // Re-read the original bytes in order and compare each block before handing it to the side writer.
  cached = undefined;
  const count = Math.ceil(Number(length) / MAX_V6_IO_BYTES);
  for (let index = 0; index < count; index++) {
    const { bytes, hash } = await loadBlock(index);
    if (hash !== hashes[index]) changedContext();
    yield bytes;
  }
}

/** Stage verified slot records and return their independent roots for the enclosing project. */
export async function writeProjectSlots(input: ProjectSlotInput, intern: InternSideRecord,
  options: ProjectSlotOptions = {}): Promise<ProjectSlotRefs> {
  const { signal } = options;
  signal?.throwIfAborted();
  const site = ownSlot(input, "site.json");
  const context = ownSlot(input, "context.vpage");
  const refs: { "site.json"?: RecordRef; "context.vpage"?: RecordRef } = {};
  if (site !== undefined) {
    const link = validateSiteLink(structuredClone(site));
    refs["site.json"] = await writeV6SideJson(link, intern, options);
  }
  if (context !== undefined) {
    const sideOptions = contextSideOptions(options);
    const length = context?.length;
    if (typeof length !== "bigint") throw new TypeError("Invalid context.vpage source length");
    checkedV6Length(length, sideOptions.maxExpandedBytes, "context.vpage source length");
    refs["context.vpage"] = await writeV6SideBytes(verifiedContextChunks(context, length, options), intern, sideOptions);
  }
  signal?.throwIfAborted();
  return refs;
}
