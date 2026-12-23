import { RecordPool, SiteStore, add, envelope, sub, type SiteFrame, type UnitEntry, type XYZ } from "../../../../packages/masterplan/src/index.ts";
import { pinPortableProject } from "../../../../packages/project-file/src/v6Portable.ts";
import { writePageBundle } from "../../../../packages/project-file/src/v6PageBundle.ts";
import { writeV6ProjectNamedParts, writeV6ProjectRoot } from "../../../../packages/project-file/src/v6ProjectHistory.ts";
import type { ScenePageRoot } from "../../../../packages/core/src/scenePageRoot.ts";
import { regionGeometry, normalize } from "../../../../packages/schematic/src/litematica.ts";
import type { SchematicDocument } from "../../../../packages/schematic/src/index.ts";
import { type ByteSink, type ByteSource } from "../../../../packages/project-file/src/v6Container.ts";
import { nearScene } from "./nearScene.ts";

export async function asSource(write: (sink: ByteSink) => Promise<unknown>): Promise<ByteSource> {
  const chunks: BlobPart[] = [];
  await write({ async write(bytes) { chunks.push(Uint8Array.from(bytes)); }, async finish() {}, async abort() { chunks.length = 0; } });
  const file = new Blob(chunks);
  return { length: BigInt(file.size), async read(offset, length) {
    return new Uint8Array(await file.slice(Number(offset), Number(offset) + length).arrayBuffer());
  } };
}

export async function unitContext(frame: SiteFrame, unitId: string) {
  const { root, origin } = nearScene(frame, unitId, true);
  const pool = new RecordPool();
  const pageRoot = await writeV6ProjectRoot(root, pool.intern);
  const { min, max } = envelope(frame.plan.units.find(u => u.id === unitId)!.territory);
  const pad: XYZ = [16,16,16];
  const bounds = { min: sub(sub(min,origin),pad), max: add(sub(max,origin),pad) };
  let hash = "";
  const source = await asSource(async sink => {
    hash = await writePageBundle({ version: 1, origin, bounds, pageRoot, readRecord: pool.readRecord }, sink);
  });
  return { source, hash };
}

export function branchSite(store: SiteStore, id = crypto.randomUUID()) {
  const branch = (frame: SiteFrame) => ({ ...frame, plan: { ...frame.plan, id } });
  return new SiteStore(branch(store.frame), store.pool,
    new Map([...store.snapshots()].map(([name, frame]) => [name, branch(frame)])));
}

export async function blankUnit(unit: UnitEntry) {
  const { max } = envelope(unit.territory);
  const [width,height,length] = add(sub(max,unit.origin),[1,1,1]);
  if ([width,height,length].some(n => n < 1 || n > 768)) throw new Error("单元尺寸应为 1 至 768 格 · " + unit.name);
  return pinPortableProject({ sourceProjectId: unit.projectId, title: unit.name, sourceRevision: 0,
    size: { width, height, length }, assets: [], snapshot: { formatVersion: 1, cursor: 0, revision: 0, base: [], edits: [] } });
}

export async function blueprintUnit(pool: RecordPool, unit: UnitEntry, root: ScenePageRoot, document: SchematicDocument) {
  const { size, regions, offset } = document;
  const local = (p: readonly [number,number,number]) => {
    const [x,y,z] = normalize(p,offset);
    return { x,y,z };
  };
  const parts = document.parts ?? regions?.map((region,i) => {
    const { min,max } = regionGeometry(region);
    const box = { min:local(min), max:local(max) };
    return { id:"region-" + i, name:region.name, manual:true, ...box, boxes:[box] };
  });
  const currentRoot = await writeV6ProjectRoot(root,pool.intern);
  return pool.withManifest({ format: "VOXPROJ6", version: 6, mode: "current", sourceProjectId: unit.projectId,
    sourceRevision: 0, title: unit.name, size, origin: [0,0,0], expandable: false,
    currentRoot, baseRoot: currentRoot, baseId: "current:" + currentRoot.hash,
    revision: 0, blockRevision: 0, cursor: 0, latestVersion: 0, redo: 0, headEditId: null, latestEditId: null,
    ...(parts?.length && { parts: await writeV6ProjectNamedParts(parts,size,pool.intern) }) });
}

export function forkUnit(unit: UnitEntry, newOrigin: XYZ): UnitEntry {
  const offset = sub(newOrigin, unit.origin);
  return { ...unit, id: crypto.randomUUID(), projectId: crypto.randomUUID(), name: unit.name + " · 分支",
    origin: newOrigin, territory: unit.territory.map(({ min,max }) => ({ min: add(min,offset), max: add(max,offset) })) };
}
