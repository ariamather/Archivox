import { freezeHistoryValue, historyToken, type HistoryMetadata } from "../../core/src/historySteps.ts";
import type { ScenePageRoot } from "../../core/src/scenePageRoot.ts";
import { V6_PAGE_MAGIC, V6_PAGE_KEEP_OPTIONAL_FLAG, writeV6RecordStream, type ByteSink, type ByteSource, type InternV6Record } from "../../project-file/src/v6Container.ts";
import { decodeProjectManifest, encodeProjectManifest, type V6ProjectManifest } from "../../project-file/src/v6Manifest.ts";
import { readPageBundle, verifyPageRoot } from "../../project-file/src/v6PageBundle.ts";
import { writeProject, type PinnedProject, type ProjectWriteMode } from "../../project-file/src/v6Project.ts";
import { readV6ProjectRoot, verifyV6ProjectHistory } from "../../project-file/src/v6ProjectHistory.ts";
import { canonicalJsonBytes, recordRef, sameRecordRef, type RecordRef } from "@voxel/project-file/v6Records";
import type { Hash, XYZ } from "./manifest.ts";

// Neither marker is exported as a physical block. Zero remains the placement default.
export const KEEP = "minecraft:structure_void";
export const CARVE = "voxelstudio:carve";
export const UNIT_AXIS_LIMIT = 768;
export const solid = (state: string) => state !== KEEP && state !== CARVE && state !== "minecraft:air";

export interface UnitHead {
  readonly project: PinnedProject;
  readonly revision: number;
  readonly root: ScenePageRoot;
  readonly metadata: HistoryMetadata;
}
export interface FrozenContent {
  readonly root: ScenePageRoot;
  readonly size: XYZ;
  readonly snapshot: Hash;
  readonly pageRoot: RecordRef;
  readonly readRecord: PinnedProject["readRecord"];
}
export function sizeOf({size}: V6ProjectManifest): XYZ { return [size.width, size.height, size.length]; }
export function checkUnitSize({width,height,length}: V6ProjectManifest["size"]) {
  if (![width,height,length].every(n=>Number.isSafeInteger(n) && n>0 && n<=UNIT_AXIS_LIMIT)) {
    throw new RangeError("Unit axes must be 1.." + UNIT_AXIS_LIMIT + " cells");
  }
}
export function contentOf({project,root}: UnitHead): FrozenContent {
  const {currentRoot: pageRoot} = project.manifest;
  const size = sizeOf(project.manifest);
  const snapshot = recordRef(1, pageManifest(size, pageRoot)).hash;
  return Object.freeze({root, size: Object.freeze(size) as XYZ, pageRoot, snapshot, readRecord: project.readRecord});
}
function pageManifest([x,y,z]: XYZ, pageRoot: RecordRef) {
  return canonicalJsonBytes({version: 1, origin: [0,0,0], bounds: {min:[0,0,0], max:[x-1,y-1,z-1]}, pageRoot});
}
export async function stageContent(asset: FrozenContent, intern: InternV6Record) {
  await verifyPageRoot(asset.pageRoot, async ref => {
    const raw = await asset.readRecord(ref);
    if (!sameRecordRef(ref, await intern(ref.type, raw))) throw new Error("Invalid snapshot record");
    return raw;
  });
  const ref = await intern(1, pageManifest(asset.size, asset.pageRoot));
  if (ref.hash !== asset.snapshot) throw new Error("Invalid content snapshot");
  return ref.hash;
}
export function writeSitePage(asset: FrozenContent, sink: ByteSink) {
  return writeV6RecordStream({magic: V6_PAGE_MAGIC, pageKeep: true, produce: intern => stageContent(asset, intern)}, sink);
}

/** Reuse the v6 writer's exact history/recipe projection, including its closure checks. */
export async function stageProject(project: PinnedProject, mode: ProjectWriteMode, intern: InternV6Record, signal?: AbortSignal) {
  let manifest!: RecordRef;
  await writeProject(project, mode, {
    async record(ref, raw) {
      const staged = await intern(ref.type,raw);
      if (ref.type === 1) manifest = staged;
    },
    async write() {}, async finish() {}, async abort() {},
  }, signal);
  return manifest;
}

type Readers = Pick<PinnedProject, "readRecord" | "readRecordByHash">;
export async function pinned(readers: Readers, manifestRef: RecordRef): Promise<PinnedProject> {
  if (manifestRef.type !== 1) throw new Error("Invalid Unit manifest");
  const manifest = freezeHistoryValue(decodeProjectManifest(await readers.readRecord(manifestRef)));
  return Object.freeze({manifest, manifestRef, readRecord: readers.readRecord, readRecordByHash: readers.readRecordByHash, release() {}});
}

/** Stable records survive the originating project lease. Heads share the same hash namespace. */
export class RecordPool {
  readonly #records = new Map<Hash, { header: RecordRef; raw: Uint8Array }>();
  get count() { return this.#records.size; }
  intern: InternV6Record = async (type, raw) => {
    const header = Object.freeze(recordRef(type,raw));
    if (!this.#records.has(header.hash)) this.#records.set(header.hash,{header,raw:new Uint8Array(raw)});
    return header;
  };
  readRecordByHash = async (hash: Hash) => {
    const entry = this.#records.get(hash);
    if (!entry) throw new Error("Missing record " + hash);
    return {header:entry.header, raw:entry.raw.slice()};
  };
  readRecord = async (ref: RecordRef) => {
    const {header,raw} = await this.readRecordByHash(ref.hash);
    if (!sameRecordRef(header,ref)) throw new Error("Record mismatch " + ref.hash);
    return raw;
  };
  async head(input: PinnedProject, revision = input.manifest.sourceRevision): Promise<UnitHead> {
    checkUnitSize(input.manifest.size);
    const ref = await stageProject(input,input.manifest.mode,this.intern);
    const project = await pinned(this,ref);
    const {manifest} = project;
    const history = await verifyV6ProjectHistory(manifest,this.readRecord,this.readRecordByHash);
    const root = await readV6ProjectRoot(manifest.currentRoot,manifest.size,this.readRecord,historyToken(manifest.sourceProjectId,manifest));
    return Object.freeze({revision, root, metadata:history.current,
      project:Object.freeze({...project,cursorRecipeMarker:history.cursorRecipeMarker ?? null})});
  }
  async withManifest(manifest: V6ProjectManifest) {
    return pinned(this,await this.intern(1,encodeProjectManifest(manifest)));
  }
  async readSitePage(source: ByteSource, signal?: AbortSignal) {
    const bundle = await readPageBundle(source,signal);
    const {optionalFlags,origin,bounds,pageRoot,contentId,readRecord} = bundle;
    if (optionalFlags !== V6_PAGE_KEEP_OPTIONAL_FLAG || origin.some(Boolean) || bounds.min.some(Boolean)) {
      throw new Error("Expected a local three-state page bundle");
    }
    return this.content(contentId,bounds.max.map(n => n+1) as XYZ,pageRoot,readRecord);
  }
  async content(snapshot: Hash, size: XYZ, pageRoot: RecordRef, readRecord: Readers["readRecord"]) {
    const [width,height,length] = size;
    const root = await readV6ProjectRoot(pageRoot,{width,height,length},readRecord,
      historyToken(snapshot,{cursor:0,revision:0,blockRevision:0,latestVersion:0}));
    await stageContent({snapshot,size,pageRoot,readRecord,root},this.intern);
    return freezeHistoryValue({snapshot,size:[...size] as XYZ,pageRoot,readRecord:this.readRecord,root});
  }
}
