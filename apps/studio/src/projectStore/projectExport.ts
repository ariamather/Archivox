import * as manifestCodec from "../../../../packages/project-file/src/v6Manifest.ts";
import {
  type ProjectRecordBaseRecipeKey, type ProjectHead, cacheReferenceRecords, type ProjectRecordRef,
  readProjectBaseMetadata, equalRef, readProjectAttachmentDescriptor, decodeProjectAttachmentManifestExtras,
  sameProjectGuard, assertProjectHead, type ProjectPathBase, readProjectPath, openProjectPath,
  type ProjectPathRecord, decodeProjectPathNode, readProjectPathStep, validateProjectPathStep,
  readProjectPathCheckpoint, validateProjectPathCheckpoint,
} from "./records.ts";
import {
  type RecordReader, type RecordRef, sameRecordRef, recordRef, canonicalJsonBytes, compareBytes,
} from "../../../../packages/project-file/src/v6Records.ts";
import { type WorkflowRecordLookup, readWorkflowIndex } from "../../../../packages/project-file/src/v6Workflow.ts";
import { type ProjectLiveReader, ProjectSessionPin } from "./session.ts";
import {
  type ProjectOmissions, type PinnedProject, type FileReceipt, writeProject, type ProjectWriteMode,
} from "../../../../packages/project-file/src/v6Project.ts";
import {
  V6_SIDE_CHUNK_TYPE, type InternSideRecord, writeV6SideRefs,
} from "../../../../packages/project-file/src/v6SideRecords.ts";
import { readV6ProjectAssets, writeV6ProjectAssets } from "../../../../packages/project-file/src/v6ProjectAssets.ts";
import {
  type PortableRecipe, type PortableProject, openProject, portableProjectFromOpened,
} from "../../../../packages/project-file/src/index.ts";
import {
  type FileLimits, DEFAULT_V6_FILE_LIMITS, type ByteSink, encodeV6Header, V6_PROJECT_MAGIC, WEB_V6_FILE_LIMITS,
} from "../../../../packages/project-file/src/v6Container.ts";
import { type ExecutionRow, readWorkflowExecutionState, workflowConflict } from "../workflowExecutionStorage.ts";
import { pinUnitRun } from "../site/workflow.ts";
import { freezeHistoryValue, sameWorkflowRef, baseHistoryMetadata } from "../../../../packages/core/src/historySteps.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./scope.ts";
import { matchesSavedHead, verifySavedHead } from "../projectWriteSet.ts";
import { getProjectStorageOperations } from "./binding.ts";
import {
  type ProjectStreamSink, openNativeProjectSink, openWebCurrentProjectSink, openWebProjectSink,
  webProjectSource,
} from "./streams.ts";
import { studioFileName } from "../projectFiles.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { updateExports, listExports } from "../exportJournal.ts";
import type { PortableCapacityProbe } from "../project/capacity.ts";

type Awaitable<T> = T | Promise<T>;

type Manifest = manifestCodec.V6ProjectManifest;

type FullManifest = Extract<Manifest, { mode: "full" }>;

type CurrentManifest = Extract<Manifest, { mode: "current" }>;

type RecipeBinding = Pick<ProjectRecordBaseRecipeKey, "marker" | "recipe">;

export interface ProjectRecordExportPin {
  readonly head: ProjectHead; readonly readRecord: RecordReader; readonly readRecordByHash: WorkflowRecordLookup;
  readonly readCurrentRecipe?: ProjectLiveReader["readCurrentRecipe"];
  release(): Awaitable<void>;
}

export interface ProjectRecordExportOptions {
  readonly signal?: AbortSignal;
  /** Resolve the exact durable recipe provenance row through the same authenticated export lease. */
  readonly lookupBaseRecipe?: (key: ProjectRecordBaseRecipeKey, signal?: AbortSignal) => Awaitable<ProjectRecordBaseRecipeKey | null>;
  /** Repeat the caller's live session, pinned head and export permission checks. Throw on stale or revoked authority. */
  readonly verifyAuthority: (head: ProjectHead, signal?: AbortSignal) => Awaitable<void>;
}

export type ProjectRecordCurrentExportProof = Readonly<{
  projectId: string; sourceRevision: number; refsDigest: string; omissions: ProjectOmissions;
}>;

export type WriteProjectRecordExportOptions = ProjectRecordExportOptions & Readonly<
  | { mode: "full" }
  | { mode: "current"; confirmOmissions(proof: ProjectRecordCurrentExportProof, signal?: AbortSignal): Awaitable<boolean> }
>;

export function projectHistoryExportReason(error: unknown) {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "history_chain_invalid" || code === "history_budget_exceeded") return code;
}

function exportInvalid(field: string): never { throw new TypeError("Invalid project record export " + field); }

function checkedBytes(ref: RecordRef, raw: Uint8Array): Uint8Array {
  if (!(raw instanceof Uint8Array) || raw.length !== ref.rawBytes) exportInvalid("record length");
  const bytes = Uint8Array.from(raw);
  if (!sameRecordRef(ref, recordRef(ref.type, bytes))) exportInvalid("record address");
  return bytes;
}

function exportRecords(pin: ProjectRecordExportPin, signal?: AbortSignal) {
  const generated = new Map<string, Uint8Array>();
  const readChecked: RecordReader = async ref => {
    signal?.throwIfAborted();
    const raw = generated.get(ref.hash) ?? await pin.readRecord(ref);
    signal?.throwIfAborted();
    return checkedBytes(ref, raw);
  };
  const readChunk = cacheReferenceRecords(readChecked, signal);
  const read: RecordReader = ref => ref.type === V6_SIDE_CHUNK_TYPE ? readChunk(ref) : readChecked(ref);
  const lookup: WorkflowRecordLookup = async hash => {
    signal?.throwIfAborted();
    const { header, raw } = await pin.readRecordByHash(hash);
    signal?.throwIfAborted();
    if (header.hash !== hash || header.type !== 10) exportInvalid("workflow address");
    return { header, raw: checkedBytes(header, raw) };
  };
  const intern: InternSideRecord = (type, raw) => {
    signal?.throwIfAborted();
    const bytes = Uint8Array.from(raw);
    const ref = recordRef(type, bytes);
    generated.set(ref.hash, bytes);
    return ref;
  };
  return { read, lookup, intern };
}

async function readRecipes(manifest: Pick<FullManifest, "recipes" | "size">, head: ProjectHead,
  read: RecordReader, options: ProjectRecordExportOptions, marker: string | null, indexed = false) {
  const { signal, lookupBaseRecipe } = options;
  let recipe: ProjectRecordRef<10> | undefined;
  const { recipes } = await readV6ProjectAssets({ ...manifest, mode: "current" } as Manifest, async ref => {
    const bytes = await read(ref);
    // The asset codec's last type-10 read before yielding an item is that recipe's JSON root.
    if (ref.type === 10) recipe = { ...ref, type: 10 };
    return bytes;
  }, { signal });
  let base: RecipeBinding | undefined;
  let baseItem: PortableRecipe | undefined;
  let selected: PortableRecipe | undefined;
  let count = 0;
  for await (const item of recipes ?? []) {
    const ref = recipe;
    recipe = undefined;
    count++;
    if (item.marker === marker) selected = item;
    if (!ref || !lookupBaseRecipe) exportInvalid("missing pinned base recipe lookup");
    const key = Object.freeze({ baseId: head.baseId, base: head.refs.base, baseMetadata: head.refs.baseMetadata, marker: item.marker, recipe: Object.freeze(ref) });
    const found = await lookupBaseRecipe(key, signal);
    signal?.throwIfAborted();
    if (found === null) continue;
    if (!found || found.baseId !== key.baseId || found.marker !== key.marker || !sameRecordRef(found.base, key.base) ||
        !sameRecordRef(found.baseMetadata, key.baseMetadata) || !sameRecordRef(found.recipe, ref)) exportInvalid("base recipe provenance");
    if (base) exportInvalid("multiple base recipes");
    base = { marker: key.marker, recipe: ref };
    baseItem = item;
  }
  if (indexed && marker && !selected) exportInvalid("indexed current recipe is absent from the retained role");
  return { base, selected: marker === null && !indexed ? baseItem : selected, count };
}

function checkedOmissions(writer: ProjectOmissions, projected: Omit<ProjectOmissions, "approvalBindings">): ProjectOmissions {
  if (writer.historySteps || writer.redoSteps || writer.checkpoints || writer.workflowHistory || writer.recipeLinks) {
    exportInvalid("writer omitted an already projected role");
  }
  return Object.freeze({ ...projected, approvalBindings: writer.approvalBindings });
}

async function confirmCurrent(options: Extract<WriteProjectRecordExportOptions, { mode: "current" }>,
  proof: ProjectRecordCurrentExportProof) {
  const { signal } = options;
  signal?.throwIfAborted();
  if (!signal) return options.confirmOmissions(proof);
  let abort!: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([canceled, options.confirmOmissions(proof, signal)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function approveCurrent(options: Extract<WriteProjectRecordExportOptions, { mode: "current" }>,
  head: ProjectHead, omissions: ProjectOmissions) {
  const accepted = await confirmCurrent(options, Object.freeze({
    projectId: head.id, sourceRevision: head.generation, refsDigest: head.refsDigest, omissions,
  }));
  if (accepted !== true) throw new DOMException("Current project export was declined", "AbortError");
}

async function currentProjection(head: ProjectHead, effective: Omit<CurrentManifest, "mode" | "baseId" | "baseRoot" |
  "cursor" | "latestVersion" | "redo" | "headEditId" | "latestEditId" | "revision" | "blockRevision">,
  recipes: Awaited<ReturnType<typeof readRecipes>>, intern: InternSideRecord, signal?: AbortSignal) {
  const { workflowHistory, recipes: _recipes, ...current } = effective;
  const kept = recipes.selected;
  const retained = kept && await writeV6ProjectAssets({ mode: "current", size: current.size, recipes: [kept] }, intern, {
    signal, current: { retainRecipeMarker: value => value === kept.marker },
  });
  // Scope the new base identity to the entire authenticated head, including summary-only updates.
  const baseId = "current:" + recordRef(1, canonicalJsonBytes(head)).hash;
  const manifest: CurrentManifest = { ...current, ...retained, baseId, baseRoot: current.currentRoot, headEditId: null, latestEditId: null, cursor: 0, latestVersion: 0, redo: 0, revision: 0, blockRevision: 0, mode: "current" };
  const omissions = { historySteps: head.cursor, redoSteps: head.latestVersion - head.cursor, checkpoints: head.checkpoint !== null,
    workflowHistory: workflowHistory !== undefined, recipeLinks: recipes.count - Number(kept !== undefined) };
  return { manifest, omissions };
}

async function projectRecordSource(pin: ProjectRecordExportPin, head: ProjectHead, options: WriteProjectRecordExportOptions,
  limits: FileLimits, unitRun?: ExecutionRow) {
  const { signal } = options;
  const { read, lookup, intern } = exportRecords(pin, signal);
  const { refs, summary } = head;
  const base = await readProjectBaseMetadata(read, refs.baseMetadata, summary.size);
  if (head.cursor === 0 && (!equalRef(refs.parts, base.parts) || !equalRef(refs.workflow, base.workflow))) {
    exportInvalid("cursor-zero metadata");
  }
  const attachments = await readProjectAttachmentDescriptor(refs.attachments, read, signal);
  const { manifestExtras, ...roles } = attachments?.descriptor.roles ?? {};
  const extras = manifestExtras && decodeProjectAttachmentManifestExtras(manifestExtras, await read(manifestExtras));
  const effective = { format: "VOXPROJ6", version: 6, sourceProjectId: head.id, sourceRevision: head.generation, title: summary.title, size: summary.size, origin: base.origin, expandable: summary.expandable ?? false, currentRoot: refs.current,
    ...(summary.sourceFormat && { sourceFormat: summary.sourceFormat }), ...(summary.workflowMode && { workflowMode: summary.workflowMode }),
    ...(refs.parts && { parts: refs.parts }), ...(refs.workflow && { workflowIndex: refs.workflow }), ...roles, ...extras } as const;
  const sourceFields = { readRecord: read, readRecordByHash: lookup, limits, release: pin.release.bind(pin) };
  if ((extras?.extensions && Object.keys(extras.extensions).length) || extras?.optionalRefs?.length) {
    exportInvalid("cannot losslessly rewrite opaque manifest data");
  }
  if (options.mode === "current") {
    let marker = null;
    if (roles.recipes) {
      if (pin.readCurrentRecipe) marker = (await pin.readCurrentRecipe(head.cursor, signal))?.marker ?? null;
      else {
        const path = await openRecordExportPath(head, base.title, read, signal);
        marker = await recordExportCursorMarker(path, read, lookup, signal);
      }
    }
    const recipes = await readRecipes({ size: summary.size, recipes: roles.recipes }, head, read, options, marker, Boolean(pin.readCurrentRecipe));
    const { manifest, omissions } = await currentProjection(head, effective, recipes, intern, signal);
    return { source: pinned(sourceFields, manifest, marker), omissions };
  }

  const path = await openRecordExportPath(head, base.title, read, signal);
  const title = manifestCodec.createV6TitleBinding();
  const recipes = await readRecipes({ size: summary.size, recipes: roles.recipes }, head, read, options, null);
  const { cursorRecipeMarker, segments, checkpoints, workflowRefs, baseCheckpointWorkflow } = await writeRecordExportHistory(
    head, path, read, lookup, intern, title.add, signal);
  const baseWorkflowIndex = base.workflow ?? baseCheckpointWorkflow;
  let manifest: FullManifest = { ...effective, mode: "full", title: path.cursor.title, baseTitle: base.title, baseId: head.baseId, baseRoot: refs.base, cursor: head.cursor, latestVersion: head.latestVersion, redo: head.latestVersion - head.cursor, headEditId: head.headEditId, latestEditId: head.latestEditId, revision: head.revision, blockRevision: head.blockRevision,
    ...(segments && { segments }), ...(checkpoints && { checkpoints }), ...(workflowRefs && { workflowRefs }),
    ...(base.parts && { baseParts: base.parts }), ...(baseWorkflowIndex && { baseWorkflowIndex }),
    ...(head.cursor === 0 && baseWorkflowIndex && { workflowIndex: baseWorkflowIndex }),
  };
  if (unitRun) {
    const { workflowRun: previous, ...rest } = manifest;
    manifest = unitRun.archived ? rest : { ...rest, workflowRun: await pinUnitRun(manifest, unitRun, intern, signal) };
  }
  manifest = title.apply(manifest, summary.title);
  if (recipes.base) manifest = manifestCodec.withV6BaseRecipe(manifest, recipes.base);
  return { source: pinned(sourceFields, manifest, cursorRecipeMarker) };
}

function pinned(source: Omit<PinnedProject, "manifest" | "manifestRef">, manifest: Manifest, cursorRecipeMarker: string | null): PinnedProject {
  return Object.freeze({ ...source, manifest: freezeHistoryValue(manifest), cursorRecipeMarker,
    manifestRef: recordRef(manifestCodec.V6_PROJECT_MANIFEST_TYPE, manifestCodec.encodeProjectManifest(manifest)) });
}

/** Lend the same confirmed v6 graph used by full export to a Site transaction. */
export async function withUnitProject<T>(head: ProjectHead, scope: ProjectLiveScope, use: (project: PinnedProject) => Promise<T>) {
  const pin = new ProjectSessionPin(head, scope);
  try {
    const reader = await pin.reader(scope);
    const { project, run } = await readWorkflowExecutionState(head.id, scope);
    if (!matchesSavedHead(project, head)) throw workflowConflict(project);
    const { source } = await projectRecordSource(reader, head, {
      mode: "full", signal: scope.signal, lookupBaseRecipe: reader.lookupBaseRecipe,
      verifyAuthority: () => verifySavedHead(head, scope),
    }, DEFAULT_V6_FILE_LIMITS, run);
    const observed = await (await getProjectStorageOperations()).readFacts(head.id, scope);
    if (!matchesSavedHead(observed.head, head) || !sameProjectGuard(observed.activeWorkflow,
        run ? { runId: run.run.runId, runVersion: run.run.runVersion, archived: !!run.archived } : null)) throw workflowConflict(project);
    checkProjectLiveScope(scope);
    return await use(source);
  } finally { pin.close(); }
}

/** Take ownership of the pin and the prepared sink for one explicit export. */
export async function writeProjectRecordExport(pin: ProjectRecordExportPin, out: Pick<ProjectStreamSink, keyof ByteSink | "mode" | "maxBytes">,
  options: WriteProjectRecordExportOptions): Promise<FileReceipt> {
  options = { ...options };
  const { signal } = options;
  let abortRequested = false;
  let failure: { cause: unknown } | undefined;
  try {
    signal?.throwIfAborted();
    assertProjectHead(pin.head);
    const head = freezeHistoryValue(structuredClone(pin.head));
    if (out.mode !== options.mode || typeof out.maxBytes !== "bigint" || out.maxBytes <= 0n) exportInvalid("sink mode or limit");
    const verify = async () => {
      const checked: unknown = await options.verifyAuthority(head, signal);
      signal?.throwIfAborted();
      if (checked !== undefined) exportInvalid("authorization callback must throw to refuse");
    };
    await verify();
    const maxFileBytes = out.maxBytes < DEFAULT_V6_FILE_LIMITS.maxFileBytes ? out.maxBytes : DEFAULT_V6_FILE_LIMITS.maxFileBytes;
    // A rejected destination can fail on the real, unpublished header before we walk the full retained history.
    let header = options.mode === "full" ? encodeV6Header(V6_PROJECT_MAGIC) : undefined;
    if (header) {
      if (BigInt(header.length) > maxFileBytes) {
        throw Object.assign(new RangeError("Project export exceeds the v6 file limit"), { code: "history_budget_exceeded" });
      }
      await out.write(header.slice());
    }
    const { source, omissions: projected } = await projectRecordSource(pin, head, options, { ...DEFAULT_V6_FILE_LIMITS, maxFileBytes });
    const { workflowRun, skillSnapshots, evidence } = source.manifest;
    let confirmed: ProjectOmissions | undefined;
    if (options.mode === "current" && projected && !workflowRun && !skillSnapshots && !evidence) {
      // With no retained approval-bearing roles, the projection proves every omission before any bulk file reads.
      confirmed = Object.freeze({ ...projected, approvalBindings: 0 });
      await approveCurrent(options, head, confirmed);
      await verify();
    }
    // Keep publication in Studio. The writer receipt seals validation, bytes and omissions before the
    // real sink finishes. Approval-bearing roles need that scan to settle the exact omission count.
    const receipt = await writeProject(source, options.mode, {
      async write(data) {
        if (!header) return out.write(data);
        if (compareBytes(header, data.subarray(0, header.length)) !== 0) exportInvalid("container header");
        const remaining = data.subarray(header.length);
        header = undefined;
        if (remaining.length) await out.write(remaining);
      },
      abort() {
        abortRequested = true;
        return out.abort();
      },
      async finish() { signal?.throwIfAborted(); },
    }, signal);
    let result = receipt;
    if (options.mode === "current") {
      if (!projected) exportInvalid("missing current omission proof");
      const omissions = checkedOmissions(receipt.omissions, projected);
      if (confirmed && omissions.approvalBindings !== confirmed.approvalBindings) exportInvalid("changed current omission proof");
      if (!confirmed) await approveCurrent(options, head, omissions);
      result = Object.freeze({ ...receipt, omissions: confirmed ?? omissions });
    }
    await verify();
    signal?.throwIfAborted();
    await out.finish();
    return result;
  } catch (cause) {
    failure = { cause };
    if (!abortRequested) {
      try {
        await out.abort();
      } catch (abortError) {
        failure.cause = new AggregateError([cause, abortError], "Project export and sink cleanup failed");
      }
    }
    throw failure.cause;
  } finally {
    try {
      await pin.release();
    } catch (releaseError) {
      if (failure) throw new AggregateError([failure.cause, releaseError], "Project export and pin release failed");
      throw releaseError;
    }
  }
}

export type ProjectExportChoice = WriteProjectRecordExportOptions["mode"];

export type ProjectExportIntent = Pick<Extract<WriteProjectRecordExportOptions, { mode: "full" }>, "mode">
  | Pick<Extract<WriteProjectRecordExportOptions, { mode: "current" }>, "mode" | "confirmOmissions">;

function selectProjectSink(head: ProjectHead, mode: ProjectExportChoice, signal: AbortSignal) {
  const options = { suggestedName: studioFileName("voxelproj", head.summary.title), signal };
  if (getNativeBridge()) return openNativeProjectSink({ ...options, mode });
  if (mode === "current") return openWebCurrentProjectSink({ ...options, mode });
  return openWebProjectSink({ ...options, mode });
}

/** Capture the destination on the click and publish only from the same authenticated head. */
export async function deliverProjectRecordExport(head: ProjectHead, route: ProjectLiveScope, intent: ProjectExportIntent,
  selectSink: (head: ProjectHead, mode: ProjectExportChoice, signal: AbortSignal) =>
    ProjectStreamSink | null | Promise<ProjectStreamSink | null> = selectProjectSink) {
  route.signal.throwIfAborted();
  const { signal } = route;
  const sink = await selectSink(head, intent.mode, signal);
  if (!sink) return null;
  const receipt = await writeSavedProjectRecordExport(head, route, intent, sink);
  if (sink.receipt?.sha256 !== receipt.sha256 || sink.receipt.byteLength !== receipt.byteLength) {
    throw new Error("工程包的交付回执与写入字节不匹配。");
  }
  return { receipt, name: sink.name };
}

export async function writeSavedProjectRecordExport(head: ProjectHead, route: ProjectLiveScope, intent: ProjectExportIntent,
  sink: Parameters<typeof writeProjectRecordExport>[1]) {
  let pin: ProjectSessionPin | undefined;
  let ownedByWriter = false;
  try {
    pin = new ProjectSessionPin(head, route);
    const reader = await pin.reader(route);
    ownedByWriter = true;
    return await writeProjectRecordExport(reader, sink, {
      ...intent, signal: route.signal, lookupBaseRecipe: reader.lookupBaseRecipe,
      async verifyAuthority(pinned) {
        route.signal.throwIfAborted();
        await verifySavedHead(pinned, route);
        checkProjectLiveScope(route);
      },
    });
  } finally {
    pin?.close();
    if (!ownedByWriter) await sink.abort();
  }
}

export async function journalProjectRecordExport(head: ProjectHead, exported: NonNullable<Awaited<ReturnType<typeof deliverProjectRecordExport>>>) {
  const { name, receipt } = exported;
  const scope = receipt.mode === "current" ? "仅当前历史位置" : "完整历史与重做";
  const warnings = receipt.mode === "current" ? projectOmissionWarnings(receipt.omissions) : undefined;
  await updateExports(head.id, { name, revision: receipt.sourceRevision, scope, warnings }, { receipt });
  return listExports(head.id);
}

export function projectOmissionWarnings(omissions: ProjectOmissions) {
  return [
    omissions.historySteps ? `省略 ${omissions.historySteps.toLocaleString()} 步历史。` : "",
    omissions.redoSteps ? `省略 ${omissions.redoSteps.toLocaleString()} 步重做。` : "", omissions.checkpoints ? "省略历史检查点。" : "",
    omissions.workflowHistory ? "省略工作流历史。" : "",
    omissions.recipeLinks ? `省略 ${omissions.recipeLinks.toLocaleString()} 条历史配方链接。` : "",
    omissions.approvalBindings ? `省略 ${omissions.approvalBindings.toLocaleString()} 条失效审批。` : "",
  ].filter(Boolean);
}

type TitleDiscontinuity = (position: number, step: RecordRef, priorTimelineTitle: string, titleBefore: string) => void;

const programMarker = /^program-[0-9a-f]{64}$/u;

function exportPathInvalid(field: string): never {
  throw Object.assign(new TypeError("Invalid project record export " + field), { code: "history_chain_invalid" });
}

export async function openRecordExportPath(head: ProjectHead, title: string, read: RecordReader, signal?: AbortSignal) {
  const { refs, baseId, cursor, latestVersion } = head;
  const base: ProjectPathBase = { baseId, root: refs.base, title, checkpoint: null };
  const opened = await readProjectPath(openProjectPath({
    base, cursor: { position: cursor, editId: head.headEditId, path: refs.cursorNode },
    latest: { position: latestVersion, editId: head.latestEditId, path: refs.tip },
  }), read, signal);
  if (!sameRecordRef(opened.cursor.root, refs.current)) exportPathInvalid("cursor directory");
  return { base, ...opened };
}

/** Split into two ranges along a skip link. Only one range endpoint per level is retained.
 * The chronological consumer also verifies every immediate edge against the emitted predecessor. */
async function* forward(last: ProjectPathRecord, length: number, read: RecordReader): AsyncGenerator<ProjectPathRecord> {
  if (length === 1) {
    yield last;
    return;
  }
  const level = Math.floor(Math.log2(length - 1));
  const ref = level === 0 ? last.node.previous : last.node.jumps[level - 1];
  if (!ref) exportPathInvalid("missing chronological split");
  const split = decodeProjectPathNode(ref, await read(ref));
  const suffix = 2 ** level;
  if (split.node.position !== last.node.position - suffix || split.node.baseId !== last.node.baseId) exportPathInvalid("chronological split");
  yield* forward(split, length - suffix, read);
  yield* forward(last, suffix, read);
}

function workflowReader(lookup: WorkflowRecordLookup, onRoot?: (ref: RecordRef) => void) {
  let recent: { hash: string; state: Awaited<ReturnType<typeof readWorkflowIndex>> } | undefined;
  return async (hash: string) => {
    if (recent?.hash === hash) return recent.state;
    const state = await readWorkflowIndex(hash, async address => {
      const row = await lookup(address);
      if (address === hash) onRoot?.(row.header);
      return row;
    });
    recent = { hash, state };
    return state;
  };
}

export async function recordExportCursorMarker(path: Awaited<ReturnType<typeof openRecordExportPath>>,
  read: RecordReader, lookup: WorkflowRecordLookup, signal?: AbortSignal): Promise<string | null> {
  const workflow = workflowReader(lookup);
  let record = path.cursor.record;
  while (record) {
    const { node } = record;
    const previous: ProjectPathRecord | null = node.previous && decodeProjectPathNode(node.previous, await read(node.previous));
    const step = await readProjectPathStep(node.step, read, workflow, { signal });
    validateProjectPathStep(path.base, previous, record, step);
    const marker = step.step.metadata.entry?.marker;
    if (marker && programMarker.test(marker)) return marker;
    record = previous;
  }
  return null;
}

export async function writeRecordExportHistory(head: ProjectHead, path: Awaited<ReturnType<typeof openRecordExportPath>>,
  read: RecordReader, lookup: WorkflowRecordLookup, intern: InternSideRecord, titleDiscontinuity: TitleDiscontinuity,
  signal?: AbortSignal) {
  const checkpoints: RecordRef[] = [];
  const workflows = new Map<string, RecordRef>();
  let cursorRecipeMarker: string | null = null;
  let baseCheckpointWorkflow: RecordRef | undefined;
  const workflow = workflowReader(lookup, ref => workflows.set(ref.hash, ref));
  const baseCheckpoint = path.latest.record?.node.checkpointPosition ? null : head.checkpoint;
  const base = { ...path.base, checkpoint: baseCheckpoint };
  if (baseCheckpoint) {
    const decoded = await readProjectPathCheckpoint(baseCheckpoint, read, workflow, { signal });
    validateProjectPathCheckpoint(base, { token: { position: 0, editId: null, path: null }, record: null, root: base.root, title: base.title }, decoded);
    if (sameWorkflowRef(decoded.checkpoint.metadata.workflow, baseHistoryMetadata([], undefined).workflow)) {
      baseCheckpointWorkflow = workflows.values().next().value;
    }
    checkpoints.push(baseCheckpoint);
  }

  async function* steps(tip: ProjectPathRecord) {
    let previous: ProjectPathRecord | null = null;
    for await (const record of forward(tip, tip.node.position, read)) {
      signal?.throwIfAborted();
      const { node } = record;
      if (node.position === head.cursor && !sameRecordRef(record.ref, path.cursor.token.path!)) exportPathInvalid("cursor lineage");
      const step = await readProjectPathStep(node.step, read, workflow, { signal });
      validateProjectPathStep(base, previous, record, step);
      const priorTitle = previous?.node.title ?? base.title;
      const entry = step.step.metadata.entry;
      if (entry?.title && entry.title.before !== priorTitle) {
        titleDiscontinuity(node.position, node.step, priorTitle, entry.title.before);
      }
      if (node.position <= head.cursor && entry?.marker && programMarker.test(entry.marker)) cursorRecipeMarker = entry.marker;
      if (node.checkpoint) {
        const decoded = await readProjectPathCheckpoint(node.checkpoint, read, workflow, { signal });
        validateProjectPathCheckpoint(base, { record, root: node.root, title: node.title, token: { position: node.position, editId: node.nodeId, path: record.ref } }, decoded);
        checkpoints.push(node.checkpoint);
      }
      previous = record;
      yield node.step;
    }
  }

  const tip = path.latest.record;
  const segments = tip ? await writeV6SideRefs(steps(tip), intern, { expectedType: 6, signal }) : undefined;
  const latestCheckpoint = checkpoints.at(-1) ?? null;
  if (latestCheckpoint ? !head.checkpoint || !sameRecordRef(head.checkpoint, latestCheckpoint) : head.checkpoint !== null) {
    exportPathInvalid("latest checkpoint");
  }
  return { cursorRecipeMarker, baseCheckpointWorkflow, segments,
    checkpoints: checkpoints.length ? await writeV6SideRefs(checkpoints, intern, { expectedType: 7, signal }) : undefined,
    workflowRefs: tip && workflows.size ? await writeV6SideRefs(workflows.values(), intern, { expectedType: 10, signal }) : undefined };
}

// The canonical writer validates all output budgets and reports its exact byte count.
// A probe consumes the stream immediately and never opens a destination.
const discardOutput: ByteSink = { async write() {}, async finish() {}, async abort() {} };

function refusal(error: unknown, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!(error instanceof Error)) throw error;
  return Object.freeze({ status: "blocked", confidence: "unknown", measurements: null, reason: error.message } as const);
}

/** Probe only the requested v6 mode using the export target's limits on the pin.
 * The caller owns the pin and must release it once this call settles. */
export async function probePortableCapacity<Mode extends ProjectWriteMode>(pin: PinnedProject, mode: Mode,
  signal?: AbortSignal): Promise<PortableCapacityProbe<Mode>> {
  signal?.throwIfAborted();
  const limits = Object.freeze({ ...(pin.limits ?? DEFAULT_V6_FILE_LIMITS) });
  const { manifest, manifestRef, readonlyReason, cursorRecipeMarker } = pin;
  const target = { mode, manifestHash: manifestRef.hash, limits, limitBytes: Number(limits.maxFileBytes),
    ...(mode === "current" && { cursorRecipeMarker }) };
  try {
    const { byteLength, sourceRevision, sha256, omissions } = await writeProject({
      manifest, manifestRef, readonlyReason, cursorRecipeMarker, limits, readRecord: pin.readRecord.bind(pin), readRecordByHash: pin.readRecordByHash.bind(pin), release: () => pin.release(),
    }, mode, discardOutput, signal);
    signal?.throwIfAborted();
    // A successful v6 write is bounded by the 2 GiB format ceiling.
    const measurements = Object.freeze({ sourceRevision, byteLength: Number(byteLength), sha256, omissions });
    return Object.freeze({ ...target, status: "ok", confidence: "exact", measurements,
      reason: `The ${mode === "full" ? "full" : "current-only"} project export needs ${byteLength} bytes.` });
  } catch (error) {
    return Object.freeze({ ...target, ...refusal(error, signal) });
  }
}

/** The caller transfers the pin for this explicit bounded compatibility conversion. */
export async function readPortableStorageProject(reader: ProjectLiveReader, scope: ProjectLiveScope): Promise<PortableProject> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0n;
  const maxBytes = WEB_V6_FILE_LIMITS.maxFileBytes;
  await writeProjectRecordExport(reader, {
    mode: "full", maxBytes,
    async write(chunk) {
      bytes += BigInt(chunk.byteLength);
      if (bytes > maxBytes) throw new RangeError("Project exceeds the compatibility file budget.");
      chunks.push(Uint8Array.from(chunk));
    },
    async finish() {},
    async abort() { chunks.length = 0; },
  }, {
    mode: "full", signal: scope.signal, lookupBaseRecipe: reader.lookupBaseRecipe,
    verifyAuthority() { checkProjectLiveScope(scope); },
  });
  const source = webProjectSource(new File(chunks, "project.voxelproj"), scope.signal);
  chunks.length = 0;
  const opened = await openProject(source, WEB_V6_FILE_LIMITS, scope.signal);
  try {
    const project = await portableProjectFromOpened(opened, scope.signal);
    scope.signal.throwIfAborted();
    return project;
  } finally {
    if (opened.version === 6) await opened.release();
  }
}
