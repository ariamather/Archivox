import {
  readSourceBytes, projectHeadToken, sameProjectExpected, type Expected, type ProjectHead,
  stageProjectAttachments, type ProjectAttachmentChanges, type ProjectAttachmentContext,
  type ProjectAttachmentRoles, encodeProjectAttachments, readProjectAttachmentDescriptor,
  type ProjectAttachmentsRecord, type ProjectRecordReader, type ProjectRecordRef, cacheReferenceRecords,
  readProjectReferenceItems,
} from "./records.ts";
import type { SceneBlock } from "../../../../packages/core/src/index.ts";
import { historyToken } from "../../../../packages/core/src/historySteps.ts";
import { ScenePageRoot } from "../../../../packages/core/src/scenePageRoot.ts";
import { AIR, readBlock } from "../../../../packages/core/src/sceneValues.ts";
import {
  iterateV6AssetBlocks, type V6ProjectVoxelAsset, readV6ProjectAssets, writeV6ProjectAssets,
  type V6ProjectAssetRefs, portableReferenceAsset,
} from "../../../../packages/project-file/src/v6ProjectAssets.ts";
import {
  type RecordRef, sameRecordRef, canonicalJsonBytes, recordRef, type RecordReader,
} from "../../../../packages/project-file/src/v6Records.ts";
import type { ProjectLivePreparationSession } from "./session.ts";
import { prepareProjectRecordEdit, type ProjectRecordEditRequest, projectRecordEditRecords } from "./prepareEdit.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./scope.ts";
import type { Size } from "../scene.ts";
import type { ByteSource } from "../../../../packages/project-file/src/v6Container.ts";
import type { PortableRecipe } from "../../../../packages/project-file/src/index.ts";
import {
  writeV6SideJson, writeV6SideRefs, type InternSideRecord, readV6SideJson, readV6SideRefs,
} from "../../../../packages/project-file/src/v6SideRecords.ts";
import type { AgentProgramRecord } from "../agentProgramsStorage.ts";
import { toProjectJson } from "../projectPersistenceProtocol.ts";
import type { V6ProjectManifest } from "../../../../packages/project-file/src/v6Manifest.ts";
import type { StoredSourceFormat } from "../../../../packages/project-file/src/sourceFormat.ts";
import { MAX_SCHEMATIC_FILE_BYTES } from "../../../../packages/schematic/src/index.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import {
  saveStudioFile, studioFileName, withFileSaveBoundary, documentMetadataOnly, readBlueprint,
} from "../projectFiles.ts";
import { downloadBrowserBlob, PROJECT_STREAM_PART_BYTES } from "./streams.ts";
import type { OpenedV6Project } from "../../../../packages/project-file/src/v6Project.ts";
import { getProjectStorageOperations } from "./binding.ts";
import { matchesSavedHead, projectConflict } from "../projectWriteSet.ts";
import type { ReferenceAsset, ReferenceAssetMetadata } from "../../../../packages/project-file/src/referenceAssets.ts";


export interface AssetOrigin { projectId?: string; projectTitle?: string; assetId: string; version: number; }

export interface AssetVersion { version: number; size: Size; blocks: SceneBlock[]; created: number; source?: AssetOrigin; }

export interface Asset { id: string; title: string; projectId: string; updated: number; versions: AssetVersion[]; }

type AssetContent = Pick<AssetVersion, "size" | "blocks">;
export interface SaveAsset extends AssetContent {
  projectId: string; title: string; expectedGeneration: number; assetId?: string; expectedVersion?: number;
}

export interface CopyAsset {
  sourceProjectId: string; sourceAssetId: string; version: number; targetProjectId: string; expectedGeneration?: number;
}

export type ProjectAssetWriteBinding = Pick<ProjectRecordEditRequest, "opId" | "expected" | "refsDigest" | "guard"> &
  Readonly<{ signal: AbortSignal }>;

export class ProjectAssetConflictError extends Error {
  readonly code = "project_conflict";
  readonly current: Expected | null;

  constructor(current: Expected | null) {
    super("另一个窗口已更新该工程。请重新载入，或将未保存改动另存为副本。");
    this.current = current;
  }
}

function assetTitle(title: string): string {
  const name = title.trim();
  if (!name || name.length > 80 || name.includes("\0")) throw new Error("请输入 1 至 80 字的素材名称。");
  return name;
}

function compareBlocks(a: SceneBlock, b: SceneBlock) { return a.x - b.x || a.y - b.y || a.z - b.z; }

function assetContent({ size, blocks }: AssetContent, head: ProjectHead, signal: AbortSignal) {
  if ([size.width, size.height, size.length].some(axis => !Number.isSafeInteger(axis) || axis < 1 || axis > 65_535)) {
    throw new Error("素材尺寸无效。");
  }
  const root = ScenePageRoot.from({ forEachBlock(visit) {
    for (const block of blocks) {
      const { x, y, z } = block;
      if (x < 0 || x >= size.width || y < 0 || y >= size.height || z < 0 || z >= size.length) throw new Error("素材中有方块超出了尺寸范围。");
      const cell = readBlock(block);
      if (cell.state !== AIR) visit(cell);
    }
  } }, historyToken(head.id, head), signal);
  if (!root.blockCount) throw new Error("选区内没有可保存的方块。");
  if (root.blockCount !== blocks.length) throw new Error("素材中包含空气或重复的方块。");
  const pages = Array.from(root.pageKeys(), key => root.page(key)!) .sort((a, b) => a.px - b.px || a.py - b.py || a.pz - b.pz);
  return { content: { size: { ...size }, blocks: [...root.blockValues()].sort(compareBlocks) }, pageCount: pages.length, pages: { *[Symbol.iterator]() {
      for (const page of pages) { signal.throwIfAborted(); yield page.exportSnapshot(); }
    } } };
}

async function assetVersion(row: V6ProjectVoxelAsset): Promise<AssetVersion> {
  const blocks: SceneBlock[] = [];
  let height = 1;
  for await (const block of iterateV6AssetBlocks(row)) {
    blocks.push(block);
    height = Math.max(height, block.y + 1);
  }
  const { width, length, version = 1, created = 0, sourceId, sourceProjectId, sourceProjectTitle, sourceVersion } = row;
  return { version, size: { width, height: row.height ?? height, length }, blocks: blocks.sort(compareBlocks), created,
    ...(sourceId === undefined ? {} : { source: { assetId: sourceId, version: sourceVersion ?? 1,
      ...(sourceProjectId !== undefined && { projectId: sourceProjectId }),
      ...(sourceProjectTitle !== undefined && { projectTitle: sourceProjectTitle }) } }) };
}

async function assetList(projectId: string, rows: AsyncIterable<V6ProjectVoxelAsset> | Iterable<V6ProjectVoxelAsset> = []) {
  const groups = new Map<string, Asset>();
  for await (const row of rows) {
    const id = row.lineageId ?? row.id;
    let asset = groups.get(id);
    if (!asset) {
      asset = { id, title: row.title, projectId, updated: 0, versions: [] };
      groups.set(id, asset);
    }
    asset.versions.push(await assetVersion(row));
  }
  for (const asset of groups.values()) {
    asset.versions.sort((a, b) => a.version - b.version);
    asset.updated = asset.versions.at(-1)!.created;
  }
  return [...groups.values()];
}

/** The caller releases the pin after this detached DTO list is returned. */
export async function readProjectAssets(pin: ProjectAssetReadPin, signal?: AbortSignal): Promise<Asset[]> {
  const roles = (await readPinnedAttachments(pin, signal))?.descriptor.roles;
  const root = roles?.assets;
  const rows = root && (await readPinnedAssetRoles(pin, "assets", root, signal)).assets;
  const assets = await assetList(pin.head.id, rows);
  if (assets.length && roles?.sideRefs && pin.head.lineage === pin.head.baseId) {
    await restoreMigratedAssetTimes(pin, assets, roles.sideRefs, signal);
  }
  return assets;
}

async function restoreMigratedAssetTimes(pin: ProjectAssetReadPin, assets: Asset[], root: RecordRef, signal?: AbortSignal) {
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  for await (const { value } of readProjectSideItems(root, ref => pin.readRecord(ref, signal), signal)) {
    if (value.category !== "legacy-v2-asset") continue;
    const legacy = value.data as { asset?: { id?: string; updated?: number }; versions?: { version: number }[] } | undefined;
    const id = legacy?.asset?.id;
    const updated = legacy?.asset?.updated;
    if (typeof id !== "string" || typeof updated !== "number" || !Number.isSafeInteger(updated) || updated < 0 ||
        !Array.isArray(legacy?.versions)) throw new TypeError("Invalid migrated project asset metadata");
    const asset = byId.get(id);
    if (!asset || asset.versions.length !== legacy.versions.length) continue;
    const versions = new Set(legacy.versions.map(row => row.version));
    if (asset.versions.every(row => versions.has(row.version))) asset.updated = updated;
  }
}

function requireAssetTarget(session: ProjectLivePreparationSession, binding: ProjectAssetWriteBinding,
  id: string, generation?: number) {
  const { head, prior, priorPinId } = session;
  binding.signal.throwIfAborted();
  if (head && head.id !== id) throw new TypeError("Invalid project asset target pin");
  if (!head || !sameProjectExpected(projectHeadToken(head), binding.expected) || head.refsDigest !== binding.refsDigest ||
      (generation !== undefined && head.generation !== generation)) {
    throw new ProjectAssetConflictError(head && projectHeadToken(head));
  }
  if (head.summary.archived) throw new Error("请恢复这个工程后再保存素材。");
  if (!prior || !priorPinId) throw new Error("Project asset write requires a live target pin");
  const records = projectRecordEditRecords(session, prior.lookupPriorWorkflow, binding.signal);
  const pin = { head, readRecord: records.read };
  return { pin, records };
}

async function targetItems(pin: ProjectAssetReadPin, signal: AbortSignal) {
  const descriptor = await readPinnedAttachments(pin, signal);
  const items = [];
  for await (const item of readAssetIndex(descriptor?.descriptor.roles.assets, pin.readRecord, signal)) items.push(item);
  return { descriptor, items };
}

type AssetTarget = ReturnType<typeof requireAssetTarget> & Awaited<ReturnType<typeof targetItems>>;
type Geometry = Pick<V6ProjectVoxelAsset, "pageCount" | "pages">;

function versionRow(id: string, asset: Asset, version: AssetVersion, geometry: Geometry): V6ProjectVoxelAsset {
  const { source, created, size } = version;
  return { ...size, id, title: asset.title, lineageId: asset.id, version: version.version, created, pageCount: geometry.pageCount, pages: geometry.pages,
    ...(source && { sourceId: source.assetId, sourceVersion: source.version,
      ...(source.projectId !== undefined && { sourceProjectId: source.projectId }),
      ...(source.projectTitle !== undefined && { sourceProjectTitle: source.projectTitle }) }) };
}

async function prepareAssetEdit(session: ProjectLivePreparationSession, binding: ProjectAssetWriteBinding,
  target: AssetTarget, asset: Asset, geometry: Geometry) {
  const { pin, records, descriptor, items } = target;
  const { signal, ...bound } = binding;
  const version = asset.versions.at(-1)!;
  const canonicalId = `${asset.id}@${version.version}`;
  // Imported items may use arbitrary opaque IDs, independent of their logical lineage and version.
  const id = items.some(row => row.id === canonicalId) ? crypto.randomUUID() : canonicalId;
  const item = await stageAssetItem(versionRow(id, asset, version, geometry), pin.head.summary.size, records.intern, signal);
  let position = items.length;
  for (const [index, row] of items.entries()) {
    if (row.lineage === asset.id) position = index + 1;
  }
  const refs = items.map(row => row.ref);
  refs.splice(position, 0, item);
  const assets = await writeAssetIndex(refs, records.intern, signal);
  const attachments = await stagePinnedAssetRoles(descriptor, { assets }, records.intern);
  const prepared = await prepareProjectRecordEdit(session, { ...bound, projectId: pin.head.id, origin: "user",
    operation: { kind: "update", size: { kind: "keep" }, updated: asset.updated, attachments, session: null },
  }, { signal, lookupPriorWorkflow: session.prior!.lookupPriorWorkflow });
  return { asset, ...prepared };
}

export async function prepareProjectAssetSave(session: ProjectLivePreparationSession, input: SaveAsset,
  binding: ProjectAssetWriteBinding) {
  const target = requireAssetTarget(session, binding, input.projectId, input.expectedGeneration);
  const { pin } = target;
  const { signal } = binding;
  const geometry = assetContent(input, pin.head, signal);
  const prior = await targetItems(pin, signal);
  const now = Date.now();
  let asset: Asset;
  if (input.assetId === undefined) {
    asset = { id: crypto.randomUUID(), projectId: pin.head.id, title: assetTitle(input.title), updated: now, versions: [] };
  } else {
    const refs = prior.items.filter(row => row.lineage === input.assetId).map(row => row.ref);
    if (refs.length === 0) throw new Error("当前工程中没有这个素材。");
    const [existing] = await assetList(pin.head.id, await readSelectedAssetRows(pin, refs, signal));
    if (!existing || existing.id !== input.assetId) throw new TypeError("Invalid pinned project asset lineage");
    const latest = existing.versions.at(-1)!.version;
    if (latest !== input.expectedVersion) throw new Error("素材已有更新，请重新载入素材库。");
    asset = { ...existing, updated: now };
  }
  const version = (asset.versions.at(-1)?.version ?? 0) + 1;
  if (!Number.isSafeInteger(version)) throw new Error("素材已达到版本上限。");
  asset.versions.push({ ...geometry.content, version, created: now });
  return prepareAssetEdit(session, binding, { ...target, ...prior }, asset, geometry);
}

async function findSelectedRow(pin: ProjectAssetReadPin, refs: RecordRef[], input: CopyAsset, signal: AbortSignal) {
  if (refs.length) {
    for await (const row of await readSelectedAssetRows(pin, refs, signal) ?? []) {
      if ((row.version ?? 1) === input.version && (row.lineageId ?? row.id) === input.sourceAssetId) return row;
    }
  }
  throw new Error("无法找到要复制的素材版本。");
}

/** A distinct source project must stay pinned under the same live store until this callback resolves. */
export async function prepareProjectAssetCopy(session: ProjectLivePreparationSession, input: CopyAsset,
  binding: ProjectAssetWriteBinding, source?: ProjectAssetReadPin) {
  const target = requireAssetTarget(session, binding, input.targetProjectId, input.expectedGeneration);
  const { pin } = target;
  const { signal } = binding;
  const sameProject = input.sourceProjectId === pin.head.id;
  if (sameProject ? source !== undefined : source !== undefined && source.head.id !== input.sourceProjectId) {
    throw new TypeError("Invalid project asset source pin");
  }
  const sourcePin = sameProject ? pin : source;
  if (!sourcePin) throw new Error("无法找到要复制的素材版本。");
  const prior = await targetItems(pin, signal);
  const sourceItems = sameProject ? prior.items : (await targetItems(sourcePin, signal)).items;
  const refs = sourceItems.filter(row => row.lineage === input.sourceAssetId && row.version === input.version).map(row => row.ref);
  const row = await findSelectedRow(sourcePin, refs, input, signal);
  const selected = await assetVersion(row);
  const now = Date.now();
  const asset: Asset = { id: crypto.randomUUID(), title: row.title, projectId: pin.head.id, updated: now,
    versions: [{ ...selected, version: 1, created: now, source: { projectId: sourcePin.head.id, projectTitle: sourcePin.head.summary.title, assetId: input.sourceAssetId, version: selected.version } }] };
  return prepareAssetEdit(session, binding, { ...target, ...prior }, asset, row);
}

export async function readProjectInspection(pin: ProjectAssetReadPin, signal?: AbortSignal) {
  const ref = (await readPinnedAttachments(pin, signal))?.descriptor.roles.inspection;
  return ref && (await readPinnedAssetRoles(pin, "inspection", ref, signal)).inspection;
}

/** Compatible source DTO. The caller keeps the reader pinned until the original is materialized. */
export async function readProjectSource(pin: ProjectAssetReadPin, signal?: AbortSignal) {
  const { title, sourceFormat } = pin.head.summary;
  const ref = (await readPinnedAttachments(pin, signal))?.descriptor.roles.originals;
  if (!ref && sourceFormat !== undefined) throw new TypeError("Missing project original source role");
  const { originals } = ref ? await readPinnedAssetRoles(pin, "originals", ref, signal) : {};
  let source: Uint8Array | undefined;
  for await (const original of originals ?? []) {
    if (original.primary) source = await readSourceBytes(original.bytes, signal);
  }
  return { title, sourceFormat, source };
}

export type ProjectAttachmentStageScope = Readonly<{ signal: AbortSignal; context?: ProjectAttachmentContext }>;

export async function projectAttachmentStage(session: ProjectLivePreparationSession, { signal, context }: ProjectAttachmentStageScope) {
  const { head, prior, priorPinId } = session;
  signal.throwIfAborted();
  const fixed = context ?? (head && { mode: "full" as const, size: head.summary.size, sourceFormat: head.summary.sourceFormat });
  if (!fixed || fixed.mode !== "full") throw new TypeError("Local project attachment changes require full target context");
  if (head && (!prior || !priorPinId)) throw new Error("Project attachment change requires a live target pin");
  const lookup = prior?.lookupPriorWorkflow ?? (() => { throw new Error("Project has no prior workflow pin"); });
  const records = projectRecordEditRecords(session, lookup, signal);
  const pin = head && { head, readRecord: records.read };
  const previous = pin && await readPinnedAttachments(pin, signal);
  return { ...records, context: fixed, previous, pin };
}

/** Supply the resulting source format and size in context when the same edit changes them. */
export async function stageProjectAttachmentChanges(session: ProjectLivePreparationSession,
  changes: Pick<ProjectAttachmentChanges, "inspection" | "originals">, scope: ProjectAttachmentStageScope) {
  const { context, previous, intern, signal, pin } = await projectAttachmentStage(session, scope);
  await readReplacedProjectRoles(pin, previous?.descriptor.roles, changes, signal);
  const result = await stageProjectAttachments(context, changes, intern, { previous, signal });
  return result?.ref ?? null;
}

export async function readReplacedProjectRoles(pin: ProjectAssetReadPin | null, roles: ProjectAttachmentRoles | undefined,
  changes: Pick<ProjectAttachmentChanges, "inspection" | "originals" | "recipes">, signal?: AbortSignal) {
  if (!pin || !roles) return;
  // An equal role is already on the pin. Remember its verified closure so a no-op replacement cannot add orphan stage records.
  for (const role of ["inspection", "originals", "recipes"] as const) {
    const ref = roles[role];
    if (changes[role] != null && ref) await readPinnedAssetRoles(pin, role, ref, signal);
  }
}

const currentCategory = "studio-program-state@1";
const legacyCategory = "legacy-v2-program-state";
const sideItem = "project.sideRefs.item@1";

function programStateRecord(value: unknown): AgentProgramRecord {
  const record = value as AgentProgramRecord;
  if (!record || typeof record !== "object" || typeof record.marker !== "string" ||
      !record.recipe || typeof record.recipe !== "object" ||
      ("receipt" in record && (!record.receipt || typeof record.receipt.projectId !== "string"))) {
    throw new TypeError("Invalid stored project program state");
  }
  return record;
}

/** Preserve local program records and their order, using portable recipe links for file imports. */
export async function readProjectAssetProgramState(pin: ProjectAssetReadPin, signal?: AbortSignal): Promise<AgentProgramRecord[]> {
  const roles = (await readPinnedAttachments(pin, signal))?.descriptor.roles;
  const current: AgentProgramRecord[] = [];
  const legacy: AgentProgramRecord[] = [];
  let count: number | undefined;
  let baseId: string | undefined;
  for await (const { value } of readProjectSideItems(roles?.sideRefs, ref => pin.readRecord(ref, signal), signal)) {
    const data = value.data as { record?: unknown; count?: unknown; baseId?: unknown } | undefined;
    if (value.category === legacyCategory) {
      legacy.push(programStateRecord(data?.record));
    } else if (value.category === currentCategory) {
      if (value.kind !== "metadata") throw new TypeError("Invalid project program side item");
      if (value.id === currentCategory) {
        const length = data?.count;
        if (count !== undefined || typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 ||
            typeof data?.baseId !== "string" || !data.baseId) {
          throw new TypeError("Invalid project program state count");
        }
        count = length;
        baseId = data.baseId;
      } else {
        if (count === undefined || value.id !== `${currentCategory}:${current.length}`) {
          throw new TypeError("Invalid project program state order");
        }
        current.push(programStateRecord(data?.record));
      }
    }
  }
  if (count !== undefined && count !== current.length) throw new TypeError("Invalid project program state count");
  // Imported snapshots get an independent base. Their source's local claims remain archival side data.
  const local = baseId === pin.head.baseId ? current : count === undefined && pin.head.lineage === pin.head.baseId ? legacy : null;
  if (local && (count !== undefined || local.length)) {
    return local.map(record => "receipt" in record && record.receipt.projectId !== pin.head.id
      ? { marker: record.marker, recipe: record.recipe } : record);
  }
  const { recipes } = roles?.recipes ? await readPinnedAssetRoles(pin, "recipes", roles.recipes, signal) : {};
  const portable = [];
  for await (const recipe of recipes ?? []) portable.push(recipe);
  return portable;
}

function writeProgramItem(id: string, data: { count: number; baseId: string } | { record: unknown }, intern: InternSideRecord,
  signal: AbortSignal) {
  return writeV6SideJson({ kind: sideItem, value: { id, category: currentCategory, kind: "metadata", data } }, intern, { signal });
}

export type ProjectProgramStateStageScope = ProjectAttachmentStageScope & Readonly<{
  /** Target snapshot base ID on creation. Existing updates use the pinned base ID. */
  baseId?: string;
  /** Creation can stage its original and inspection with program state in one descriptor. */
  attachments?: Pick<ProjectAttachmentChanges, "inspection" | "originals">;
  /** Membership on the resulting retained path, including a newly appended marker and any verified imported base recipe. */
  hasRecipeMarker(marker: string): boolean | Promise<boolean>;
}>;

/** Replace local program state and its separate portable links in the same guarded edit. */
export async function stageProjectProgramState(session: ProjectLivePreparationSession, records: readonly AgentProgramRecord[],
  scope: ProjectProgramStateStageScope) {
  const { context, previous, intern, read, pin } = await projectAttachmentStage(session, scope);
  const { hasRecipeMarker, signal } = scope;
  const baseId = scope.baseId ?? session.head?.baseId;
  if (!baseId || session.head && baseId !== session.head.baseId) throw new TypeError("Invalid project program base binding");
  const fixed = records.map(record => programStateRecord(toProjectJson(record)));
  const markers = new Set<string>();
  const recipes: PortableRecipe[] = [];
  const linked = new Set<string>();
  for (const { marker, recipe } of fixed) {
    signal.throwIfAborted();
    if (markers.has(marker)) throw new TypeError("Duplicate project program state marker");
    markers.add(marker);
    if (await hasRecipeMarker(marker)) {
      recipes.push({ marker, recipe });
      linked.add(marker);
    }
  }
  const sideRefs = await writeV6SideRefs(sideRefsForState(baseId), intern, { signal, expectedType: 10 });
  if (sideRefs.type !== 9) throw new TypeError("Invalid project program side record type");
  const withState = encodeProjectAttachments({ ...previous?.descriptor.roles, sideRefs: { ...sideRefs, type: 9 } });
  const changes = { ...scope.attachments, recipes };
  await readReplacedProjectRoles(pin, previous?.descriptor.roles, changes, signal);
  const result = await stageProjectAttachments(context, changes, intern, {
    previous: withState, signal, assets: { hasRecipeMarker: marker => linked.has(marker) },
  });
  if (!result) throw new TypeError("Missing project program attachment descriptor");
  if (sameRecordRef(result.ref, withState.ref)) await intern(withState.ref.type, withState.raw);
  return result.ref;

  async function* sideRefsForState(baseId: string) {
    for await (const { ref, value } of readProjectSideItems(previous?.descriptor.roles.sideRefs, read, signal)) {
      if (value.category !== currentCategory) yield ref;
    }
    yield await writeProgramItem(currentCategory, { count: fixed.length, baseId }, intern, signal);
    for (const [index, record] of fixed.entries()) {
      yield await writeProgramItem(`${currentCategory}:${index}`, { record }, intern, signal);
    }
  }
}

export type ProjectAssetReadPin = Pick<ProjectRecordReader, "head" | "readRecord">;
const assetCollection = "project.assets@1";
const assetItem = "project.assets.item@1";

export async function* readProjectSideItems(root: RecordRef | undefined, read: RecordReader, signal?: AbortSignal) {
  if (!root) return;
  for await (const ref of readV6SideRefs(root, read, { signal, expectedType: 10 })) {
    const row = await readV6SideJson(ref, read, { signal }) as {
      kind?: string; value?: { id: string; category: string; kind: string; data?: unknown };
    };
    if (row?.kind !== "project.sideRefs.item@1" || typeof row.value?.category !== "string") {
      throw new TypeError("Invalid project side item");
    }
    yield { ref, value: row.value };
  }
}

function sideRef<T extends 9 | 10>(ref: RecordRef, type: T): ProjectRecordRef<T> {
  if (ref.type !== type) throw new TypeError("Invalid project asset side record type");
  return { ...ref, type };
}

export function readPinnedAttachments(pin: ProjectAssetReadPin, signal?: AbortSignal) {
  return readProjectAttachmentDescriptor(pin.head.refs.attachments, ref => pin.readRecord(ref, signal), signal);
}

export function readPinnedAssetRoles<K extends keyof V6ProjectAssetRefs>(pin: ProjectAssetReadPin,
  role: K, ref: NonNullable<ProjectAttachmentRoles[K]>, signal?: AbortSignal) {
  const { size, sourceFormat } = pin.head.summary;
  // The head already admitted its complete retained recipe bindings. This is a role-only DTO read.
  const manifest = { mode: "current", size, [role]: ref, ...(role === "originals" && { sourceFormat }) } as V6ProjectManifest;
  return readV6ProjectAssets(manifest, address => pin.readRecord(address, signal), { signal });
}

async function readItems(root: RecordRef, read: RecordReader, signal?: AbortSignal) {
  const row = await readV6SideJson(root, read, { signal }) as { kind?: string; value?: { items?: RecordRef } };
  if (row?.kind !== assetCollection || !row.value?.items) throw new TypeError("Invalid project asset collection");
  return readV6SideRefs(row.value.items, read, { signal, expectedType: 10 });
}

export async function* readAssetIndex(root: RecordRef | undefined, read: RecordReader, signal?: AbortSignal) {
  if (!root) return;
  for await (const ref of await readItems(root, read, signal)) {
    const row = await readV6SideJson(ref, read, { signal }) as {
      kind?: string; value?: { id?: string; lineageId?: string; version?: number };
    };
    const asset = row?.value;
    const version = asset?.version ?? 1;
    if (row?.kind !== assetItem || typeof asset?.id !== "string" || !asset.id || !Number.isSafeInteger(version) || version < 1 ||
        (asset.lineageId !== undefined && (typeof asset.lineageId !== "string" || !asset.lineageId))) {
      throw new TypeError("Invalid project asset item identity");
    }
    yield { ref, id: asset.id, lineage: asset.lineageId ?? asset.id, version };
  }
}

export async function writeAssetIndex(refs: Iterable<RecordRef> | AsyncIterable<RecordRef>, intern: InternSideRecord,
  signal?: AbortSignal) {
  const items = await writeV6SideRefs(refs, intern, { signal, expectedType: 10 });
  return sideRef(await writeV6SideJson({ kind: assetCollection, value: { items } }, intern, { signal }), 10);
}

/** Called after source collection validation. Keep the original page-directory addresses. */
export async function stageImportedAssetIndex(root: RecordRef, read: RecordReader, intern: InternSideRecord,
  source: { namespace: string; projectId: string; title: string; updated: number }, signal?: AbortSignal) {
  async function* normalizedItems() {
    for await (const ref of await readItems(root, read, signal)) {
      const { kind, value } = await readV6SideJson(ref, read, { signal }) as { kind: string; value: Omit<V6ProjectVoxelAsset, "pages"> };
      if (kind !== assetItem) throw new TypeError("Invalid imported project asset item");
      const lineage = value.lineageId ?? value.id;
      const version = value.version ?? 1;
      const lineageId = "import:" + recordRef(10, canonicalJsonBytes({
        kind: "project.import.asset@3", namespace: source.namespace, lineage,
      })).hash;
      const provenance = value.sourceId
        ? { sourceVersion: value.sourceVersion ?? 1 }
        : { sourceId: lineage, sourceProjectId: source.projectId, sourceProjectTitle: source.title, sourceVersion: version };
      yield await writeV6SideJson({ kind, value: { ...value, ...provenance, id: `${lineageId}@${version}`, lineageId, version, created: value.created ?? source.updated } }, intern, { signal });
    }
  }
  return writeAssetIndex(normalizedItems(), intern, signal);
}

/** Project only the selected item addresses into the canonical reader. The temporary list never reaches storage. */
export async function readSelectedAssetRows(pin: ProjectAssetReadPin, refs: readonly RecordRef[], signal?: AbortSignal) {
  const temporary = new Map<string, Uint8Array>();
  const root = await writeAssetIndex(refs, (type, raw) => {
    const ref = recordRef(type, raw);
    temporary.set(ref.hash, raw);
    return ref;
  }, signal);
  const assetPin = { head: pin.head, readRecord: (ref: RecordRef) => Promise.resolve(temporary.get(ref.hash) ?? pin.readRecord(ref, signal)) };
  return (await readPinnedAssetRoles(assetPin, "assets", root, signal)).assets;
}

/** Let the 2A writer validate and encode one version. Only its item closure and geometry enter the stage. */
export async function stageAssetItem(asset: V6ProjectVoxelAsset, size: ProjectRecordReader["head"]["summary"]["size"], intern: InternSideRecord,
  signal?: AbortSignal): Promise<RecordRef> {
  const temporary = new Map<string, Uint8Array>();
  const { assets } = await writeV6ProjectAssets({ mode: "full", size, assets: [asset] }, (type, raw) => {
    if (type < 8) return intern(type, raw);
    const ref = recordRef(type, raw);
    temporary.set(ref.hash, raw);
    return ref;
  }, { signal });
  const read = async (ref: RecordRef) => {
    const raw = temporary.get(ref.hash);
    if (!raw) throw new TypeError("Missing staged project asset metadata");
    return raw;
  };
  if (!assets) throw new TypeError("Missing staged project asset collection");
  for await (const item of await readItems(assets, read, signal)) {
    await readV6SideJson(item, async ref => {
      const raw = await read(ref);
      await intern(ref.type, raw);
      return raw;
    }, { signal });
    return item;
  }
  throw new TypeError("Missing staged project asset item");
}

export async function stagePinnedAssetRoles(previous: ProjectAttachmentsRecord | null, roles: ProjectAttachmentRoles,
  intern: InternSideRecord) {
  const { ref, raw } = encodeProjectAttachments({ ...previous?.descriptor.roles, ...roles });
  if (!sameRecordRef(await intern(ref.type, raw), ref)) throw new TypeError("Invalid staged project attachment address");
  return ref;
}

/** Recover the original attachment byte-for-byte without decoding or repackaging it. */
export async function saveProjectDocumentOriginal(title: string, format: StoredSourceFormat, source: ByteSource, scope: ProjectLiveScope) {
  scope.signal.throwIfAborted();
  if (getNativeBridge() && source.length <= BigInt(MAX_SCHEMATIC_FILE_BYTES)) {
    const bytes = await readSourceBytes(source, scope.signal);
    await withFileSaveBoundary(bytes, {
      prepare: async () => checkProjectLiveScope(scope), begin: () => checkProjectLiveScope(scope),
    }, () => saveStudioFile(format, title, bytes));
    scope.signal.throwIfAborted();
    return;
  }
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let offset = 0n; offset < source.length; offset += BigInt(PROJECT_STREAM_PART_BYTES)) {
    const length = Math.min(PROJECT_STREAM_PART_BYTES, Number(source.length - offset));
    const bytes = await source.read(offset, length);
    scope.signal.throwIfAborted();
    if (bytes.length !== length) throw new Error("原件读取未完成。");
    parts.push(new Uint8Array(bytes));
  }
  downloadBrowserBlob(studioFileName(format, title), new Blob(parts, { type: "application/octet-stream" }));
}

export function readProjectOriginalBytes(source: ByteSource, scope: ProjectLiveScope) {
  return readSourceBytes(source, scope.signal);
}

/** Decode only the primary original. Every other verified original is preserved as bytes. */
export async function validateImportedProjectOriginal(project: OpenedV6Project, scope: ProjectLiveScope) {
  const { size, sourceFormat } = project.manifest;
  for await (const original of project.assets.originals ?? []) {
    if (!original.primary) continue;
    const document = await readBlueprint(sourceFormat ?? "schem", original.bytes, scope.signal);
    scope.signal.throwIfAborted();
    if (document.size.width > size.width || document.size.height > size.height || document.size.length > size.length) {
      throw new Error("工程尺寸无法容纳包中的原始蓝图。");
    }
    return documentMetadataOnly(document);
  }
  scope.signal.throwIfAborted();
}

export const referenceProjectChanged = "The project or active workflow changed. Read the current project and workflow before retrying.";

export async function readReferenceRole(pin: ProjectAssetReadPin, ref: ProjectAttachmentRoles["referenceAssets"], signal: AbortSignal) {
  if (!ref) return [];
  const readRecord = cacheReferenceRecords(ref => pin.readRecord(ref, signal), signal);
  return (await readPinnedAssetRoles({ head: pin.head, readRecord }, "referenceAssets", ref, signal)).referenceAssets!;
}

async function withReferenceRole<T>(head: ProjectHead, scope: ProjectLiveScope,
  read: (role: Awaited<ReturnType<typeof readReferenceRole>>, ref: ProjectAttachmentRoles["referenceAssets"],
    readRecord: RecordReader) => Promise<T>): Promise<T> {
  const ops = await getProjectStorageOperations();
  const reader = await ops.openReader(head, scope);
  let result: T;
  try {
    if (!matchesSavedHead(reader.head, head)) throw projectConflict(reader.head, referenceProjectChanged);
    const ref = (await readPinnedAttachments(reader, scope.signal))?.descriptor.roles.referenceAssets;
    result = await read(await readReferenceRole(reader, ref, scope.signal), ref, address => reader.readRecord(address, scope.signal));
  } finally { await reader.release(); }
  scope.signal.throwIfAborted();
  return result;
}

export function readReferencePayload(head: ProjectHead, scope: ProjectLiveScope): Promise<ReferenceAsset[]> {
  return withReferenceRole(head, scope, async role => {
    const assets: ReferenceAsset[] = [];
    for await (const reference of role) assets.push(await portableReferenceAsset(reference, scope.signal));
    return assets;
  });
}

export function readLastReferenceMetadata(head: ProjectHead, scope: ProjectLiveScope): Promise<ReferenceAssetMetadata | undefined> {
  return withReferenceRole(head, scope, async (_verified, ref, read) => {
    if (!ref) return;
    // The eager pass authenticated all items. Reopen only the tail's metadata.
    let last: RecordRef | undefined;
    for await (const item of readProjectReferenceItems(ref, read, scope.signal)) last = item;
    if (!last) return;
    const { value } = await readV6SideJson(last, read, { signal: scope.signal }) as { value: ReferenceAssetMetadata & { bytes: RecordRef } };
    const { bytes: _bytes, ...metadata } = value;
    return metadata;
  });
}
