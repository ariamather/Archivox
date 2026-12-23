import { getTagType, Int32, TAG, write, type CompoundTag, type Tag } from "nbtify";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { scenePageCoords, scenePageKey } from "../../core/src/renderProtocol.ts";
import { readBlockEntity, writeBlockEntity } from "./block-entity.ts";
import {
  AIR, blockIndex, blockPosition, checkSignedVector, customNamespaceWarning, exportBlockEntity,
  importBlockEntity, JAVA_1201_DATA_VERSION, JAVA_NBT, MAX_EXCHANGE_CELLS, nbtCompound, nbtInt, nbtList, nbtVector,
  paletteState, paletteTag, sceneBlock, sizeVector, stateParts, vectorTag, type Vector,
} from "./exchange-common.ts";
import {
  boundsOf, cellBits, contains, intersects, keepState, MAX_LITEMATICA_REGIONS, normalize, regionGeometry, STRUCTURE_VOID,
  translate, type Geometry, type LitematicaRegion, type RegionBox,
} from "./litematica.ts";
import { checkJavaCompound } from "./nbt-limits.ts";
import { gzipNbt, header, IO_CHUNK, limit, MiB, readNbtStream, type NbtPath } from "./nbtStream.ts";
import { isAir } from "./placement.ts";
import type { BlockPage, DecodeContext, DecodedStream, EncodingContext, Loss, PreparedEncoding } from "./preflight.ts";

const REGION_VOLUME = 16_000_000;
const TOTAL_VOLUME = 64_000_000;
const TOTAL_ENTITY_BYTES = 64 * MiB;
const END = Uint8Array.of(TAG.END);
const AUX_LISTS = ["Entities", "PendingBlockTicks", "PendingFluidTicks"] as const;

const point = ([x, y, z]: Vector): Position => ({ x, y, z });
const vector = ({ x, y, z }: Position): Vector => [x, y, z];
const extents = ({ min, max }: RegionBox) => translate(normalize(max, min), [1, 1, 1]);
const volumeOf = ([x, y, z]: Vector) => x * y * z;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const same = (a: Vector, b: Vector) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
const isVoid = (state: string) => state === STRUCTURE_VOID || state === "structure_void";

function located(error: unknown, at: Vector) {
  return Object.assign(error as Error, { at: point(at) });
}

function regionBudget<T extends Geometry>(regions: readonly T[]) {
  limit("regionCount", regions.length, MAX_LITEMATICA_REGIONS);
  let total = 0;
  for (const region of regions) {
    try {
      limit("regionVolume", region.volume, REGION_VOLUME);
      limit("totalVolume", total += region.volume, TOTAL_VOLUME);
    } catch (error) { throw located(error, region.min); }
  }
  return total;
}

function overlap<T extends RegionBox>(regions: readonly T[]) {
  for (let i = 1; i < regions.length; i++) {
    for (let j = 0; j < i; j++) if (intersects(regions[i], regions[j])) {
      return combineAxes(regions[i].min, regions[j].min, Math.max);
    }
  }
}

type MutableVector = [number, number, number];

function combineAxes(a: Vector, b: Vector, combine: (x: number, y: number) => number): MutableVector {
  return [combine(a[0], b[0]), combine(a[1], b[1]), combine(a[2], b[2])];
}

function enclose(a: RegionBox, b: RegionBox) {
  return { min: combineAxes(a.min, b.min, Math.min), max: combineAxes(a.max, b.max, Math.max) };
}

interface NamedGeometry extends Geometry { region: LitematicaRegion }

function named(region: LitematicaRegion): NamedGeometry {
  try { return { region, ...regionGeometry(region) }; }
  catch (error) { throw located(error, region.position); }
}

// A bounded spatial lookup for cells replayed in arbitrary page order.
function findRegion<T extends RegionBox>(regions: readonly T[]): (p: Vector) => T | undefined {
  if (regions.length <= 8) return p => regions.find(region => contains(region, p));
  const bounds = boundsOf(regions), size = sizeVector(bounds.size);
  const axis = size.indexOf(Math.max(...size));
  const ordered = [...regions].sort((a, b) => a.min[axis] + a.max[axis] - b.min[axis] - b.max[axis]);
  const middle = Math.floor(ordered.length / 2);
  const left = ordered.slice(0, middle), leftBounds = boundsOf(left), fromLeft = findRegion(left);
  const right = ordered.slice(middle), rightBounds = boundsOf(right), fromRight = findRegion(right);
  return p => (contains(leftBounds, p) ? fromLeft(p) : undefined) ??
    (contains(rightBounds, p) ? fromRight(p) : undefined);
}

interface PageCluster {
  pages: RegionBox;
  occupied: { min: MutableVector; max: MutableVector };
}

function mergePages(clusters: PageCluster[], axis: number) {
  const [u, v] = [0, 1, 2].filter(i => i !== axis);
  const order = (a: RegionBox, b: RegionBox) =>
    a.min[u] - b.min[u] || a.max[u] - b.max[u] || a.min[v] - b.min[v] || a.max[v] - b.max[v];
  clusters.sort((a, b) => order(a.pages, b.pages) || a.pages.min[axis] - b.pages.min[axis]);
  const merged: PageCluster[] = [];
  for (const cluster of clusters) {
    const previous = merged.at(-1);
    if (previous && previous.pages.max[axis] + 1 === cluster.pages.min[axis] && !order(previous.pages, cluster.pages)) {
      const joined = enclose(previous.occupied, cluster.occupied);
      if (volumeOf(extents(joined)) <= REGION_VOLUME) {
        merged[merged.length - 1] = { pages: enclose(previous.pages, cluster.pages), occupied: joined };
        continue;
      }
    }
    merged.push(cluster);
  }
  return merged;
}

function* splitBox(box: RegionBox): Generator<RegionBox> {
  const size = extents(box);
  if (volumeOf(size) <= REGION_VOLUME) { yield box; return; }
  const axis = size.indexOf(Math.max(...size));
  const stride = Math.floor(REGION_VOLUME / (size[(axis + 1) % 3] * size[(axis + 2) % 3]));
  const step = stride || Math.ceil(size[axis] / 2);
  for (let start = box.min[axis]; start <= box.max[axis]; start += step) {
    const min: [number, number, number] = [...box.min], max: [number, number, number] = [...box.max];
    min[axis] = start;
    max[axis] = Math.min(start + step - 1, max[axis]);
    yield* splitBox({ min, max });
  }
}

async function generatedRegions(ctx: EncodingContext, declared: RegionBox) {
  const { offset } = ctx.document;
  let boxes: RegionBox[];
  let scanBytes = 0;
  if (ctx.mode.air === "clear") {
    limit("totalVolume", volumeOf(extents(declared)), TOTAL_VOLUME);
    boxes = [...splitBox(declared)];
  } else {
    const occupied = new Map<string, PageCluster>();
    for await (const page of ctx.pages()) {
      for (const block of page.blocks) {
        const coords = scenePageCoords(block.x, block.y, block.z);
        const key = scenePageKey(coords);
        const previous = occupied.get(key);
        if (previous) {
          const { min, max } = previous.occupied;
          min[0] = Math.min(min[0], block.x);
          min[1] = Math.min(min[1], block.y);
          min[2] = Math.min(min[2], block.z);
          max[0] = Math.max(max[0], block.x);
          max[1] = Math.max(max[1], block.y);
          max[2] = Math.max(max[2], block.z);
        } else {
          limit("workingBytes", scanBytes = (occupied.size + 1) * 512, ctx.limits.resident, "WORKING_SET");
          const q: Vector = [coords.px, coords.py, coords.pz];
          const { x, y, z } = block;
          occupied.set(key, { pages: { min: q, max: q }, occupied: { min: [x, y, z], max: [x, y, z] } });
        }
      }
    }
    let clusters = [...occupied.values()];
    for (const axis of [0, 2, 1]) clusters = mergePages(clusters, axis);
    boxes = clusters.map(({ occupied: { min, max } }) => ({ min: translate(min, offset), max: translate(max, offset) }));
    // Keep a declared margin without encoding the empty space between occupied clusters.
    const occupiedBounds = boxes.length ? boundsOf(boxes) : undefined;
    if (!occupiedBounds || !same(occupiedBounds.min, declared.min)) boxes.push({ min: declared.min, max: declared.min });
    if ((!occupiedBounds || !same(occupiedBounds.max, declared.max)) && !same(declared.min, declared.max)) {
      boxes.push({ min: declared.max, max: declared.max });
    }
  }
  limit("regionCount", boxes.length, MAX_LITEMATICA_REGIONS);
  boxes.sort((a, b) => a.min[0] - b.min[0] || a.min[1] - b.min[1] || a.min[2] - b.min[2]);
  return { regions: boxes.map((box, i) => named({
    name: "Region " + String(i + 1).padStart(4, "0"), position: box.min, size: extents(box),
  })), scanBytes };
}

function sourceRegions(ctx: EncodingContext, declared: RegionBox): NamedGeometry[] {
  const source = ctx.document.regions;
  if (!source?.length) return [];
  limit("regionCount", source.length, MAX_LITEMATICA_REGIONS);
  const names = new Set<string>();
  const regions = source.map(region => {
    if (!region.name || region.name === "__proto__" || names.has(region.name)) {
      throw located(new Error("Invalid or duplicate Litematica region name"), region.position);
    }
    names.add(region.name);
    return named({ name: region.name, position: [...region.position], size: [...region.size] });
  });
  const bounds = boundsOf(regions);
  if (!same(bounds.min, declared.min) || !same(bounds.max, declared.max) || overlap(regions)) return [];
  const volume = regionBudget(regions);
  if (ctx.mode.air === "clear" && volume !== volumeOf(extents(declared))) return [];
  return regions.sort((a, b) => compare(a.region.name, b.region.name));
}

interface RegionPlan extends NamedGeometry {
  palette: Map<string, number>;
  blocks: number;
  entities: number;
  voids: number;
  firstVoid?: Position;
  keep: number;
  bits: number;
  bytes: number;
}

async function measureRegions(regions: readonly NamedGeometry[], ctx: EncodingContext) {
  const plans: RegionPlan[] = regions.map(region => ({ ...region,
    palette: new Map([[AIR, 0]]), blocks: 0, entities: 0, voids: 0, keep: 0, bits: 0, bytes: 0,
  }));
  let retained = plans.length * 768, pageBytes = 0, tileWorkingBytes = 0;
  const find = findRegion(plans);
  for await (const page of ctx.pages()) {
    let batch = page.blocks.length * 96;
    for (const block of page.blocks) {
      const p = translate(vector(block), ctx.document.offset);
      const plan = find(p);
      if (!plan) return undefined;
      const state = isVoid(block.state) ? STRUCTURE_VOID : block.state;
      if (!plan.palette.has(state)) {
        plan.palette.set(state, plan.palette.size);
        limit("workingBytes", retained += 96, ctx.limits.resident, "WORKING_SET");
      }
      plan.blocks++;
      if (state === STRUCTURE_VOID) {
        plan.voids++;
        plan.firstVoid ??= point(p);
      }
      if (block.entity) {
        if (state === STRUCTURE_VOID) throw located(new Error("Litematica 方块实体位于结构空位。"), p);
        plan.entities++;
        batch += block.entity.length;
        const nodes = checkJavaCompound(block.entity);
        tileWorkingBytes = Math.max(tileWorkingBytes, 3 * block.entity.length + 80 * nodes);
      }
    }
    pageBytes = Math.max(pageBytes, 2 * batch);
    limit("workingBytes", retained + pageBytes, ctx.limits.resident, "WORKING_SET");
  }
  for (const plan of plans) {
    if (ctx.mode.air === "skip" && plan.blocks < plan.volume) {
      plan.keep = plan.palette.get(STRUCTURE_VOID) ?? plan.palette.size;
      if (!plan.palette.has(STRUCTURE_VOID)) {
        plan.palette.set(STRUCTURE_VOID, plan.keep);
        retained += 96;
      }
    }
    plan.bits = cellBits(plan.palette.size);
    plan.bytes = Math.ceil(plan.bits * plan.volume / 64) * 8;
  }
  return { plans, retained, pageBytes, tileWorkingBytes };
}

function putState(words: Uint32Array, index: number, bits: number, id: number) {
  const bit = index * bits, word = bit >>> 5, offset = bit & 31;
  words[word] |= id << offset;
  if (offset + bits > 32) words[word + 1] |= id >>> (32 - offset);
}

function* packedSegments(words: Uint32Array, plan: RegionPlan) {
  // XOR the sparse differences against a repeated keep-state ID. Air is ID 0.
  const pattern = new Uint32Array(plan.bits);
  for (let i = 0; plan.keep && i < 32; i++) putState(pattern, i, plan.bits, plan.keep);
  for (let first = 0; first < words.length;) {
    const bytes = new Uint8Array(Math.min(words.length - first, IO_CHUNK / 4) * 4);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < bytes.length; i += 8, first += 2) {
      view.setUint32(i, words[first + 1] ^ pattern[(first + 1) % pattern.length]);
      view.setUint32(i + 4, words[first] ^ pattern[first % pattern.length]);
    }
    // Leave bits beyond the volume zero, as in Litematica's own container.
    const used = (plan.bits * plan.volume) % 64;
    if (first === words.length && used) {
      const end = bytes.length - 8;
      if (used <= 32) view.setUint32(end, 0);
      else view.setUint32(end, view.getUint32(end) & (0xffffffff >>> (64 - used)));
      if (used < 32) view.setUint32(end + 4, view.getUint32(end + 4) & (0xffffffff >>> (32 - used)));
    }
    yield bytes;
  }
}

function encodingLosses(ctx: EncodingContext, plans: readonly RegionPlan[], warnings: string[]) {
  const losses: Loss[] = [];
  const sponge = ctx.document.original?.Schematic;
  if (getTagType(sponge) === TAG.COMPOUND) {
    const { Entities, Biomes } = sponge as CompoundTag;
    if (Array.isArray(Entities) && Entities.length) {
      warnings.push(`未导出 ${Entities.length} 个普通实体。`);
      losses.push({ kind: "entities", count: Entities.length, samples: ["Schematic.Entities"] });
    }
    if (Biomes !== undefined) {
      warnings.push("未导出群系数据。");
      losses.push({ kind: "biomes", count: 1, samples: ["Schematic.Biomes"] });
    }
  }
  const { parts, entrance } = ctx.document;
  if (parts?.length) {
    warnings.push(`未导出 ${parts.length} 个部件。`);
    losses.push({ kind: "parts", count: parts.length, samples: parts.slice(0, 12).map(part => part.name) });
  }
  if (entrance) {
    warnings.push("未导出入口。");
    losses.push({ kind: "entrance", count: 1, samples: [entrance] });
  }
  const mixed = plans.filter(plan => plan.keep && plan.voids);
  if (mixed.length) {
    const count = mixed.reduce((sum, plan) => sum + plan.voids, 0);
    warnings.push(`未单独导出 ${count} 个位于跳空区域内的结构空位。`);
    losses.push({ kind: "structure_void", count, samples: mixed.slice(0, 12).map(plan => plan.firstVoid!) });
  }
  return losses;
}

interface LocalTile { position: Vector; bytes: Uint8Array }

export async function prepareLitematica(ctx: EncodingContext): Promise<PreparedEncoding> {
  const { document, limits } = ctx;
  const size = checkSignedVector(sizeVector(document.size));
  const declared = { min: checkSignedVector(document.offset), max: checkSignedVector(translate(document.offset, normalize(size, [1, 1, 1]))) };
  if (!ctx.profile.streaming) limit("volume", volumeOf(size), MAX_EXCHANGE_CELLS, "STREAMING_REQUIRED");
  if (document.dataVersion > JAVA_1201_DATA_VERSION) {
    throw Object.assign(new Error("Litematica 导出面向 Java 1.20.1。"), {
      code: "FORMAT", metric: "dataVersion", actual: document.dataVersion, limit: JAVA_1201_DATA_VERSION,
      suggestion: "导出 Sponge v3 以保留较新的方块状态。",
    });
  }
  if (document.dataVersion < 0) {
    const { javaBlockState } = await import("./java-catalog.ts");
    if (ctx.palette.some(state => {
      const parsed = stateParts(state);
      return parsed.name.startsWith("minecraft:") && !javaBlockState(parsed);
    })) throw new Error("建筑包含 Java 1.20.1 中无法验证的方块状态。请导出 Sponge v3。");
  }
  const warnings: string[] = [];
  const original = sourceRegions(ctx, declared);
  let measured = original.length ? await measureRegions(original, ctx) : undefined;
  let scanBytes = 0;
  if (!measured) {
    const generated = await generatedRegions(ctx, declared);
    scanBytes = generated.scanBytes;
    regionBudget(generated.regions);
    measured = await measureRegions(generated.regions, ctx);
    if (!measured) throw new Error("Source cells changed while planning Litematica regions");
    if (document.regions?.length) warnings.push("源区域与当前放置不匹配，已按当前范围重新规划区域。");
  }
  const { plans, retained, pageBytes, tileWorkingBytes } = measured;
  const volume = regionBudget(plans);
  const occupiedBytes = retained + pageBytes + 2 * IO_CHUNK + tileWorkingBytes;
  const largestRegion = Math.max(...plans.map(plan => plan.bytes));
  const tileCacheLimit = Math.max(0, Math.min(2 * MiB, ctx.entityBytes + 128 * ctx.entityCount,
    limits.resident - occupiedBytes - largestRegion));
  const fixedBytes = occupiedBytes + tileCacheLimit;
  const batchLimit = Math.min(limits.resident - fixedBytes, Math.max(16 * MiB, largestRegion));
  const batches: RegionPlan[][] = [];
  let batchBytes = 0, workingBytes = Math.max(scanBytes + pageBytes, fixedBytes);
  for (const plan of plans) {
    limit("workingBytes", fixedBytes + plan.bytes, limits.resident, "WORKING_SET");
    if (!batches.length || batchBytes + plan.bytes > batchLimit) {
      batches.push([]);
      batchBytes = 0;
    }
    batches.at(-1)!.push(plan);
    batchBytes += plan.bytes;
    workingBytes = Math.max(workingBytes, fixedBytes + batchBytes);
  }
  limit("workingBytes", workingBytes, limits.resident, "WORKING_SET");
  const losses = encodingLosses(ctx, plans, warnings);
  if (document.dataVersion > 0 && document.dataVersion < JAVA_1201_DATA_VERSION) {
    warnings.push("Litematica 保留源 Java 数据版本，目标游戏读取时会按该版本转换。");
  }
  customNamespaceWarning(ctx.palette.map(state => ({ state: stateParts(state).name })), warnings);
  const title = (document.title?.trim() || "Archivox").slice(0, 80);
  const sourceMetadata = document.original?.Metadata;
  const metadata = getTagType(sourceMetadata) === TAG.COMPOUND ? sourceMetadata as CompoundTag : {};
  const root = {
    Version: new Int32(6), SubVersion: new Int32(1),
    MinecraftDataVersion: new Int32(document.dataVersion > 0 ? document.dataVersion : JAVA_1201_DATA_VERSION),
    Metadata: { Name: title, Author: typeof metadata.Author === "string" ? metadata.Author : "Archivox",
      Description: typeof metadata.Description === "string" ? metadata.Description : "",
      EnclosingSize: vectorTag(size), RegionCount: new Int32(plans.length), TotalVolume: new Int32(volume),
      TotalBlocks: new Int32(ctx.solidBlocks), TimeCreated: typeof metadata.TimeCreated === "bigint" ? metadata.TimeCreated : 0n,
      TimeModified: BigInt(Date.now()),
    },
  };
  const pieces = plans.map(({ region }) => ({ name: region.name, origin: region.position, size: region.size }));

  return { volume, pieces, workingBytes, warnings, losses,
    async write(emit, signal) {
      const bytes = await gzipNbt(chunks(signal), emit, limits, signal);
      signal?.throwIfAborted();
      return bytes;
    },
  };

  async function* chunks(signal?: AbortSignal) {
    let nodes = 2, totalEntityBytes = 0;
    const count = (n: number) => limit("nodes", nodes += n, limits.nodes);
    async function compound(tag: CompoundTag, item = false) {
      const raw = await write(tag, { ...JAVA_NBT, rootName: "" });
      count(checkJavaCompound(raw, limits.nodes) - (item ? 0 : 1));
      return item ? raw.subarray(3) : raw.subarray(3, -1);
    }
    yield header(TAG.COMPOUND, "");
    yield await compound(root);
    yield header(TAG.COMPOUND, "Regions");
    for (const batch of batches) {
      signal?.throwIfAborted();
      const find = findRegion(batch);
      const buffers = new Map(batch.map(plan => [plan, new Uint32Array(plan.bytes / 4)]));
      const cache = new Map(batch.filter(plan => plan.entities).map(plan => [plan, { tiles: [] as LocalTile[], bytes: 0 }]));
      let cached = 0;
      if (batch.some(plan => plan.blocks)) for await (const page of ctx.pages(signal)) {
        for (const block of page.blocks) {
          const p = translate(vector(block), document.offset);
          const plan = find(p);
          if (!plan) continue;
          const id = plan.palette.get(isVoid(block.state) ? STRUCTURE_VOID : block.state);
          if (id === undefined) throw new Error("Source states changed after planning Litematica regions");
          const position = normalize(p, plan.min);
          putState(buffers.get(plan)!, blockIndex(position, plan.size), plan.bits, id ^ plan.keep);
          const entry = block.entity && cache.get(plan);
          if (block.entity && entry) {
            const bytes = block.entity.length + 128;
            if (cached + bytes > tileCacheLimit) {
              cached -= entry.bytes;
              cache.delete(plan);
            } else {
              entry.tiles.push({ position, bytes: block.entity });
              entry.bytes += bytes;
              cached += bytes;
            }
          }
        }
      }
      for (const plan of batch) {
        count(4 + AUX_LISTS.length);
        yield header(TAG.COMPOUND, plan.region.name);
        yield await compound({
          Position: vectorTag(plan.region.position), Size: vectorTag(plan.region.size),
          ...(plan.keep ? { ArchivoxKeep: new Int32(plan.keep) } : {}),
        });
        yield header(TAG.LIST, "BlockStatePalette", plan.palette.size, TAG.COMPOUND);
        for (const state of plan.palette.keys()) yield await compound(paletteTag(state), true);
        yield header(TAG.LONG_ARRAY, "BlockStates", plan.bytes / 8);
        yield* packedSegments(buffers.get(plan)!, plan);
        buffers.delete(plan);
        yield header(TAG.LIST, "TileEntities", plan.entities, TAG.COMPOUND);
        if (plan.entities) {
          let entities = 0;
          // A region with large tile data can replay its tiles one by one.
          const tiles = cache.get(plan)?.tiles ?? regionTiles(plan, signal);
          for await (const { position, bytes } of tiles) {
            try {
              const tag = await exportBlockEntity(bytes, position);
              limit("entityBytes", minimumNbtBytes(tag, 4), MiB, "BLOCK_ENTITY");
              const data = await compound(tag, true);
              limit("entityBytes", data.length, MiB, "BLOCK_ENTITY");
              limit("totalEntityBytes", totalEntityBytes += data.length, TOTAL_ENTITY_BYTES, "BLOCK_ENTITY");
              limit("entityCount", ++entities, plan.entities);
              yield data;
            } catch (error) { throw located(error, translate(position, plan.min)); }
          }
          if (entities !== plan.entities) throw new Error("Source block entities changed after planning Litematica regions");
        }
        cache.delete(plan);
        for (const key of AUX_LISTS) yield header(TAG.LIST, key, 0, TAG.COMPOUND);
        yield END;
      }
    }
    yield END;
    yield END;
  }

  async function* regionTiles(plan: RegionPlan, signal?: AbortSignal): AsyncGenerator<LocalTile> {
    for await (const page of ctx.pages(signal)) for (const block of page.blocks) {
      if (!block.entity) continue;
      const p = translate(vector(block), document.offset);
      if (contains(plan, p)) yield { position: normalize(p, plan.min), bytes: block.entity };
    }
  }
}

const isRegionField = (path: NbtPath, key: string) =>
  path.length === 3 && path[0] === "Regions" && path[2] === key;
const streamFields = {
  arrays: (path: NbtPath) => isRegionField(path, "BlockStates"),
  lists: (path: NbtPath) => ["BlockStatePalette", "TileEntities", ...AUX_LISTS].some(key => isRegionField(path, key)),
};

interface RegionRead {
  words?: number;
  palette: string[];
  tiles: LocalTile[];
}

// Bound serialization before handing an untrusted tile to the NBT writer.
function minimumNbtBytes(tag: Tag, depth: number): number {
  limit("depth", depth, 128);
  if (typeof tag === "string") return tag.length + 2;
  if (ArrayBuffer.isView(tag)) return tag.byteLength + 4;
  if (Array.isArray(tag)) return tag.reduce<number>((bytes, item) => bytes + minimumNbtBytes(item, depth + 1), 5);
  if (getTagType(tag) === TAG.COMPOUND) {
    return Object.entries(tag as CompoundTag).reduce(
      (bytes, [key, value]) => bytes + key.length + 3 + (value === undefined ? 0 : minimumNbtBytes(value, depth + 1)), 1,
    );
  }
  if (typeof tag === "bigint" || typeof tag === "number") return 8;
  if (tag instanceof Int32) return 4;
  return 1;
}

export async function decodeLitematicaStream(ctx: DecodeContext): Promise<DecodedStream> {
  const { input, limits, signal } = ctx;
  const dataByRegion = new Map<string, RegionRead>();
  const tileScratch = Math.min(4 * MiB, Math.floor(limits.resident / 4));
  const scanLimits = { ...limits, resident: limits.resident - tileScratch };
  let retained = 0, totalEntityBytes = 0, maxEntityBytes = 0, entities = 0, ticks = 0;
  function hold(bytes: number) {
    retained += bytes;
    limit("workingBytes", retained + tileScratch, limits.resident, "WORKING_SET");
    scanLimits.resident = limits.resident - retained - tileScratch;
  }
  function readRegion(name: string) {
    let read = dataByRegion.get(name);
    if (!read) {
      limit("regionCount", dataByRegion.size + 1, MAX_LITEMATICA_REGIONS);
      hold(768 + name.length * 2);
      dataByRegion.set(name, read = { palette: [], tiles: [] });
    }
    return read;
  }
  // Palette, tile and geometry tags can appear on either side of BlockStates.
  // Read their metadata first, then replay the input to decode the packed words.
  let root: CompoundTag | undefined;
  for await (const event of readNbtStream(input, scanLimits, streamFields, signal)) {
    signal?.throwIfAborted();
    if (event.kind === "root") { root = event.value; continue; }
    if (event.kind === "array") {
      if (isRegionField(event.path, "BlockStates") && event.offset === 0) {
        if (event.type !== TAG.LONG_ARRAY) throw new Error("Litematica BlockStates 必须是 NBT Long Array。");
        readRegion(String(event.path[1])).words = event.length;
      }
      continue;
    }
    const read = readRegion(String(event.path[1]));
    if (event.path[2] === "BlockStatePalette") {
      const state = paletteState(event.value);
      hold(48 + state.length * 2);
      read.palette.push(state);
    } else if (event.path[2] === "TileEntities") {
      const tile = nbtCompound(event.value, "TileEntities entry");
      const position = nbtVector(tile, "TileEntities position");
      try {
        limit("entityBytes", minimumNbtBytes(tile, 4), MiB, "BLOCK_ENTITY");
        const bytes = await importBlockEntity(tile, position);
        limit("entityBytes", bytes.length, MiB, "BLOCK_ENTITY");
        limit("totalEntityBytes", totalEntityBytes += bytes.length, TOTAL_ENTITY_BYTES, "BLOCK_ENTITY");
        maxEntityBytes = Math.max(maxEntityBytes, bytes.length);
        hold(144 + bytes.length);
        read.tiles.push({ position, bytes });
      } catch (error) { throw located(error, position); }
    } else if (event.index === 0) {
      if (event.path[2] === "Entities") entities += event.length;
      else ticks += event.length;
    }
  }
  if (!root) throw new Error("Incomplete Litematica NBT");
  const version = nbtInt(root.Version, "Version");
  if (version < 4 || version > 7) throw new Error(`Litematica v${version} 超出已实现的格式范围（v4–v7）。`);
  const dataVersion = root.MinecraftDataVersion === undefined ? -1 : nbtInt(root.MinecraftDataVersion, "MinecraftDataVersion");
  const metadata = root.Metadata === undefined ? undefined : nbtCompound(root.Metadata, "Metadata");
  const title = typeof metadata?.Name === "string" ? metadata.Name : undefined;
  const tags = Object.entries(nbtCompound(root.Regions, "Regions"));
  if (!tags.length) throw new Error("Litematica 文件必须至少有一个区域。");
  limit("regionCount", tags.length, MAX_LITEMATICA_REGIONS);
  const geometries = tags.map(([name, entry]) => {
    const tag = nbtCompound(entry, "Litematica region");
    return named({ name, position: nbtVector(tag.Position, "Position"), size: nbtVector(tag.Size, "Size") });
  });
  regionBudget(geometries);
  const at = overlap(geometries);
  if (at) throw located(Object.assign(new Error("Litematica 区域重叠。"), {
    code: "FORMAT", metric: "regionOverlap", actual: 1, limit: 0,
  }), at);
  const bounds = boundsOf(geometries), size = checkSignedVector(sizeVector(bounds.size));
  if (!ctx.profile.streaming) limit("volume", volumeOf(size), MAX_EXCHANGE_CELLS, "STREAMING_REQUIRED");
  const regions = geometries.map(({ region }) => region).sort((a, b) => compare(a.name, b.name));
  const warnings: string[] = [];
  const namespaces = new Set<string>();
  const payloads = new Map(geometries.map((geometry, i) => {
    const { region, volume } = geometry, tag = nbtCompound(tags[i][1], "Litematica region");
    const read = dataByRegion.get(region.name);
    try {
      nbtList(tag.BlockStatePalette, "BlockStatePalette");
      for (const key of ["TileEntities", ...AUX_LISTS]) if (tag[key] !== undefined) nbtList(tag[key], key);
      if (!read?.palette.length || read.words === undefined) throw new Error("Litematica 区域缺少调色板或 BlockStates。");
      const bits = cellBits(read.palette.length), words = Math.ceil(bits * volume / 64);
      if (read.words !== words) throw Object.assign(new Error("Litematica BlockStates 的长度与尺寸或调色板不符。"), {
        code: "FORMAT", metric: "stateWords", actual: read.words, limit: words,
      });
      const tiles = new Map<number, Uint8Array>();
      for (const { position, bytes } of read.tiles) {
        const index = blockIndex(position, geometry.size);
        if (tiles.has(index)) throw new Error("Litematica 区域包含重复的方块实体坐标。");
        tiles.set(index, bytes);
      }
      for (const state of read.palette) {
        const namespace = state.slice(0, state.indexOf(":"));
        if (namespace !== "minecraft") namespaces.add(namespace);
      }
      const keep = keepState(tag, read.palette);
      const empty = read.palette.map(state => isAir(state) || state === keep);
      return [region.name, { ...geometry, bits, words, tiles, palette: read.palette, empty,
        translation: normalize(geometry.min, bounds.min) }] as const;
    } catch (error) { throw located(error, geometry.min); }
  }));
  dataByRegion.clear();
  if (dataVersion < 0) warnings.push("Litematica 文件缺少 Java 数据版本，沿用源方块状态。");
  if (entities) warnings.push(`未导入 ${entities} 个普通实体。`);
  if (ticks) warnings.push(`未导入 ${ticks} 个计划的方块或流体刻。`);
  customNamespaceWarning([...namespaces].map(namespace => ({ state: namespace + ":_" })), warnings);
  const original = metadata && { Version: root.Version, Metadata: metadata };
  const pageBudget = Math.min(512 * 1024, Math.floor((limits.resident - retained) / 2));
  limit("workingBytes", retained + pageBudget + 2 * maxEntityBytes, limits.resident, "WORKING_SET");
  const replayLimits = { ...limits, resident: limits.resident - retained - pageBudget - 2 * maxEntityBytes };
  return { size: bounds.size, offset: bounds.min, title, dataVersion, original, regions, pages: pages(), warnings };

  async function* pages(): AsyncGenerator<BlockPage> {
    let sequence = 0, index = 0, carry = 0, carryBits = 0, batchBytes = 0;
    let blocks: SceneBlock[] = [];
    const seen = new Set<string>();
    for await (const event of readNbtStream(input, replayLimits, streamFields, signal)) {
      signal?.throwIfAborted();
      if (event.kind !== "array" || !isRegionField(event.path, "BlockStates")) continue;
      const name = String(event.path[1]);
      const region = payloads.get(name);
      if (!region || event.length !== region.words || event.type !== TAG.LONG_ARRAY) {
        throw new Error("Litematica 区域数据在读取期间发生变化。");
      }
      if (event.offset === 0) {
        seen.add(name);
        index = carry = carryBits = 0;
      }
      const mask = (1 << region.bits) - 1;
      const view = new DataView(event.data.buffer, event.data.byteOffset, event.data.byteLength);
      for (let i = 0; i < view.byteLength; i += 4) {
        // Each Java long is big-endian, while its least significant bits come first in the cell stream.
        const word = view.getUint32(i ^ 4);
        let consumed = 0;
        while (consumed < 32 && index < region.volume) {
          const need = region.bits - carryBits, available = 32 - consumed;
          if (available < need) {
            carry |= (word >>> consumed) << carryBits;
            carryBits += available;
            break;
          }
          const id = (carry | (word >>> consumed) << carryBits) & mask;
          consumed += need;
          carry = carryBits = 0;
          const cell = index++, state = region.palette[id], tile = region.tiles.size ? region.tiles.get(cell) : undefined;
          if (!tile && region.empty[id]) continue;
          const p = translate(blockPosition(cell, region.size), region.translation);
          if (state === undefined) throw located(new Error("Litematica 格子引用了不存在的调色板编号。"), translate(p, bounds.min));
          let entity = tile;
          if (entity) {
            try {
              if (isAir(state) || state === STRUCTURE_VOID) throw new Error("Litematica 方块实体位于空气格或结构空位。");
              if (region.translation.some(n => n !== 0)) {
                const be = await readBlockEntity(entity);
                entity = await writeBlockEntity({ ...be, Pos: new Int32Array(p) });
              }
            } catch (error) { throw located(error, translate(p, bounds.min)); }
          }
          const bytes = 96 + (entity?.length ?? 0);
          if (blocks.length && (blocks.length === 4096 || batchBytes + bytes > pageBudget)) {
            yield { sequence: sequence++, blocks };
            blocks = [];
            batchBytes = 0;
          }
          batchBytes += bytes;
          blocks.push(sceneBlock(p, state, entity));
        }
      }
      if (event.offset + event.data.length === region.words * 8 && index !== region.volume) {
        throw new Error("Litematica BlockStates 提前结束。");
      }
    }
    signal?.throwIfAborted();
    if (seen.size !== regions.length) throw new Error("Litematica 区域读取不完整。");
    if (blocks.length) yield { sequence, blocks };
  }
}
