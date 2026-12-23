import { getTagType, Int32, TAG, type CompoundTag, type Tag } from "nbtify";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import {
  AIR, blockIndex, blockPosition, blockState, checkExchangeBytes, checkExchangeSize, checkSignedVector, compoundList, countState, crossFormatWarnings,
  customNamespaceWarning, exportBlockEntity, importBlockEntity, intList, JAVA_1201_DATA_VERSION, nbtCompound,
  nbtInt, nbtList, nbtListVector, paletteState, paletteTag, readJavaNbt, sceneBlock, sizeOf, sizeVector,
  stateParts, summarizeStates, validatedBlocks, writeJavaNbt, type BlueprintExportOptions, type BlueprintExportResult, type Vector,
} from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { checkNbtByteLength, inflateSchematic } from "./nbt-limits.ts";
import { fields, gzipNbt, header, IO_CHUNK, limit, MiB, readNbtStream, type NbtLimits, type NbtSelection } from "./nbtStream.ts";
import type { DecodeContext, DecodedStream, EncodingContext, Loss, Piece, PreparedEncoding } from "./preflight.ts";

const AIR_STATES = new Set([AIR, "minecraft:cave_air", "minecraft:void_air"]);
const STRUCTURE_VOID = "minecraft:structure_void";
const MAX_STRUCTURE_NBT_ENTRIES = 1_000_000;
// Compound, state Int, position List and three coordinate Ints.
const ENTRIES_PER_BLOCK = 6;
const BLOCK_ENTRY_BYTES = 36;
const STRUCTURE_BLOCK_DIMENSION = 48;
const CREATE_DEFAULT_UPLOAD_BYTES = 256_000;

function sizeWarning(dimensions: Vector, warnings: string[]) {
  if (dimensions.some((dimension) => dimension > STRUCTURE_BLOCK_DIMENSION)) {
    warnings.push(`模板尺寸为 ${dimensions.join(" × ")}，超出 Java 1.20.1 原版结构方块手动选取保存范围时的单轴 48 格上限。`);
  }
}

/** Vanilla structure block / structure template, with one selected palette. */
export async function decodeJavaStructure(bytes: Uint8Array): Promise<SchematicDocument> {
  const root = await readJavaNbt(bytes, false, MAX_STRUCTURE_NBT_ENTRIES);
  const size = sizeOf(nbtListVector(root.size, "size"));
  const volume = checkExchangeSize(size);
  const warnings: string[] = [];
  let paletteTag = root.palette;
  if (root.palettes !== undefined) {
    const alternatives = nbtList(root.palettes, "palettes");
    if (paletteTag !== undefined || alternatives.length === 0) throw new Error("Java 结构模板的调色板无效。");
    paletteTag = alternatives[0] as typeof root.palette;
    if (alternatives.length > 1) warnings.push(`采用第一组调色板，其他 ${alternatives.length - 1} 组随机变体未导入。`);
  }
  if (root.entities !== undefined) {
    const count = nbtList(root.entities, "entities").length;
    if (count) warnings.push(`未导入 ${count} 个普通实体。`);
  }
  const dataVersion = root.DataVersion === undefined ? -1 : nbtInt(root.DataVersion, "DataVersion");
  if (dataVersion < 0) warnings.push("结构文件未声明 Java 数据版本，保留源方块状态。");
  const palette = nbtList(paletteTag, "palette").map(paletteState);
  const clauses = nbtList(root.blocks, "blocks");
  if (clauses.length > volume) throw new Error("结构的方块条数超过包围盒体积。");
  const seen = new Set<number>();
  const blocks: SceneBlock[] = [];
  for (const item of clauses) {
    const block = nbtCompound(item, "blocks entry");
    const position = nbtListVector(block.pos, "pos");
    const index = blockIndex(position, size);
    if (seen.has(index)) throw new Error(`结构文件中的方块位置重复 (${position.join(", ")})。`);
    seen.add(index);
    const paletteIndex = nbtInt(block.state, "state");
    const state = palette[paletteIndex];
    if (state === undefined) throw new Error(`结构模板引用不存在的调色板编号 ${paletteIndex}。`);
    if (state === AIR) {
      if (block.nbt !== undefined) throw new Error("结构模板把方块实体放在空气格。");
      continue;
    }
    const entity = block.nbt === undefined ? undefined : await importBlockEntity(block.nbt, position);
    blocks.push(sceneBlock(position, state, entity));
  }
  if (clauses.length < volume) warnings.push(`模板中缺省的 ${volume - clauses.length} 格在工作室显示为空。`);
  customNamespaceWarning(blocks, warnings);
  return { size, offset: [0, 0, 0], dataVersion, blocks, warnings };
}

/** Gzip Java StructureTemplate data for vanilla and Create. Positions are local to the template. */
export async function encodeJavaStructure(
  document: SchematicDocument, blocks: readonly SceneBlock[], options: BlueprintExportOptions,
): Promise<BlueprintExportResult> {
  const states = validatedBlocks(document, blocks);
  const { dataVersion, warnings } = structureMetadata(document);
  const { size } = document;
  const dimensions = sizeVector(size);
  const volume = size.width * size.height * size.length;
  const { javaBlockState } = await import("./java-catalog.ts");
  const normalizedStates = new Map<string, string>();
  const unsupportedStates = new Set<string>();
  for (const [state, parts] of states) {
    normalizedStates.set(state, blockState(parts.name, parts.properties));
    if (parts.name.startsWith("minecraft:") && !javaBlockState(parts)) unsupportedStates.add(state);
  }

  const clearAir = options.clearBeforePlace === true;
  const positions = new Map<number, SceneBlock | null>();
  const unsupportedCounts = new Map<string, number>();
  let structureVoids = 0;
  for (const block of blocks) {
    const { name } = states.get(block.state)!;
    if (block.entity !== undefined && (AIR_STATES.has(name) || name === STRUCTURE_VOID)) {
      throw new Error("空气或结构空位不能包含方块实体。");
    }
    if (name === AIR) continue;
    const index = blockIndex([block.x, block.y, block.z], size);
    if (name === STRUCTURE_VOID) {
      structureVoids++;
      if (clearAir) positions.set(index, null);
      continue;
    }
    positions.set(index, block);
    if (unsupportedStates.has(block.state)) countState(unsupportedCounts, normalizedStates.get(block.state)!);
  }

  const entryCount = clearAir ? volume - structureVoids : positions.size;
  if (entryCount * ENTRIES_PER_BLOCK > MAX_STRUCTURE_NBT_ENTRIES) {
    throw new Error("Java 结构模板超过 100 万个 NBT 条目。请缩小范围或使用稀疏导出。");
  }

  const paletteIds = new Map<string, Int32>();
  const palette: CompoundTag[] = [];
  const entries: CompoundTag[] = [];
  const occupiedIndices = clearAir ? undefined : [...positions.keys()].sort((a, b) => a - b);
  let nbtBytes = entryCount * BLOCK_ENTRY_BYTES;
  for (let cursor = 0; cursor < (occupiedIndices?.length ?? volume); cursor++) {
    const index = occupiedIndices?.[cursor] ?? cursor;
    const block = positions.get(index);
    if (block === null) continue;
    const position = blockPosition(index, size);
    const state = block ? normalizedStates.get(block.state)! : AIR;
    let id = paletteIds.get(state);
    if (id === undefined) {
      id = new Int32(palette.length);
      paletteIds.set(state, id);
      palette.push(paletteTag(state));
    }
    const entry: CompoundTag = { pos: intList(position), state: id };
    if (block?.entity !== undefined) {
      const bytes = checkExchangeBytes(block.entity);
      const raw = bytes[0] === 0x1f && bytes[1] === 0x8b ? await inflateSchematic(bytes) : bytes;
      nbtBytes += raw.byteLength;
      checkNbtByteLength(nbtBytes);
      // StructureTemplate uses saveWithId-style data. The containing entry supplies its position.
      const { x: _x, y: _y, z: _z, ...nbt } = await exportBlockEntity(raw, position);
      entry.nbt = nbt;
    }
    entries.push(entry);
  }

  if (unsupportedCounts.size) {
    warnings.push(`下列状态超出 Java 1.20.1 原版方块表，已原样写入。 ${summarizeStates(unsupportedCounts)}。`);
  }
  customNamespaceWarning([...paletteIds.keys()].map((state) => ({ state })), warnings);
  if (structureVoids) warnings.push(`省略 ${structureVoids} 个结构空位，放置时保留对应位置。`);
  if (!entryCount) warnings.push("模板中没有可放置的方块。");
  if (clearAir && volume - positions.size > 0) warnings.push("空格以空气写入。Create 创造模式打印是否清除空气格取决于服务端设置。");

  const bytes = await writeJavaNbt({
    DataVersion: new Int32(dataVersion),
    size: intList(dimensions),
    palette: compoundList(palette),
    blocks: compoundList(entries),
    entities: compoundList(),
  }, false, MAX_STRUCTURE_NBT_ENTRIES);
  if (bytes.byteLength > CREATE_DEFAULT_UPLOAD_BYTES) {
    warnings.push("文件超过 Create 6.0.8 蓝图上传的默认 256 KB 限制，需提高服务端上传上限。");
  }
  return { bytes, warnings };
}

function structureMetadata(document: SchematicDocument) {
  const sourceVersion = document.dataVersion;
  if (!Number.isInteger(sourceVersion) || sourceVersion < -0x8000_0000 || sourceVersion > 0x7fff_ffff) {
    throw new Error("Java 数据版本必须是有符号 32 位整数。");
  }
  const dataVersion = sourceVersion < 0 ? JAVA_1201_DATA_VERSION : sourceVersion;
  const warnings = crossFormatWarnings(document);
  if (sourceVersion < 0) {
    warnings.push(`源 Java 数据版本未知，按 ${dataVersion} 标记，方块和方块实体数据原样写入。`);
  } else if (sourceVersion > JAVA_1201_DATA_VERSION) {
    warnings.push(`保留较新的 Java 数据版本 ${sourceVersion} 和原始数据，Java 1.20.1 可能无法完整读取。`);
  } else if (sourceVersion < JAVA_1201_DATA_VERSION) {
    warnings.push(`保留源 Java 数据版本 ${sourceVersion}，Create 直接读取源状态，未进行版本转换。`);
  }

  sizeWarning(sizeVector(document.size), warnings);
  if (document.offset.some((n) => n !== 0)) warnings.push("模板以建筑最小角为放置原点，源偏移无法写入此格式。");
  if (document.parts?.length || (document.regions?.length ?? 0) > 1) {
    warnings.push("导出为单个模板，部件和区域分组无法写入此格式。");
  }

  return { dataVersion, warnings };
}

const END = Uint8Array.of(TAG.END);
const ROOT = header(TAG.COMPOUND, "");
const ENTITIES = header(TAG.LIST, "entities", 0, TAG.COMPOUND);
const POS = header(TAG.LIST, "pos", 3, TAG.INT);
const STATE = header(TAG.INT, "state");
const ROOT_NODES = 9; // Compound, DataVersion, size and its three ints, palette, blocks, entities.
const SPLIT_SUGGESTION = "缩小选区，或另外选择拆分为多个 Java 结构模板并使用原点清单（prepareStructureParts）。";

function structureLimits(limits: NbtLimits): NbtLimits {
  return { ...limits, nodes: Math.min(limits.nodes, MAX_STRUCTURE_NBT_ENTRIES),
    compressed: Math.min(limits.compressed, 32 * MiB), expanded: Math.min(limits.expanded, 32 * MiB) };
}

function coordinates([x, y, z]: Vector): Position {
  return { x, y, z };
}

function boxCells([x, y, z]: Vector) {
  checkSignedVector([x, y, z]);
  if (Math.min(x, y, z) < 1) throw new Error("Java 结构模板的各轴尺寸必须为正。");
  return BigInt(x) * BigInt(y) * BigInt(z);
}

function checkPosition(position: Vector, size: Vector) {
  if (position.some((n, axis) => !Number.isInteger(n) || n < 0 || n >= size[axis]!)) {
    throw new Error(`方块坐标 (${position.join(", ")}) 超出建筑范围。`);
  }
}

function isSingleTemplateLimit(error: { code?: string; metric?: string }) {
  return error.code === "FORMAT_LIMIT" && (error.metric === "nodes" || error.metric === "expandedBytes" || error.metric === "compressedBytes");
}

function structureError(error: unknown, at?: Position): never {
  if (!(error instanceof Error)) throw error;
  const e = error as Error & { code?: string; metric?: string; at?: Position };
  if (isSingleTemplateLimit(e)) Object.assign(e, { suggestion: SPLIT_SUGGESTION });
  if (at && !e.at) Object.assign(e, { at });
  throw e;
}

function countNodes(tag: Tag, depth: number, add: (n: number) => void) {
  limit("depth", depth, 128);
  add(1);
  if (Array.isArray(tag)) {
    for (const item of tag) countNodes(item, depth + 1, add);
  } else if (tag instanceof Int32Array || tag instanceof Uint32Array ||
             tag instanceof BigInt64Array || tag instanceof BigUint64Array) {
    add(tag.length);
  } else if (getTagType(tag) === TAG.COMPOUND) {
    for (const item of Object.values(tag as CompoundTag)) if (item !== undefined) countNodes(item, depth + 1, add);
  }
}

async function entityFields(entity: Uint8Array, position: Vector, addNodes: (n: number) => void) {
  limit("entityBytes", entity.length, MiB, "BLOCK_ENTITY");
  // StructureTemplate obtains its position from the surrounding block entry.
  const { x: _x, y: _y, z: _z, ...nbt } = await exportBlockEntity(entity, position);
  countNodes(nbt, 3, addNodes);
  const bytes = await fields({ nbt });
  limit("entityBytes", bytes.length, MiB, "BLOCK_ENTITY");
  return bytes;
}

function structureLosses(document: EncodingContext["document"]): Loss[] {
  const losses: Loss[] = [];
  const sponge = document.original?.Schematic;
  if (getTagType(sponge) === TAG.COMPOUND) {
    const { Entities, Biomes } = sponge as CompoundTag;
    if (Array.isArray(Entities) && Entities.length) losses.push({ kind: "entities", count: Entities.length, samples: ["Schematic.Entities"] });
    if (Biomes !== undefined) losses.push({ kind: "biomes", count: 1, samples: ["Schematic.Biomes"] });
  }
  if (document.parts?.length) losses.push({ kind: "parts", count: document.parts.length, samples: document.parts.slice(0, 8).map(p => p.name) });
  if ((document.regions?.length ?? 0) > 1) losses.push({ kind: "regions", count: document.regions!.length,
    samples: document.regions!.slice(0, 8).map(r => r.name) });
  if (document.entrance) losses.push({ kind: "entrance", count: 1, samples: [document.entrance] });
  return losses;
}

interface StructureBox {
  readonly min: Vector;
  readonly size: Vector;
}

interface PaletteEntry {
  readonly id: number;
  readonly bytes: Uint8Array;
  count: number;
}

export async function prepareStructure(ctx: EncodingContext): Promise<PreparedEncoding> {
  return prepareBox(ctx, { min: [0, 0, 0], size: sizeVector(ctx.document.size) }, "build.nbt");
}

async function prepareBox(ctx: EncodingContext, box: StructureBox, name: string, signal?: AbortSignal): Promise<PreparedEncoding> {
  const { min, size: dimensions } = box;
  const size = sizeOf(dimensions);
  const origin: Vector = [ctx.document.offset[0] + min[0], ctx.document.offset[1] + min[1], ctx.document.offset[2] + min[2]];
  const piece: Piece = { name, origin, size: dimensions };
  const limits = structureLimits(ctx.limits);
  const clear = ctx.mode.air === "clear";
  const anchor = coordinates(min);
  try {
    const cells = boxCells(dimensions);
    const sourceDimensions = sizeVector(ctx.document.size);
    const lowerBound = cells - BigInt(ctx.solidBlocks);
    if (clear && lowerBound * BigInt(ENTRIES_PER_BLOCK) + BigInt(ROOT_NODES) > BigInt(limits.nodes)) {
      const actual = lowerBound * BigInt(ENTRIES_PER_BLOCK) + BigInt(ROOT_NODES);
      if (actual <= BigInt(Number.MAX_SAFE_INTEGER)) limit("nodes", Number(actual), limits.nodes);
      throw Object.assign(new RangeError("Java 结构模板超过单件 NBT 节点上限。"),
        { code: "FORMAT_LIMIT", metric: "nodes", actual: actual.toString(), limit: limits.nodes });
    }
    const { dataVersion, warnings } = structureMetadata({ ...ctx.document, size, offset: origin, blocks: [], warnings: [] });
    const prefix = await fields({ DataVersion: new Int32(dataVersion), size: intList(dimensions) });
    const losses = structureLosses(ctx.document);
    if (ctx.document.entrance) warnings.push("Java 结构模板无法记录入口。");
    const palette = new Map<string, PaletteEntry>();
    const states = new Map<string, PaletteEntry | null>();
    let nodes = ROOT_NODES, entries = 0, voids = 0, entityNodes = 0, totalEntityBytes = 0, entityPeak = 0, paletteBytes = 0;
    let expanded = ROOT.length + prefix.length + header(TAG.LIST, "palette", 0, TAG.COMPOUND).length
      + header(TAG.LIST, "blocks", 0, TAG.COMPOUND).length + ENTITIES.length + END.length;
    const addNodes = (n: number) => limit("nodes", nodes += n, limits.nodes);
    const addBytes = (n: number) => limit("expandedBytes", expanded += n, limits.expanded);
    async function addPalette(state: string) {
      let entry = palette.get(state);
      if (!entry) {
        const tag = paletteTag(state);
        countNodes(tag, 2, addNodes);
        const bytes = await fields(tag);
        addBytes(bytes.length + END.length);
        paletteBytes += bytes.length + state.length * 2 + 160;
        limit("workingBytes", IO_CHUNK + paletteBytes + entityPeak, limits.resident, "WORKING_SET");
        entry = { id: palette.size, bytes, count: 0 };
        palette.set(state, entry);
      }
      return entry;
    }

    async function* inBox(activeSignal?: AbortSignal) {
      for await (const page of ctx.pages(activeSignal)) {
        activeSignal?.throwIfAborted();
        for (const block of page.blocks) {
          const position: Vector = [block.x - min[0], block.y - min[1], block.z - min[2]];
          if (position.some((n, axis) => n < 0 || n >= dimensions[axis]!)) {
            checkPosition([block.x, block.y, block.z], sourceDimensions);
            continue;
          }
          checkPosition(position, dimensions);
          yield { block, position };
        }
      }
    }

    addNodes(0);
    addBytes(0);
    for await (const { block, position } of inBox(signal)) {
      try {
        let entry = states.get(block.state);
        if (entry === undefined) {
          const parts = stateParts(block.state);
          // Placement emits non-air cells. Structure void is an explicit hole even in clear mode.
          if (AIR_STATES.has(parts.name)) throw new Error("Java Structure expects occupied placement pages");
          entry = parts.name === STRUCTURE_VOID ? null : await addPalette(blockState(parts.name, parts.properties));
          states.set(block.state, entry);
          paletteBytes += block.state.length * 2 + 72;
          limit("workingBytes", IO_CHUNK + paletteBytes + entityPeak, limits.resident, "WORKING_SET");
        }
        if (entry === null) {
          if (block.entity !== undefined) throw new Error("空气或结构空位不能包含方块实体。");
          voids++;
          continue;
        }
        entry.count++;
        entries++;
        addNodes(ENTRIES_PER_BLOCK);
        addBytes(BLOCK_ENTRY_BYTES);
        if (block.entity !== undefined) {
          const before = entityNodes;
          const bytes = await entityFields(block.entity, position, n => { entityNodes += n; addNodes(n); });
          limit("totalEntityBytes", totalEntityBytes += bytes.length, 64 * MiB, "BLOCK_ENTITY");
          entityPeak = Math.max(entityPeak, (bytes.length + block.entity.length) * 3 + (entityNodes - before) * 80);
          limit("workingBytes", IO_CHUNK + paletteBytes + entityPeak, limits.resident, "WORKING_SET");
          addBytes(bytes.length);
        }
      } catch (error) {
        structureError(error, coordinates([block.x, block.y, block.z]));
      }
    }
    const airCells = clear ? Number(cells - BigInt(entries) - BigInt(voids)) : 0;
    if (airCells) {
      addNodes(airCells * ENTRIES_PER_BLOCK);
      addBytes(airCells * BLOCK_ENTRY_BYTES);
      await addPalette(AIR);
      warnings.push("空格以空气写入。Create 创造模式打印是否清除空气格取决于服务端设置。");
    }
    const entryCount = entries + airCells;
    if (voids) warnings.push(`省略 ${voids} 个结构空位，放置时保留对应位置。`);
    if (!entryCount) warnings.push("模板中没有可放置的方块。");
    const { javaBlockState } = await import("./java-catalog.ts");
    const unsupported = new Map<string, number>();
    for (const [state, entry] of palette) {
      if (state.startsWith("minecraft:") && !javaBlockState(stateParts(state))) unsupported.set(state, entry.count);
    }
    if (unsupported.size) warnings.push(`下列状态超出 Java 1.20.1 原版方块表，已原样写入。 ${summarizeStates(unsupported)}。`);
    customNamespaceWarning([...palette.keys()].map(state => ({ state })), warnings);

    const bitmapWords = airCells ? Math.ceil(Number(cells) / 32) : 0;
    const workingBytes = IO_CHUNK + paletteBytes + entityPeak + bitmapWords * 4;
    limit("workingBytes", workingBytes, limits.resident, "WORKING_SET");

    async function* chunks(activeSignal?: AbortSignal) {
      yield ROOT;
      yield prefix;
      yield header(TAG.LIST, "palette", palette.size, TAG.COMPOUND);
      for (const { bytes } of palette.values()) {
        yield bytes;
        yield END;
      }
      yield header(TAG.LIST, "blocks", entryCount, TAG.COMPOUND);
      const occupancy = new Uint32Array(bitmapWords);
      const buffer = new Uint8Array(IO_CHUNK);
      const view = new DataView(buffer.buffer);
      let cursor = 0, replayNodes = nodes - entityNodes, replayEntries = 0, replayVoids = 0;
      const addReplayNodes = (n: number) => limit("nodes", replayNodes += n, limits.nodes);
      function start(position: Vector, id: number) {
        buffer.set(POS, cursor);
        cursor += POS.length;
        for (const n of position) {
          view.setInt32(cursor, n);
          cursor += 4;
        }
        buffer.set(STATE, cursor);
        cursor += STATE.length;
        view.setInt32(cursor, id);
        cursor += 4;
      }
      for await (const { block, position } of inBox(activeSignal)) {
        if (bitmapWords) {
          const index = blockIndex(position, size);
          occupancy[Math.floor(index / 32)]! |= 1 << (index & 31);
        }
        const entry = states.get(block.state);
        if (entry === null) {
          replayVoids++;
          continue;
        }
        if (!entry) throw Object.assign(new Error("Structure placement replay changed"), { code: "REVISION_CHANGED" });
        replayEntries++;
        if (cursor + BLOCK_ENTRY_BYTES > buffer.length) {
          yield buffer.subarray(0, cursor);
          cursor = 0;
        }
        start(position, entry.id);
        if (block.entity !== undefined) {
          yield buffer.subarray(0, cursor);
          cursor = 0;
          try {
            yield await entityFields(block.entity, position, addReplayNodes);
          } catch (error) {
            structureError(error, coordinates([block.x, block.y, block.z]));
          }
        }
        buffer[cursor++] = TAG.END;
      }
      if (replayEntries !== entries || replayVoids !== voids || replayNodes !== nodes) {
        throw Object.assign(new Error("Structure placement replay changed"), { code: "REVISION_CHANGED" });
      }
      if (airCells) {
        const id = palette.get(AIR)!.id;
        for (let i = 0; i < Number(cells); i++) {
          if (occupancy[Math.floor(i / 32)]! & (1 << (i & 31))) continue;
          if (cursor + BLOCK_ENTRY_BYTES > buffer.length) {
            yield buffer.subarray(0, cursor);
            cursor = 0;
          }
          start(blockPosition(i, size), id);
          buffer[cursor++] = TAG.END;
        }
      }
      if (cursor) yield buffer.subarray(0, cursor);
      yield ENTITIES;
      yield END;
    }
    return { volume: entryCount, nodes, losses, warnings, pieces: [piece], workingBytes, async write(emit, activeSignal) {
      try {
        const bytes = await gzipNbt(chunks(activeSignal), emit, limits, activeSignal);
        activeSignal?.throwIfAborted();
        if (bytes !== expanded) throw Object.assign(new Error("Structure placement replay changed"), { code: "REVISION_CHANGED" });
        return bytes;
      } catch (error) {
        structureError(error, anchor);
      }
    } };
  } catch (error) {
    structureError(error, anchor);
  }
}

/** Explicit split export. Each manifest origin is relative to the source placement anchor. */
export async function prepareStructureParts(ctx: EncodingContext, signal?: AbortSignal) {
  const jobs: { box: StructureBox; piece: Piece }[] = [];
  const dimensions = sizeVector(ctx.document.size);
  const losses = structureLosses(ctx.document);
  if (ctx.mode.fidelity === "strict") limit("losses", losses.reduce((n, loss) => n + loss.count, 0), 0, "LOSSY");
  async function visit(box: StructureBox, split: boolean): Promise<void> {
    signal?.throwIfAborted();
    const name = `build-${jobs.length + 1}.nbt`;
    try {
      const plan = await prepareBox(ctx, box, name, signal);
      if (split && !plan.volume) return;
      await plan.write(async () => {}, signal);
      limit("manifestBytes", (jobs.length + 1) * 320, ctx.limits.resident, "WORKING_SET");
      jobs.push({ box, piece: plan.pieces![0]! });
    } catch (error) {
      const e = error as { code?: string; metric?: string };
      const longest = Math.max(...box.size);
      if (!e || !isSingleTemplateLimit(e) || longest <= 1) throw error;
      const axis = box.size.indexOf(longest);
      const half = Math.floor(longest / 2);
      const left: [number, number, number] = [...box.size];
      const right: [number, number, number] = [...box.size];
      const rightMin: [number, number, number] = [...box.min];
      left[axis] = half;
      right[axis] = longest - half;
      rightMin[axis] = box.min[axis]! + half;
      await visit({ min: box.min, size: left }, true);
      await visit({ min: rightMin, size: right }, true);
    }
  }
  await visit({ min: [0, 0, 0], size: dimensions }, false);
  return {
    manifest: { offset: ctx.document.offset, size: dimensions, pieces: jobs.map(job => job.piece) },
    losses,
    async preparePiece(name: string) {
      const job = jobs.find(job => job.piece.name === name);
      if (!job) throw new Error(`未知的 Java 结构模板 ${name}。`);
      return prepareBox(ctx, job.box, name, signal);
    },
  };
}

function structureLists(path: readonly (string | number)[], type: TAG) {
  if (path.length === 1) {
    if (path[0] === "size") return false;
    if (path[0] === "blocks" || path[0] === "palette" || path[0] === "entities") {
      if (type !== TAG.COMPOUND && type !== TAG.END) throw new Error(`${path[0]} 必须是 NBT Compound List。`);
    } else if (path[0] === "palettes" && type !== TAG.LIST && type !== TAG.END) {
      throw new Error("palettes 必须是 NBT List of Lists。");
    }
    return true;
  }
  if (path.length === 2 && path[0] === "palettes") {
    if (type !== TAG.COMPOUND && type !== TAG.END) throw new Error("palette 必须是 NBT Compound List。");
    return true;
  }
  return false;
}

/** Read seekable NBT twice so lists may precede size and palette without buffering blocks. */
export async function decodeStructureStream(ctx: DecodeContext): Promise<DecodedStream> {
  const { input, signal } = ctx;
  const limits = structureLimits(ctx.limits);
  const selection: NbtSelection = { lists: structureLists, gzipRequired: false };
  const warnings: string[] = [];
  const palette: string[] = [];
  const alternatives: string[] = [];
  let root: CompoundTag | undefined, blockCount = 0, alternativeCount = 0, entityCount = 0, paletteBytes = 0;
  const scanLimits = { ...limits, get resident() { return limits.resident - paletteBytes; } };
  for await (const event of readNbtStream(input, scanLimits, selection, signal)) {
    if (event.kind === "root") root = event.value;
    if (event.kind !== "item") continue;
    const [key, alt] = event.path;
    if (key === "palette" || (key === "palettes" && alt === 0)) {
      const state = paletteState(event.value);
      limit("paletteBytes", paletteBytes += state.length * 2 + 80, limits.resident, "WORKING_SET");
      (key === "palette" ? palette : alternatives).push(state);
    } else if (key === "blocks") blockCount = event.length;
    else if (key === "palettes" && alt === undefined) alternativeCount = event.length;
    else if (key === "entities") entityCount = event.length;
  }
  if (!root) throw new Error("Java 结构模板缺少 NBT 根标签。");
  const dimensions = nbtListVector(root.size, "size");
  const size = sizeOf(dimensions);
  const cells = boxCells(dimensions);
  nbtList(root.blocks, "blocks");
  let states = palette;
  if (root.palettes !== undefined) {
    nbtList(root.palettes, "palettes");
    if (root.palette !== undefined || !alternativeCount) throw new Error("Java 结构模板的调色板无效。");
    states = alternatives;
    if (alternativeCount > 1) warnings.push(`采用第一组调色板，其他 ${alternativeCount - 1} 组随机变体未导入。`);
  } else nbtList(root.palette, "palette");
  if (root.entities !== undefined) nbtList(root.entities, "entities");
  if (entityCount) warnings.push(`未导入 ${entityCount} 个普通实体。`);
  const dataVersion = root.DataVersion === undefined ? -1 : nbtInt(root.DataVersion, "DataVersion");
  if (dataVersion < 0) warnings.push("结构文件未声明 Java 数据版本，保留源方块状态。");
  if (blockCount > cells) throw new Error("结构的方块条数超过包围盒体积。");
  if (blockCount < cells) warnings.push(`模板中缺省的 ${cells - BigInt(blockCount)} 格在工作室显示为空。`);
  sizeWarning(dimensions, warnings);
  customNamespaceWarning(states.map(state => ({ state })), warnings);

  async function* pages() {
    const seen = new Set<string>();
    let seenBytes = 0, pageBytes = 0, totalEntityBytes = 0, sequence = 0;
    let blocks: SceneBlock[] = [];
    const parseLimits = { ...limits, get resident() { return limits.resident - paletteBytes - seenBytes - pageBytes; } };
    for await (const event of readNbtStream(input, parseLimits, selection, signal)) {
      if (event.kind !== "item" || event.path[0] !== "blocks") continue;
      const block = nbtCompound(event.value, "blocks entry");
      const position = nbtListVector(block.pos, "pos");
      const at = coordinates(position);
      try {
        checkPosition(position, dimensions);
        const key = position.join(",");
        if (seen.has(key)) throw new Error(`结构文件中的方块位置重复 (${position.join(", ")})。`);
        seenBytes += 80 + key.length * 2;
        limit("workingBytes", seenBytes + paletteBytes + pageBytes, limits.resident, "WORKING_SET");
        seen.add(key);
        const paletteIndex = nbtInt(block.state, "state");
        const state = states[paletteIndex];
        if (state === undefined) throw new Error(`结构模板引用不存在的调色板编号 ${paletteIndex}。`);
        if (AIR_STATES.has(state) || state === STRUCTURE_VOID) {
          if (block.nbt !== undefined) throw new Error("空气或结构空位不能包含方块实体。");
          if (state !== STRUCTURE_VOID) continue;
        }
        let entity: Uint8Array | undefined;
        if (block.nbt !== undefined) {
          const raw = await fields({ nbt: nbtCompound(block.nbt, "方块实体") });
          limit("entityBytes", raw.length, MiB, "BLOCK_ENTITY");
          limit("totalEntityBytes", totalEntityBytes += raw.length, 64 * MiB, "BLOCK_ENTITY");
          entity = await importBlockEntity(block.nbt, position);
          limit("entityBytes", entity.length, MiB, "BLOCK_ENTITY");
        }
        const blockBytes = 96 + (entity?.length ?? 0);
        if (blocks.length && (pageBytes + blockBytes > MiB || blocks.length === 4096)) {
          yield { sequence: sequence++, blocks };
          signal?.throwIfAborted();
          blocks = [];
          pageBytes = 0;
        }
        pageBytes += blockBytes;
        limit("workingBytes", seenBytes + paletteBytes + pageBytes, limits.resident, "WORKING_SET");
        blocks.push(sceneBlock(position, state, entity));
      } catch (error) {
        throw Object.assign(error as Error, { at });
      }
    }
    if (blocks.length) yield { sequence, blocks };
  }
  return { size, offset: [0, 0, 0], dataVersion, warnings, pages: pages() };
}
