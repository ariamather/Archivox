import type { SceneBlock, SceneHistorySnapshot } from "../../core/src/index.ts";
import { CHECKPOINT_HISTORY_BYTES, CHECKPOINT_HISTORY_STEPS, type HistoryPoint } from "../../core/src/historyReplay.ts";
import {
  applyStepPages, baseHistoryMetadata, exportHistoryEdit, exportWorkflowState, historyToken, prepareStep, readHistoryEntryMeta, workflowStateRef,
  type HistoryMetadata, type HistoryStep, type WorkflowStateRef,
} from "../../core/src/historySteps.ts";
import type { SceneHead } from "../../core/src/sceneOverlay.ts";
import { SCENE_PAGE_VOLUME, scenePagePosition } from "../../core/src/renderProtocol.ts";
import { ScenePageRoot, sameHistoryPage } from "../../core/src/scenePageRoot.ts";
import { AIR, coordinateKey, encodeBlock, isInteger, isRecord, readBlock } from "../../core/src/sceneValues.ts";
import { loftHistoryBudget } from "../../core/src/workflowGuideProfiles.ts";
import type { PortableProject } from "./index.ts";
import { createPageReader } from "./pageCodec.ts";
import { iterateV6HistorySteps, V6_HISTORY_CHECKPOINT, V6_HISTORY_STEP, writeV6HistoryCheckpoint, writeV6HistoryStep } from "./v6History.ts";
import type { OpenedV6Project } from "./v6Project.ts";
import { readV6ProjectRoot, writeV6ProjectNamedParts, writeV6ProjectRoot } from "./v6ProjectHistory.ts";
import { MAX_V6_SMALL_RECORD_BYTES, sameRecordRef, type Hash, type RecordReader, type RecordRef } from "./v6Records.ts";
import { readV6SideRefs, V6_SIDE_DATA_TYPE, writeV6SideRefs, type InternSideRecord } from "./v6SideRecords.ts";
import { createWorkflowIndexWriter, readWorkflowIndex } from "./v6Workflow.ts";
import { portableResidentBytes, type PortableBudget } from "./v6PortableBudget.ts";

type Size = PortableProject["size"];
const initialHead: SceneHead = { cursor: 0, latestVersion: 0, revision: 0, blockRevision: 0 };
const programMarker = /^program-[0-9a-f]{64}$/u;

function invalid(field: string): never {
  throw new TypeError(`Invalid PortableProject ${field}`);
}

export function portableLoss(field: string, action = "Use the v6 record interface (openProject and writeProject)."): never {
  throw new TypeError(`PortableProject cannot preserve ${field}. ${action}`);
}

function* blocks(rows: SceneHistorySnapshot["base"], size: Size, allowAir: boolean, signal?: AbortSignal): Generator<SceneBlock> {
  if (!Array.isArray(rows)) invalid("block list");
  const seen = new Set<string>();
  for (const row of rows) {
    signal?.throwIfAborted();
    if (!isRecord(row)) invalid("block row");
    const { x, y, z, state, entity } = row;
    if (state === AIR && (!allowAir || entity !== undefined)) invalid("air block row");
    const block = readBlock({ x, y, z, state, entity: entity === undefined ? undefined : entityBytes(entity) });
    if (block.x < 0 || block.y < 0 || block.z < 0 || block.x >= size.width || block.y >= size.height || block.z >= size.length) {
      invalid("block outside project size");
    }
    const key = coordinateKey(block);
    if (seen.has(key)) invalid("duplicate block coordinate");
    seen.add(key);
    yield block;
  }
}

function entityBytes(input: unknown) {
  if (!Array.isArray(input)) invalid("block entity byte array");
  if (input.length > MAX_V6_SMALL_RECORD_BYTES) throw new RangeError("PortableProject block entity exceeds the v6 record limit");
  return Uint8Array.from(input, byte => {
    if (!isInteger(byte) || byte < 0 || byte > 255) invalid("block entity byte");
    return byte;
  });
}

function editIndex<T extends { at: number }>(rows: readonly T[] | undefined, count: number, field: string) {
  const index = new Map<number, T>();
  if (rows === undefined) return index;
  if (!Array.isArray(rows)) invalid(field);
  for (const row of rows as readonly T[]) {
    if (!row || !isInteger(row.at) || row.at < 0 || row.at >= count || index.has(row.at)) invalid(field);
    index.set(row.at, row);
  }
  return index;
}

function readSnapshotHeader(snapshot: SceneHistorySnapshot) {
  if (snapshot?.formatVersion !== 1 || !Array.isArray(snapshot.edits)) invalid("history snapshot");
  const { cursor, revision, edits } = snapshot;
  if (!isInteger(cursor) || cursor < 0 || cursor > edits.length ||
      !isInteger(revision) || revision < edits.length + Number(cursor < edits.length)) invalid("history cursor or revision");
  const entries = editIndex(snapshot.entryMeta, edits.length, "entry metadata");
  const parts = editIndex(snapshot.partEdits, edits.length, "part edits");
  const workflow = editIndex(snapshot.workflowEdits, edits.length, "workflow edits");
  return { cursor, revision, edits, entries, parts, workflow };
}

function checkPartBatch(changes: unknown) {
  if (!Array.isArray(changes) || !changes.length) invalid("part edit batch");
  const seen = new Set<string>();
  for (const change of changes) {
    if (!isRecord(change) || typeof change.id !== "string" || seen.has(change.id)) invalid("part edit identity");
    seen.add(change.id);
  }
}

function validateWorkflowEdits(workflow: ReturnType<typeof readSnapshotHeader>["workflow"], base: WorkflowStateRef,
  reserveHistory: ReturnType<typeof loftHistoryBudget>, signal?: AbortSignal) {
  const validated = new Map<number, WorkflowStateRef>();
  let prior = base;
  for (const [at, edit] of workflow) {
    signal?.throwIfAborted();
    if (edit.state === undefined || Object.keys(edit).some(key => key !== "at" && key !== "state")) invalid("workflow edit state");
    prior = workflowStateRef(edit.state, prior, reserveHistory);
    validated.set(at, prior);
  }
  return validated;
}

export function differentRoots(a: ScenePageRoot, b: ScenePageRoot, signal?: AbortSignal): boolean {
  if (a === b) return false;
  if (a.pageCount !== b.pageCount || a.blockCount !== b.blockCount) return true;
  for (const key of a.pageKeys()) {
    signal?.throwIfAborted();
    if (!sameHistoryPage(a.page(key)!, b.page(key) ?? null, signal)) return true;
  }
  return false;
}

type PortableHistoryEntry = { step: HistoryStep; point: HistoryPoint; checkpointDue: boolean };
type PortableHistoryResult = {
  current: HistoryPoint;
  latest: HistoryPoint;
  blockRevision: number;
  hasRecipeMarker(marker: string): boolean;
};

/** Prepare one real retained step at a time for either record writer. */
export function derivePortableHistory({ sourceProjectId, title, size, snapshot }: PortableProject, signal?: AbortSignal) {
  const { cursor, edits, entries, parts, workflow } = readSnapshotHeader(snapshot);
  const lineageId = (version: number) => `${sourceProjectId}:${version}`;
  let baseTitle = title, firstTitleAt = edits.length;
  for (const [at, { meta }] of entries) {
    const titleChange = readHistoryEntryMeta(meta).title;
    if (titleChange && at < firstTitleAt) {
      firstTitleAt = at;
      baseTitle = titleChange.before;
    }
  }
  const reserveHistory = loftHistoryBudget();
  const base: HistoryPoint = { id: lineageId(0), version: 0,
    root: ScenePageRoot.from({ forEachBlock(visit) {
      for (const block of blocks(snapshot.base, size, false, signal)) visit(block);
    } }, historyToken(sourceProjectId, initialHead), signal),
    metadata: baseHistoryMetadata(snapshot.baseParts === undefined ? [] : snapshot.baseParts, snapshot.baseWorkflow, reserveHistory) };
  const validatedWorkflow = validateWorkflowEdits(workflow, base.metadata.workflow, reserveHistory, signal);
  return { base, baseTitle, entries: steps() };

  function* steps(): Generator<PortableHistoryEntry, PortableHistoryResult, undefined> {
    const markers = new Set<string>();
    let head = initialHead, latest = base, current = base;
    let checkpointAt = 0, checkpointBytes = 0;
    for (const [at, rows] of edits.entries()) {
      signal?.throwIfAborted();
      const meta = entries.get(at)?.meta;
      const partChanges = parts.get(at)?.changes;
      if (parts.has(at)) checkPartBatch(partChanges);
      const titleChange = meta && readHistoryEntryMeta(meta).title;
      if (titleChange && titleChange.before !== (latest.metadata.title ?? baseTitle)) invalid("title history chain");
      const prepared = prepareStep(latest.root, head, { blocks: [...blocks(rows, size, true, signal)], partChanges, meta },
        { metadata: latest.metadata, parentId: latest.id, stepId: lineageId(at + 1), validatedWorkflow: validatedWorkflow.get(at) });
      if (!prepared) invalid("empty history edit");
      const { step, afterRoot, to, state } = prepared;
      head = to;
      latest = { id: step.id, version: step.version, root: afterRoot, metadata: state };
      if (step.version === cursor) current = latest;
      const marker = step.metadata.entry?.marker;
      if (marker && programMarker.test(marker)) markers.add(marker);
      checkpointBytes += step.bytes;
      const checkpointDue = step.version - checkpointAt >= CHECKPOINT_HISTORY_STEPS || checkpointBytes >= CHECKPOINT_HISTORY_BYTES;
      if (checkpointDue) {
        checkpointAt = step.version;
        checkpointBytes = 0;
      }
      yield { step, point: latest, checkpointDue };
    }
    if ((current.metadata.title ?? baseTitle) !== title) invalid("current title does not match the snapshot cursor");
    const blockRevision = head.blockRevision + Number(differentRoots(current.root, latest.root, signal));
    return { current, latest, blockRevision, hasRecipeMarker: marker => markers.has(marker) };
  }
}

export async function writePortableHistory(project: PortableProject, intern: InternSideRecord, signal?: AbortSignal) {
  const { base, baseTitle, entries } = derivePortableHistory(project, signal);
  const { size, snapshot } = project;
  const { cursor, revision, edits, baseWorkflow } = snapshot;
  const options = { signal };
  const baseRoot = await writeV6ProjectRoot(base.root, intern, options);
  const writer = createWorkflowIndexWriter(intern);
  const baseWorkflowIndex = baseWorkflow === undefined ? undefined : await writer.write(base.metadata.workflow);
  const baseParts = await writeParts(base.metadata);
  const workflowRefs = new Map<Hash, RecordRef>();
  const checkpoints: RecordRef[] = [];
  let entry = entries.next();
  const segments = entry.done ? undefined : await writeV6SideRefs(steps(), intern, { ...options, expectedType: V6_HISTORY_STEP });
  if (!entry.done) invalid("incomplete history derivation");
  const { current, latest, blockRevision, hasRecipeMarker } = entry.value;
  const currentRoot = current.root === base.root ? baseRoot : await writeV6ProjectRoot(current.root, intern, options);
  const partsRef = current.metadata.parts === base.metadata.parts ? baseParts : await writeParts(current.metadata);
  const workflowIndex = current.metadata.workflow === base.metadata.workflow ? baseWorkflowIndex : await writer.write(current.metadata.workflow);
  return { history: { baseId: base.id, baseTitle, baseRoot, currentRoot, cursor, revision, blockRevision,
    latestVersion: edits.length, redo: edits.length - cursor, headEditId: cursor ? current.id : null,
    latestEditId: edits.length ? latest.id : null, ...(segments && { segments }), ...(baseParts && { baseParts }),
    ...(partsRef && { parts: partsRef }), ...(baseWorkflowIndex && { baseWorkflowIndex }), ...(workflowIndex && { workflowIndex }),
    ...(workflowRefs.size && { workflowRefs: await writeV6SideRefs(workflowRefs.values(), intern, { ...options, expectedType: V6_SIDE_DATA_TYPE }) }),
    ...(checkpoints.length && { checkpoints: await writeV6SideRefs(checkpoints, intern, { ...options, expectedType: V6_HISTORY_CHECKPOINT }) }),
  }, hasRecipeMarker };

  function writeParts(metadata: HistoryMetadata) {
    return metadata.parts.size ? writeV6ProjectNamedParts(metadata.parts.values(), size, intern, options) : undefined;
  }

  async function writeWorkflow(ref: WorkflowStateRef) {
    const index = await writer.write(ref);
    workflowRefs.set(index.hash, index);
    return index.hash;
  }

  async function* steps() {
    while (!entry.done) {
      const { step, point, checkpointDue } = entry.value;
      yield await writeV6HistoryStep(step, intern, writeWorkflow);
      if (checkpointDue) {
        const root = await writeV6ProjectRoot(point.root, intern, options);
        checkpoints.push(await writeV6HistoryCheckpoint(point, root, intern, writeWorkflow));
      }
      entry = entries.next();
    }
  }
}

async function readBase(project: OpenedV6Project, read: RecordReader, budget: PortableBudget) {
  const base: SceneHistorySnapshot["base"] = [];
  const pages = createPageReader(read);
  for await (const { px, py, pz, page } of pages.readDirectory(project.manifest.baseRoot)) {
    const decoded = await pages.readPage(page);
    const entities = new Map(decoded.copyBlockEntities().map(({ index, bytes }) => [index, bytes]));
    for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
      const id = decoded.stateIdAt(index);
      if (!id) continue;
      const state = decoded.palette[id - 1], entity = entities.get(index);
      budget.charge(64 + 2 * state.length + 8 * (entity?.length ?? 0));
      base.push(encodeBlock({ ...scenePagePosition({ px, py, pz }, index), state, entity }));
    }
  }
  return base;
}

export function retainPortableEdit(snapshot: SceneHistorySnapshot, step: HistoryStep, budget: PortableBudget): void {
  budget.charge(32 + 64 * step.blockCount);
  for (const { after } of step.blocks()) {
    if (after) budget.charge(2 * after.state.length + 8 * (after.entity?.length ?? 0));
  }
  const { parts, workflow, entry } = step.metadata;
  budget.value(parts);
  budget.value(workflow?.after);
  budget.value(entry);
  const edit = exportHistoryEdit(step);
  const at = snapshot.edits.length;
  snapshot.edits.push(edit.blocks);
  if (edit.partChanges) (snapshot.partEdits ??= []).push({ at, changes: edit.partChanges });
  if (edit.meta) (snapshot.entryMeta ??= []).push({ at, meta: edit.meta });
  if (edit.workflow) (snapshot.workflowEdits ??= []).push({ at, state: edit.workflow });
}

function readSteps(project: OpenedV6Project, segments: RecordRef, read: RecordReader, signal?: AbortSignal) {
  const { baseId, cursor, headEditId, latestVersion, latestEditId } = project.manifest;
  const options = { signal, maxHistoryWorkingBytes: portableResidentBytes };
  let pending: { ref: RecordRef; raw: Uint8Array } | undefined;
  const refs = readV6SideRefs(segments, async ref => {
    const raw = await read(ref);
    if (ref.type === V6_HISTORY_STEP) pending = { ref, raw };
    return raw;
  }, { signal, expectedType: V6_HISTORY_STEP });
  const readStep: RecordReader = async ref => {
    if (!pending || !sameRecordRef(ref, pending.ref)) return read(ref);
    const { raw } = pending;
    pending = undefined;
    return raw;
  };
  const workflows = new Map<Hash, WorkflowStateRef>();
  return iterateV6HistorySteps({ baseId, cursor, cursorId: headEditId ?? baseId, latest: latestVersion, latestId: latestEditId ?? baseId },
    refs, readStep, async hash => {
      const prior = workflows.get(hash);
      if (prior) return prior;
      const workflow = await readWorkflowIndex(hash, async refHash => {
        signal?.throwIfAborted();
        return project.readRecordByHash(refHash);
      });
      if (workflows.size === 2) workflows.delete(workflows.keys().next().value!);
      workflows.set(hash, workflow);
      return workflow;
    }, options);
}

export async function readPortableHistory(project: OpenedV6Project, read: RecordReader, budget: PortableBudget,
  signal?: AbortSignal): Promise<SceneHistorySnapshot> {
  const { manifest, history } = project;
  const { sourceProjectId, size, cursor, revision, redo, blockRevision, segments } = manifest;
  if (manifest.mode === "full" && manifest.baseId !== `${sourceProjectId}:0`) portableLoss("the full history base identity");
  const snapshot: SceneHistorySnapshot = { formatVersion: 1, cursor, revision, base: await readBase(project, read, budget), edits: [] };
  const baseParts = [...history.base.parts.values()];
  if (baseParts.length) {
    budget.value(baseParts);
    snapshot.baseParts = structuredClone(baseParts);
  }
  if (manifest.mode === "full" ? manifest.baseWorkflowIndex : manifest.workflowIndex) {
    budget.value(history.base.workflow);
    snapshot.baseWorkflow = exportWorkflowState(history.base.workflow);
  }
  if (!segments) {
    if (blockRevision !== 0) portableLoss("the block revision");
    return snapshot;
  }
  const cursorHead = { ...initialHead, cursor };
  const token = historyToken(sourceProjectId, cursorHead);
  const cursorRoot = redo ? await readV6ProjectRoot(manifest.currentRoot, size, read, token,
    { signal, maxStateBytes: portableResidentBytes }) : undefined;
  let latest = cursorRoot, touched = 0;
  for await (const step of readSteps(project, segments, read, signal)) {
    if (step.id !== `${sourceProjectId}:${step.version}`) portableLoss("a full history edit identity");
    if (latest && step.version > cursor) latest = applyStepPages(latest, step, true, { ...token, cursor: step.version }, signal);
    retainPortableEdit(snapshot, step, budget);
    touched += Number(step.blockCount > 0);
  }
  if (blockRevision !== touched + Number(!!cursorRoot && differentRoots(cursorRoot, latest!, signal))) portableLoss("the block revision");
  return snapshot;
}
