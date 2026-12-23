import { DEFAULT_V6_FILE_LIMITS, openV6Container, SeenRecords, V6_SITE_MAGIC, writeV6RecordStream,
  type ByteSink, type ByteSource, type InternV6Record, type RecordRef } from "../../project-file/src/v6Container.ts";
import { Heightfield, type DesignAssets } from "./designAssets.ts";
import type { RolePaletteBinding } from "../../core/src/workflow.ts";
import { MAX_V6_RECORD_BYTES, canonicalJsonBytes, parseCanonicalJson, sameRecordRef, type Hash } from "@voxel/project-file/v6Records";
import { pinned, RecordPool, stageContent, stageProject, type FrozenContent, type UnitHead } from "./heads.ts";
import { checkSiteFields, normalizeManifest, type SiteManifest } from "./manifest.ts";
import { checkedFrame, SiteStore } from "./siteStore.ts";
import type { SiteFrame } from "./siteView.ts";

const SITE = 64, PLAN = 65, FRAME = 66, FIELD = 67, PALETTE = 68;
interface SiteIndex {
  version: 1; current: Hash; snapshots: {name: string; frame: Hash}[];
  history?: { layouts: LayoutRecord[]; cursor: number; retired: FrameRecord["units"] };
}
type LayoutRecord = Pick<FrameRecord, 'field' | 'palette' | 'plan'>;
interface FrameRecord {
  name?: string;
  siteRev: number;
  plan: Hash;
  field?: RecordRef[];
  palette?: Hash;
  units: {id: string; revision: number; project: RecordRef}[];
}

export function writeSiteArchive(store: SiteStore, sink: ByteSink, options: {full?: readonly string[]; signal?: AbortSignal} = {}) {
  const produce = captureSiteRecords(store, {...options, full: options.full ?? []});
  return writeV6RecordStream({magic:V6_SITE_MAGIC,signal:options.signal,produce},sink);
}

/** Omitting the projection preserves each stored Unit's existing mode. */
export function captureSiteRecords(store: SiteStore, options: {full?: readonly string[]; signal?: AbortSignal} = {}) {
  const current = store.frame;
  const named = store.snapshots(), full = options.full && new Set(options.full);
  const history = full ? undefined : store.layoutHistory();
  return async (intern: InternV6Record) => {
    const projects = new Map<string,RecordRef>(), assets = new Set<Hash>();
    const fields = new Map<Hash,RecordRef[]>();
    async function saveHead(id: string, {project,revision}: UnitHead) {
      const mode = full ? full.has(id) ? "full" : "current" : project.manifest.mode;
      const key = mode + project.manifestRef.hash;
      let ref = projects.get(key);
      if (!ref) {
        ref = await stageProject(project,mode,intern,options.signal);
        projects.set(key,ref);
      }
      return {id,revision,project:ref};
    }
    async function save({name,plan,siteRev,heads,content,heightfields,palettes}: SiteFrame) {
      const units: FrameRecord["units"] = [];
      for (const {id} of plan.units) units.push(await saveHead(id,heads[id]));
      for (const asset of Object.values(content)) {
        if (!assets.has(asset.snapshot)) assets.add(await stageContent(asset,intern));
      }
      const layout = await saveLayout(plan,{heightfields,palettes});
      return (await intern(FRAME,canonicalJsonBytes({...(name !== undefined && {name}),siteRev,...layout,units}))).hash;
    }
    async function saveLayout(plan: SiteManifest, {heightfields,palettes}: DesignAssets) {
      const frame: LayoutRecord = {plan:(await intern(PLAN,canonicalJsonBytes(plan))).hash};
      const {base} = plan.terrain;
      if (base.kind==="heightfield") {
        let refs = fields.get(base.asset);
        if (!refs) {
          refs = [];
          const bytes = heightfields![base.asset].bytes();
          const part = MAX_V6_RECORD_BYTES - 9; // Local pool wraps Site metadata with VOXSITE1 and its family.
          for (let i=0;i<bytes.length;i+=part) refs.push(await intern(FIELD,bytes.subarray(i,i+part)));
          fields.set(base.asset,refs);
        }
        frame.field = refs;
      }
      if (plan.style.palette) frame.palette = (await intern(PALETTE,canonicalJsonBytes(palettes![plan.style.palette]))).hash;
      return frame;
    }
    const index: SiteIndex = {version:1,current:await save(current),snapshots:[]};
    for (const [name,frame] of named) index.snapshots.push({name,frame:await save(frame)});
    if (history && history.layouts.length > 1) {
      const layouts: LayoutRecord[] = [], retired: FrameRecord["units"] = [];
      for (const plan of history.layouts) layouts.push(await saveLayout(plan,history));
      for (const [id,head] of history.projects) retired.push(await saveHead(id,head));
      for (const asset of history.content.values()) if (!assets.has(asset.snapshot)) await stageContent(asset,intern);
      index.history = { layouts, cursor:history.cursor, retired };
    }
    return (await intern(SITE,canonicalJsonBytes(index))).hash;
  };
}

export async function openSiteArchive(source: ByteSource, signal?: AbortSignal) {
  const file = await openV6Container(source,{magic:V6_SITE_MAGIC,signal});
  if (file.readonlyReason) throw new Error(file.readonlyReason);
  const seen = new SeenRecords();
  const readers = {
    async readRecordByHash(hash: Hash) { seen.add(hash); return file.readRecordByHash(hash); },
    async readRecord(ref: RecordRef) { seen.add(ref.hash); return file.readRecord(ref); },
  };
  const store = await readSiteRecords(file.manifestHash,readers);
  if (seen.count !== file.recordCount) throw new Error("Unreferenced site records");
  return store;
}

type SiteRecordReaders = Parameters<typeof pinned>[0];
export async function readSiteRecords(root: Hash, readers: SiteRecordReaders,
  readMetadata?: SiteRecordReaders["readRecordByHash"]) {
  const pool = new RecordPool();
  async function json<T>(hash: Hash, type: number, read = readMetadata ?? readers.readRecordByHash): Promise<T> {
    const {header,raw} = await read(hash);
    if (header.type !== type) throw new Error("Wrong site record family");
    return parseCanonicalJson(raw) as T;
  }
  const index = await json<SiteIndex>(root,SITE);
  checkSiteFields(index, readMetadata ? "version current snapshots history" : "version current snapshots");
  if (index.version !== 1 || !Array.isArray(index.snapshots)) throw new Error("Unsupported site archive");
  const projects = new Map<Hash,UnitHead>(), assets = new Map<Hash,FrozenContent>();
  async function loadHeads(units: FrameRecord["units"]) {
    const heads: Record<string,UnitHead> = Object.create(null);
    for (const unit of units) {
      checkSiteFields(unit,"id revision project");
      const {id,revision,project} = unit;
      checkSiteFields(project,"type hash rawBytes");
      if (heads[id] || !Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid Unit head");
      let head = projects.get(project.hash);
      if (head) {
        if (!sameRecordRef(project,head.project.manifestRef)) throw new Error("Unit record mismatch " + id);
      } else {
        head = await pool.head(await pinned(readers,project),revision);
        projects.set(project.hash,head);
      }
      heads[id] = Object.freeze({...head,revision});
    }
    return heads;
  }
  const fields = new Map<string,Heightfield>();
  async function loadField(refs: RecordRef[]) {
    const key = JSON.stringify(refs);
    const previous = fields.get(key);
    if (previous) return previous;
    const length = refs.reduce((n,r)=>n+r.rawBytes,0);
    if (!Number.isSafeInteger(length) || length>Number(DEFAULT_V6_FILE_LIMITS.maxExpandedBytes)) throw new Error("Invalid heightfield length");
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const ref of refs) {
      checkSiteFields(ref,"type hash rawBytes");
      const {header,raw} = await (readMetadata ?? readers.readRecordByHash)(ref.hash);
      if (ref.type!==FIELD || header.type!==FIELD || ref.rawBytes!==raw.length) throw new Error("Invalid heightfield record");
      bytes.set(raw,offset);
      offset += ref.rawBytes;
    }
    const field = Heightfield.decode(bytes);
    fields.set(key,field);
    return field;
  }
  async function loadPlan(data: LayoutRecord) {
    const plan = normalizeManifest(await json<SiteManifest>(data.plan,PLAN));
    if ((data.field !== undefined) !== (plan.terrain.base.kind==="heightfield") ||
        (data.palette !== undefined) !== !!plan.style.palette) throw new Error("Invalid site frame");
    for (const {content:{snapshot,size}} of plan.instances) if (!assets.has(snapshot)) {
      const {pageRoot} = await json<{pageRoot: RecordRef}>(snapshot,1,readers.readRecordByHash);
      assets.set(snapshot,await pool.content(snapshot,size,pageRoot,readers.readRecord));
    }
    const design: DesignAssets = {}, {base} = plan.terrain;
    if (data.field && base.kind==="heightfield") {
      design.heightfields = {[base.asset]:await loadField(data.field)};
    }
    if (data.palette && plan.style.palette) design.palettes = {[plan.style.palette]:await json<RolePaletteBinding>(data.palette,PALETTE)};
    return {plan,...design};
  }
  async function load(hash: Hash) {
    const data = await json<FrameRecord>(hash,FRAME);
    checkSiteFields(data,"name siteRev plan field palette units");
    const layout = await loadPlan(data);
    if (!Number.isSafeInteger(data.siteRev) || data.siteRev < 0 || !Array.isArray(data.units) || data.units.length !== layout.plan.units.length) throw new Error("Invalid site frame");
    return {...(Object.hasOwn(data,"name") && {name:data.name}),siteRev:data.siteRev,...layout,
      heads:await loadHeads(data.units),content:Object.fromEntries(assets)};
  }
  const current = await load(index.current), snapshots = new Map<string,SiteFrame>();
  for (const snapshot of index.snapshots) {
    checkSiteFields(snapshot,"name frame");
    const {name,frame} = snapshot;
    const saved = await load(frame);
    if (!name.trim() || snapshots.has(name) || current.plan.id !== saved.plan.id) throw new Error("Invalid named snapshot");
    snapshots.set(name,checkedFrame(saved));
  }
  if (!index.history || !readMetadata) return new SiteStore(current,pool,snapshots);
  const {cursor,retired} = index.history;
  const layouts: SiteManifest[] = [];
  const heightfields = {}, palettes = {};
  for (const data of index.history.layouts) {
    const layout = await loadPlan(data);
    layouts.push(layout.plan);
    Object.assign(heightfields,layout.heightfields);
    Object.assign(palettes,layout.palettes);
  }
  return new SiteStore(current,pool,snapshots,{ layouts,cursor,heightfields,palettes,
    projects:new Map(Object.entries(await loadHeads(retired))),content:assets });
}
