import { compoundList, exportBlockEntity } from "@voxel-studio/schematic/nbt";
import { regionKey, type ChunkEdit, type CompileInfo, type CompileReport, type OutputSink } from "@voxel/masterplan/compile";
import type { NewWorld } from "../../masterplan/src/manifest.ts";
import { blockEntityBytes, encodeChunk } from "./chunk.ts";
import { worldEntity } from "./entities.ts";
import { States, type WorldIndex } from "./layout.ts";
import { levelDat } from "./levelDat.ts";
import { Region } from "./region.ts";
import { baseSections, terrainCells, type HeightmapPredicate } from "./section.ts";
import type { RegionFile, WorldSink } from "./sink.ts";
import { flatTerrain, MAX_Y, MIN_Y } from "./terrain.ts";

// Non-seekable ZIP/Web fallback. Directory writers append directly to disk.
function bufferedRegion(out: WorldSink, path: string): RegionFile {
  const parts = new Map<number,Uint8Array>();
  let size = 0;
  return {
    async write(offset,bytes) {
      size = Math.max(size,offset+bytes.length);
      if (size > 64*1024**2) throw new Error("Region exceeds Web budget, use a streaming directory");
      parts.set(offset,bytes);
    },
    async close() {
      const file = new Uint8Array(size);
      for (const [offset,bytes] of parts) file.set(bytes,offset);
      await out.file(path,file);
    },
  };
}

export interface McaWorldOptions {
  now?: number;
  heightmapPredicate?: HeightmapPredicate;
  signal?: AbortSignal;
  gallery?: WorldIndex;
  states?: States;
}
const json = (data: unknown) => new TextEncoder().encode(JSON.stringify(data,null,2)+"\n");

export function validateNewWorld({ kind, levelName, seed, biome = "minecraft:plains", gameRules }: NewWorld) {
  let nameBytes = 0;
  for (let i = 0; i < levelName.length; i++) {
    const c = levelName.charCodeAt(i);
    nameBytes += c > 0 && c < 128 ? 1 : c < 2048 ? 2 : 3;
  }
  if (kind !== "new-world" || !levelName.trim() || nameBytes > 65535) throw new Error("Invalid world levelName");
  if (!/^-?\d{1,19}$/.test(seed) || BigInt.asIntN(64, BigInt(seed)) !== BigInt(seed)) throw new Error("Invalid world seed");
  if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(biome)) throw new Error("Invalid world biome");
  for (const [key, value] of Object.entries(gameRules ?? {})) {
    if (!/^[A-Za-z]\w*$/.test(key) || !(typeof value === "boolean" ||
        Number.isInteger(value) && value >= -2147483648 && value <= 2147483647)) throw new Error("Invalid game rule " + key);
  }
}

interface PublicationSink extends WorldSink {
  close(signal?: AbortSignal): void | Promise<void>;
}
function chunkFailure({cx,cz,owners}: ChunkEdit, cause: unknown) {
  return new Error(`Chunk ${cx},${cz} [${owners.map(o=>o.ownerId)}] ${cause}`,{cause});
}
export class McaWorldSink implements OutputSink {
  readonly #out: PublicationSink;
  readonly #target: NewWorld;
  readonly #options: McaWorldOptions & { now: number };
  readonly #states: States;
  readonly #pending: ChunkEdit[] = [];
  #terrain!: ReturnType<typeof flatTerrain>;
  #base!: ReturnType<typeof baseSections>;
  #info!: CompileInfo;
  #region?: Region;
  #last?: ReturnType<typeof regionKey>;

  constructor(out: PublicationSink, target: NewWorld, options: McaWorldOptions = {}) {
    this.#out = out;
    this.#target = structuredClone(target);
    this.#options = {...options,now:options.now ?? Date.now()};
    this.#states = options.states ?? new States();
  }
  async begin(info: CompileInfo) {
    this.#options.signal?.throwIfAborted();
    if (info.terrain.kind === "measured") throw new Error("Expected new world terrain");
    validateNewWorld(this.#target);
    const {levelName,seed,spawn,biome="minecraft:plains",gameRules} = this.#target;
    this.#info = info;
    this.#terrain = flatTerrain(info.terrain.preset);
    this.#base = baseSections(this.#terrain,biome);
    this.#states.requireResource(biome);
    const [x,y,z] = spawn ?? info.entrance ?? [0,this.#terrain.baseY,0];
    if (![x,y,z].every(Number.isSafeInteger) || y<MIN_Y || y>MAX_Y || Math.max(Math.abs(x),Math.abs(z))>=29_999_984) {
      throw new Error("Invalid world spawn");
    }
    const yaw = this.#options.gallery?.spawn.yaw ?? 0;
    await this.#out.file("level.dat",await levelDat(levelName,BigInt(seed),this.#terrain,{x,y,z,yaw},this.#options.now,biome,gameRules));
  }

  async #encode({cx,cz,sections,blockEntities}: ChunkEdit) {
    const edits = new Map<number,string[]>();
    for (const {sy,palette,cells} of sections) {
      const section = sy-MIN_Y/16;
      if (!this.#base[section] || edits.has(section) || cells.length!==4096) throw new Error("Invalid section " + sy);
      const states = palette.map(state => this.#states.get(state));
      const merged = terrainCells(this.#terrain,section);
      for (let i=0;i<4096;i++) if (cells[i]) {
        if (cells[i]>states.length) throw new Error("Invalid palette index " + i);
        merged[i] = states[cells[i]-1];
      }
      edits.set(section,merged);
    }
    const entities = compoundList();
    let total = 0;
    for (const {x,y,z,nbt} of blockEntities) {
      const at = [x,y,z].join(",");
      if (nbt.length>blockEntityBytes.entity) throw new Error("BE exceeds 8 MiB at " + at);
      total += nbt.length;
      if (total>blockEntityBytes.chunk) throw new Error("Chunk exceeds 16 MiB at " + at);
    }
    for (const {x,y,z,nbt} of blockEntities) {
      const at = [x,y,z].join(",");
      const state = edits.get(Math.floor((y-MIN_Y)/16))?.[(y&15)*256+(z&15)*16+(x&15)];
      if (!state || Math.floor(x/16)!==cx || Math.floor(z/16)!==cz) throw new Error("BE outside edit at " + at);
      entities.push(worldEntity(state.split("[",1)[0],await exportBlockEntity(nbt,[x,y,z]),this.#states));
    }
    return encodeChunk(cx,cz,this.#terrain,this.#base.slice(),edits,entities,this.#options.heightmapPredicate,this.#target.biome);
  }

  async chunk(edit: ChunkEdit) {
    this.#options.signal?.throwIfAborted();
    const {cx,cz} = edit;
    if (![cx,cz].every(Number.isSafeInteger) || Math.max(Math.abs(cx),Math.abs(cz))>=1875000) throw new Error("Invalid world chunk");
    const key = regionKey(cx,cz), last = this.#last;
    if (last && (last.rx-key.rx || last.rz-key.rz || last.slot-key.slot)>=0) throw new Error("Unordered or duplicate chunk");
    if (key.rx!==last?.rx || key.rz!==last.rz) {
      await this.#finishRegion();
      const path = `region/r.${key.rx}.${key.rz}.mca`;
      const file = await this.#out.openRegion?.(path) ?? bufferedRegion(this.#out,path);
      this.#region = new Region(file);
      await this.#region.reserve();
    }
    this.#last = key;
    this.#pending.push(edit);
    if (this.#pending.length===2) await this.#flush();
  }
  async #flush(signal = this.#options.signal) {
    const batch = this.#pending.splice(0);
    const encoded = await Promise.all(batch.map(async edit => {
      try { return await this.#encode(edit); }
      catch (cause) { throw chunkFailure(edit,cause); }
    }));
    for (const [i,{cx,cz}] of batch.entries()) {
      signal?.throwIfAborted();
      try { await this.#region!.append(regionKey(cx,cz).slot,encoded[i]); }
      catch (cause) { throw chunkFailure(batch[i],cause); }
      signal?.throwIfAborted();
    }
  }
  async #finishRegion(signal?: AbortSignal) {
    await this.#flush(signal);
    const region = this.#region;
    this.#region = undefined;
    await region?.finish();
  }
  async end(report: CompileReport, signal = this.#options.signal) {
    const local = this.#options.signal;
    if (signal && local && signal!==local) signal = AbortSignal.any([signal,local]);
    signal?.throwIfAborted();
    await this.#finishRegion(signal);
    signal?.throwIfAborted();
    const {siteId,planHash,terrain} = this.#info;
    const exportedAt = new Date(this.#options.now).toISOString();
    if (this.#options.gallery) await this.#out.file("index.json",json(this.#options.gallery));
    await this.#out.file("requiredMods.json",json({namespaces:[...this.#states.namespaces].sort()}));
    await this.#out.file("voxelstudio/origin.json",json({siteId,planHash,terrain,exportedAt}));
    await this.#out.file("voxelstudio/receipt.json",json({...this.#info,exportedAt,report,target:this.#target}));
    signal?.throwIfAborted();
    await this.#out.close(signal);
  }
  async abort() {
    this.#pending.length = 0;
    try { await this.#region?.file.close(); }
    finally { this.#region = undefined; await this.#out.abort?.(); }
  }
}
