import { freezeHistoryValue } from "../../core/src/historySteps.ts";
import { openLegacyV5Source, type OpenedLegacyV5Project } from "./legacyV5Read.ts";
import {
  DEFAULT_V6_FILE_LIMITS, openV6Container, SeenRecords, V6_PAGE_MAGIC, V6_PROJECT_MAGIC, V6_SITE_MAGIC,
  writeV6RecordStream, type ByteSink, type ByteSource, type FileLimits, type InternV6Record, type OpenV6Container,
} from "./v6Container.ts";
import {
  baseRecipeBinding, decodeProjectManifest, encodeProjectManifest, projectManifestReadonlyReason, readV6BaseRecipe, readV6DisplayTitle,
  V6_BASE_RECIPE_EXTENSION, V6_DISPLAY_TITLE_EXTENSION, V6_PROJECT_MANIFEST_TYPE, V6_TITLE_CONTEXT_EXTENSION, withV6BaseRecipe,
  type V6BaseRecipe, type V6BaseRecipeItem, type V6ProjectManifest,
} from "./v6Manifest.ts";
import { readV6ProjectAssets, writeV6ProjectAssets, type ReadV6ProjectAssets } from "./v6ProjectAssets.ts";
import { verifyV6ProjectHistory, type VerifiedV6ProjectHistory } from "./v6ProjectHistory.ts";
import { readProjectSlots, type ProjectSlots } from "./v6ProjectSlots.ts";
import {
  checkRecordRawLength, MAX_V6_IO_BYTES, recordRef, sameRecordRef, type Hash, type RecordReader, type RecordRef,
} from "./v6Records.ts";
import { V6_SIDE_DATA_TYPE } from "./v6SideRecords.ts";
import type { WorkflowRecordLookup } from "./v6Workflow.ts";

export type ProjectWriteMode = V6ProjectManifest["mode"];

/** One immutable head and stable record lease. The manifest address binds every manifest field. */
export interface PinnedProject {
  readonly manifestRef: RecordRef;
  readonly manifest: V6ProjectManifest;
  readonly readRecord: RecordReader;
  readonly readRecordByHash: WorkflowRecordLookup;
  /** Last genuinely applied program marker for a full head. Use null when there is none. */
  readonly cursorRecipeMarker?: string | null;
  readonly readonlyReason?: string | null;
  /** Optional tighter output limits, for example for a non-streaming Web sink. */
  readonly limits?: FileLimits;
  /** The owner calls release once, after all reads and writes using this pin have settled. */
  release(): void | Promise<void>;
}

export interface OpenedV6Project extends PinnedProject {
  readonly version: 6;
  /** The verified display title used when importing this file. The manifest title stays on the timeline. */
  readonly displayTitle: string;
  readonly readonlyReason: string | null;
  readonly original: ByteSource;
  readonly history: VerifiedV6ProjectHistory;
  readonly assets: ReadV6ProjectAssets;
  readonly slots: ProjectSlots;
  /** Verified exact binding for a singleton current recipe or a declared full base recipe. */
  readonly baseRecipe?: V6BaseRecipe;
}

export type OpenedProject = OpenedLegacyV5Project | OpenedV6Project;

export type ProjectOmissions = Readonly<{
  /** Applied steps removed at the cursor. Redo steps are counted separately. */
  historySteps: number;
  redoSteps: number;
  checkpoints: boolean;
  workflowHistory: boolean;
  recipeLinks: number;
  /** Explicit claims removed from retained archive items. The omitted workflowHistory is reported separately. */
  approvalBindings: number;
}>;

export interface ProjectWriteOptions {
  /** Confirm the final omissions before the sink publishes. Rejection aborts the sink. */
  beforeFinish?(omissions: ProjectOmissions): Promise<void>;
}

export type FileReceipt = Readonly<{
  byteLength: bigint;
  sha256: Hash;
  sourceRevision: number;
  mode: ProjectWriteMode;
  omissions: ProjectOmissions;
}>;

type ProjectReaders = Pick<PinnedProject, "readRecord" | "readRecordByHash">;
type RecordVisitor = (ref: RecordRef, raw: Uint8Array) => void | Promise<void>;

function captureSource(input: ByteSource, { maxFileBytes }: FileLimits) {
  const length = input.length;
  if (typeof length !== "bigint" || length < 4n || length > maxFileBytes) throw new RangeError("Invalid project file length");
  const read = input.read.bind(input);
  return Object.freeze({ length, async read(offset: bigint, size: number) {
    if (typeof offset !== "bigint" || offset < 0n || !Number.isSafeInteger(size) || size < 0 ||
        size > MAX_V6_IO_BYTES || offset + BigInt(size) > length) throw new RangeError("Invalid project file read range");
    const bytes = await read(offset, size);
    if (!(bytes instanceof Uint8Array) || bytes.length !== size) throw new TypeError("Truncated project file read");
    return new Uint8Array(bytes);
  } });
}

async function readMagic(source: ByteSource, signal?: AbortSignal): Promise<string> {
  const size = Number(source.length < 8n ? source.length : 8n);
  if (!signal) return String.fromCharCode(...await source.read(0n, size));
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const prefix = await Promise.race([aborted, source.read(0n, size)]);
    signal.throwIfAborted();
    return String.fromCharCode(...prefix);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function expansionMeter({ maxExpandedBytes }: FileLimits, signal?: AbortSignal) {
  let remaining = maxExpandedBytes;
  return (rawBytes: number) => {
    signal?.throwIfAborted();
    remaining -= BigInt(rawBytes);
    if (remaining < 0n) {
      throw Object.assign(new RangeError("V6 project logical expansion exceeds byte limit"), { code: "history_budget_exceeded" });
    }
  };
}

function trackedReads(source: ProjectReaders, charge: (size: number) => void, visit: RecordVisitor) {
  let tracking: { charge: typeof charge; visit: RecordVisitor } | undefined = { charge, visit };
  const readers: ProjectReaders = {
    async readRecord(ref) {
      tracking?.charge(ref.rawBytes);
      const raw = await source.readRecord(ref);
      await tracking?.visit(ref, raw);
      return raw;
    },
    async readRecordByHash(hash) {
      const result = await source.readRecordByHash(hash);
      tracking?.charge(result.header.rawBytes);
      await tracking?.visit(result.header, result.raw);
      return result;
    },
  };
  return { ...readers, stopTracking() { tracking = undefined; } };
}

function verifyHistory(manifest: V6ProjectManifest, readers: ProjectReaders, limits: FileLimits, signal?: AbortSignal) {
  return verifyV6ProjectHistory(manifest, readers.readRecord, readers.readRecordByHash, {
    maxExpandedBytes: Number(limits.maxExpandedBytes), signal,
  });
}

function observeRecipeItem(declared?: V6BaseRecipe) {
  let verified: V6BaseRecipeItem | null | undefined;
  return {
    visit(item: V6BaseRecipeItem) {
      if (!declared) {
        verified = verified === undefined ? item : null;
      } else if (item.marker === declared.marker) {
        if (!sameRecordRef(item.recipe, declared.recipe)) throw new TypeError("Invalid v6 project base recipe item address");
        verified = item;
      }
    },
    finish() {
      if (declared && !verified) throw new TypeError("Missing v6 project base recipe item in the recipe collection");
      return verified;
    },
  };
}

async function verifyAssets(manifest: V6ProjectManifest, read: RecordReader, limits: FileLimits, signal?: AbortSignal,
  history?: VerifiedV6ProjectHistory, declared?: V6BaseRecipe) {
  const items = (declared || manifest.mode === "current") ? observeRecipeItem(declared) : undefined;
  const assets = await readV6ProjectAssets(manifest, read, { maxExpandedBytes: limits.maxExpandedBytes, signal,
    // The declaration only satisfies the marker lookup when its exact item also passes the observer.
    hasRecipeMarker: history && manifest.mode === "full"
      ? marker => marker === declared?.marker || history.recipeMarkerVersion(marker) !== undefined : undefined,
    visitRecipeItem: items?.visit,
  });
  return { assets, recipeItem: items?.finish() };
}

function verifySlots({ siteLink, contextBundle }: V6ProjectManifest, read: RecordReader, limits: FileLimits, signal?: AbortSignal) {
  return readProjectSlots({ "site.json": siteLink, "context.vpage": contextBundle }, read, {
    maxExpandedBytes: limits.maxExpandedBytes, pageBundle: { limits }, signal,
  });
}

async function openV6Project(original: ByteSource, limits: FileLimits, signal?: AbortSignal): Promise<OpenedV6Project> {
  const container = await openV6Container(original, { magic: V6_PROJECT_MAGIC, limits, signal, verification: "full" });
  let active: OpenV6Container | undefined = container;
  function leasedContainer() {
    if (!active) throw new TypeError("Released v6 project pin");
    signal?.throwIfAborted();
    return active;
  }
  const readers: ProjectReaders = {
    async readRecord(ref) {
      return leasedContainer().readRecord(Object.freeze({ type: ref.type, hash: ref.hash, rawBytes: ref.rawBytes }));
    },
    async readRecordByHash(hash) {
      return leasedContainer().readRecordByHash(hash);
    },
  };
  const seen = new SeenRecords();
  const charge = expansionMeter(limits, signal);
  const tracked = trackedReads(readers, charge, (ref) => { seen.add(ref.hash); });
  const { header, raw } = await tracked.readRecordByHash(container.manifestHash);
  if (header.type !== V6_PROJECT_MANIFEST_TYPE) throw new TypeError("Invalid v6 project manifest record type");
  const manifestRef = Object.freeze({ type: header.type, hash: header.hash, rawBytes: header.rawBytes });
  const manifest = freezeHistoryValue(decodeProjectManifest(raw));
  const history = await verifyHistory(manifest, tracked, limits, signal);
  const declared = readV6BaseRecipe(manifest);
  const { assets, recipeItem } = await verifyAssets(manifest, tracked.readRecord, limits, signal, history, declared);
  const baseRecipe = declared ?? (recipeItem && baseRecipeBinding(manifest, recipeItem));
  const slots = await verifySlots(manifest, tracked.readRecord, limits, signal);
  for (const ref of manifest.optionalRefs ?? []) await tracked.readRecord(ref);
  const readonlyReason = container.readonlyReason ?? projectManifestReadonlyReason(manifest) ??
    (seen.count !== container.recordCount ? "Unreferenced v6 project data records" : null);
  tracked.stopTracking();
  signal?.throwIfAborted();
  return Object.freeze({
    version: 6, manifest, manifestRef, readonlyReason, original, cursorRecipeMarker: history.cursorRecipeMarker ?? null,
    ...(baseRecipe && { baseRecipe: freezeHistoryValue(baseRecipe) }),
    ...readers, history, displayTitle: readV6DisplayTitle(manifest), assets: freezeHistoryValue(assets), slots: freezeHistoryValue(slots),
    release() { active = undefined; },
  });
}

/**
 * Open a stable seekable snapshot. The caller keeps the underlying source alive
 * until all project and original-file reads settle. Release a v6 pin to retire
 * its record readers. The original remains independently readable from the source.
 */
export async function openProject(input: ByteSource, limits: FileLimits, signal?: AbortSignal): Promise<OpenedProject> {
  signal?.throwIfAborted();
  const capturedLimits = { ...limits };
  const original = captureSource(input, capturedLimits);
  const magic = await readMagic(original, signal);
  signal?.throwIfAborted();
  if (magic === V6_PROJECT_MAGIC) return openV6Project(original, capturedLimits, signal);
  if (magic === V6_SITE_MAGIC) throw new TypeError("VOXSITE1 is reserved");
  if (magic === V6_PAGE_MAGIC) throw new TypeError("VOXPAGE1 is a standalone page bundle");
  if (magic.startsWith("PK\x03\x04")) return openLegacyV5Source(original, capturedLimits, signal);
  throw new TypeError("Unsupported project file magic");
}

function checkedPayload(ref: RecordRef, bytes: Uint8Array): Uint8Array {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ref.rawBytes) throw new TypeError("Invalid pinned record length");
  const raw = new Uint8Array(bytes);
  if (!sameRecordRef(ref, recordRef(ref.type, raw))) throw new TypeError("Invalid pinned record hash or type");
  return raw;
}

function pinReaders(source: PinnedProject, signal?: AbortSignal): ProjectReaders {
  const read = source.readRecord.bind(source), lookup = source.readRecordByHash.bind(source);
  return {
    async readRecord(ref) {
      signal?.throwIfAborted();
      checkRecordRawLength(ref.type, ref.rawBytes);
      const expected = Object.freeze({ type: ref.type, hash: ref.hash, rawBytes: ref.rawBytes });
      const bytes = await read(expected);
      signal?.throwIfAborted();
      return checkedPayload(expected, bytes);
    },
    async readRecordByHash(hash) {
      signal?.throwIfAborted();
      const { header, raw } = await lookup(hash);
      signal?.throwIfAborted();
      if (header.hash !== hash || header.type !== V6_SIDE_DATA_TYPE) throw new TypeError("Invalid pinned workflow record address");
      const ref = Object.freeze({ type: header.type, hash, rawBytes: header.rawBytes });
      checkRecordRawLength(ref.type, ref.rawBytes);
      return { header: ref, raw: checkedPayload(ref, raw) };
    },
  };
}

const noOmissions: ProjectOmissions = Object.freeze({
  historySteps: 0, redoSteps: 0, checkpoints: false, workflowHistory: false, recipeLinks: 0, approvalBindings: 0,
});

function capturePin(source: PinnedProject, mode: ProjectWriteMode, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (mode !== "full" && mode !== "current") throw new TypeError("Invalid project write mode");
  if (source.readonlyReason) throw new TypeError(`Cannot rewrite read-only project: ${source.readonlyReason}`);
  const raw = encodeProjectManifest(source.manifest);
  const manifestRef = recordRef(V6_PROJECT_MANIFEST_TYPE, raw);
  if (!sameRecordRef(source.manifestRef, manifestRef)) throw new TypeError("Pinned project manifest address mismatch");
  const manifest = freezeHistoryValue(decodeProjectManifest(raw));
  const reason = projectManifestReadonlyReason(manifest);
  if (reason) throw new TypeError(`Cannot rewrite read-only project: ${reason}`);
  const cursorMarker = source.cursorRecipeMarker;
  if (mode === "current" && manifest.mode === "full" && manifest.recipes &&
      cursorMarker !== null && (typeof cursorMarker !== "string" || !/^program-[0-9a-f]{64}$/u.test(cursorMarker))) {
    throw new TypeError("Current export requires the pinned cursor recipe marker");
  }
  return {
    manifest, manifestRef, cursorMarker, baseRecipe: readV6BaseRecipe(manifest), readers: pinReaders(source, signal),
    limits: { ...(source.limits ?? DEFAULT_V6_FILE_LIMITS) },
  };
}

type CapturedPin = ReturnType<typeof capturePin>;

function flatten(manifest: Extract<V6ProjectManifest, { mode: "full" }>, hash: Hash): V6ProjectManifest {
  const { baseTitle, baseParts, baseWorkflowIndex, segments, checkpoints, workflowRefs, extensions, ...effective } = manifest;
  const current: V6ProjectManifest = { ...effective, mode: "current", baseId: `current:${hash}`, baseRoot: manifest.currentRoot,
    title: readV6DisplayTitle(manifest),
    headEditId: null, latestEditId: null, cursor: 0, latestVersion: 0, redo: 0, revision: 0, blockRevision: 0 };
  if (!extensions) return current;
  const { [V6_BASE_RECIPE_EXTENSION]: _recipe, [V6_DISPLAY_TITLE_EXTENSION]: _displayTitle,
    [V6_TITLE_CONTEXT_EXTENSION]: _titleContext, ...retained } = extensions;
  if (Object.keys(retained).length === Object.keys(extensions).length) return { ...current, extensions };
  return Object.keys(retained).length ? { ...current, extensions: retained } : current;
}

function withEmptyHistory(manifest: Extract<V6ProjectManifest, { mode: "current" }>): Extract<V6ProjectManifest, { mode: "full" }> {
  return { ...manifest, mode: "full", baseTitle: manifest.title,
    ...(manifest.parts && { baseParts: manifest.parts }),
    ...(manifest.workflowIndex && { baseWorkflowIndex: manifest.workflowIndex }) };
}

async function stageManifest(manifest: V6ProjectManifest, intern: InternV6Record, charge: (size: number) => void) {
  const raw = encodeProjectManifest(manifest);
  charge(raw.length);
  return (await intern(V6_PROJECT_MANIFEST_TYPE, raw)).hash;
}

async function stageCurrentAssets(manifest: V6ProjectManifest, pin: CapturedPin, read: RecordReader, intern: InternV6Record,
  omissions: { recipeLinks: number; approvalBindings: number }, signal?: AbortSignal) {
  const { recipes, workflowRun, skillSnapshots, evidence } = manifest;
  // Read the candidates without interning them. The asset writer stages only the selected links and rewritten archives.
  const { assets: candidates } = await verifyAssets({
    ...manifest, recipes: pin.manifest.mode === "full" ? recipes : undefined, workflowRun, skillSnapshots, evidence,
    assets: undefined, originals: undefined, sourceFormat: undefined, attachments: undefined,
    inspection: undefined, referenceAssets: undefined, sideRefs: undefined,
  }, read, pin.limits, signal, undefined, pin.baseRecipe);
  const effectiveMarker = pin.cursorMarker ?? pin.baseRecipe?.marker;
  let selected;
  for await (const link of candidates.recipes ?? []) {
    if (link.marker === effectiveMarker) selected = link;
    else omissions.recipeLinks++;
  }
  return writeV6ProjectAssets({
    mode: "current", size: manifest.size, skillSnapshots: candidates.skillSnapshots,
    workflowRun: ["site.workflow@1", "site.workflow@2"].some(kind => kind === candidates.workflowRun?.data.kind) ? undefined : candidates.workflowRun,
    evidence: candidates.evidence, ...(selected && { recipes: [selected] }),
  }, intern, { maxExpandedBytes: pin.limits.maxExpandedBytes, signal, current: {
    retainRecipeMarker: marker => marker === effectiveMarker,
    retainApprovalBinding() { omissions.approvalBindings++; return false; },
  } });
}

async function stageProject(pin: CapturedPin, mode: ProjectWriteMode, intern: InternV6Record,
  omissions: { -readonly [K in keyof ProjectOmissions]: ProjectOmissions[K] }, signal?: AbortSignal) {
  const { manifest, limits, readers } = pin;
  const charge = expansionMeter(limits, signal);
  const copying = trackedReads(readers, charge, async (ref, raw) => {
    if (!sameRecordRef(ref, await intern(ref.type, raw))) throw new TypeError("Invalid staged project record address");
  });
  if (mode === "full") {
    const full = manifest.mode === "full" ? manifest : withEmptyHistory(manifest);
    const history = await verifyHistory(full, copying, limits, signal);
    const { recipeItem } = await verifyAssets(manifest, copying.readRecord, limits, signal, history, pin.baseRecipe);
    if (recipeItem === null) throw new TypeError("Cannot promote current file with multiple recipes: orphan recipe marker");
    await verifySlots(full, copying.readRecord, limits, signal);
    return stageManifest(manifest.mode === "current" && recipeItem ? withV6BaseRecipe(full, recipeItem) : full, intern, charge);
  }
  const current = manifest.mode === "full" ? flatten(manifest, pin.manifestRef.hash) : manifest;
  const { workflowHistory, workflowRun, skillSnapshots, evidence, recipes, ...effective } = current;
  Object.assign(omissions, { historySteps: manifest.cursor, redoSteps: manifest.redo,
    checkpoints: !!manifest.checkpoints, workflowHistory: !!workflowHistory });
  const retained = { ...effective, ...(manifest.mode === "current" && recipes && { recipes }) };
  await verifyHistory(retained, copying, limits, signal);
  await verifyAssets(retained, copying.readRecord, limits, signal);
  await verifySlots(retained, copying.readRecord, limits, signal);
  const scanning = trackedReads(readers, charge, () => {});
  const updated = await stageCurrentAssets({ ...retained, recipes, workflowRun, skillSnapshots, evidence }, pin,
    scanning.readRecord, (type, raw) => { charge(raw.length); return intern(type, raw); }, omissions, signal);
  return stageManifest({ ...retained, ...updated }, intern, charge);
}

async function refuseWrite(out: ByteSink, error: unknown): Promise<never> {
  try {
    await out.abort();
  } catch (abortError) {
    throw new AggregateError([error, abortError], "V6 write refused and the sink could not abort");
  }
  throw error;
}

/**
 * Borrow the pin until this promise settles, including sink finish or abort.
 * The caller retains lease ownership on success, refusal, cancellation and failure.
 * The sink owns publication once finish begins. Current output must target a new project.
 */
export async function writeProject(source: PinnedProject, mode: ProjectWriteMode, out: ByteSink,
  signal?: AbortSignal, options?: ProjectWriteOptions): Promise<FileReceipt> {
  let pin: CapturedPin;
  let beforeFinish: ProjectWriteOptions["beforeFinish"];
  try {
    pin = capturePin(source, mode, signal);
    beforeFinish = options?.beforeFinish?.bind(options);
  } catch (error) {
    return refuseWrite(out, error);
  }
  const omissions = { ...noOmissions };
  const sink: ByteSink = beforeFinish ? {
    write: out.write.bind(out), abort: out.abort.bind(out),
    async finish() {
      await beforeFinish(Object.freeze(omissions));
      signal?.throwIfAborted();
      await out.finish();
    },
  } : out;
  const receipt = await writeV6RecordStream({ magic: V6_PROJECT_MAGIC, limits: pin.limits, signal,
    produce: intern => stageProject(pin, mode, intern, omissions, signal) }, sink);
  return Object.freeze({ ...receipt, mode, sourceRevision: pin.manifest.sourceRevision, omissions: Object.freeze(omissions) });
}
