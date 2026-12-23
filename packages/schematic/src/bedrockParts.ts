import { Deflate, Zip, ZipPassThrough } from "fflate";
import { Int8, Int32, TAG, getTagType, write, type CompoundTag, type Tag } from "nbtify";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { bedrockAir, bedrockPaletteKey, bedrockPaletteTag, bedrockWater, legacyBedrockPalette,
  translateBedrock, type BedrockKind } from "./bedrock.ts";
import { checkSignedVector, intList, MAX_EXCHANGE_CELLS, sizeVector, stateParts, type Vector } from "./exchange-common.ts";
import type { SchematicDocument } from "./index.ts";
import { defaultLimits, header, IO_CHUNK, limit, MiB, type Emit } from "./nbtStream.ts";
import { isAir } from "./placement.ts";
import type { EncodingContext, Loss, Piece, PreparedEncoding } from "./preflight.ts";

const axes: Vector = [64, 384, 64];
const maxPieces = 256;
const maxZipBytes = 256 * MiB;
const maxPartBytes = 32 * MiB;
const buffers = MiB;
const utf8 = new TextEncoder();
const littleNbt = { endian: "little", rootName: "", bedrockLevel: false, compression: null } as const;
const end = Uint8Array.of(TAG.END);
const empty = new Uint8Array();
const volumeOf = ([x, y, z]: Vector) => x * y * z;
const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;
const partKey = (x: number, y: number, z: number) => keyOf(Math.floor(x / axes[0]), Math.floor(y / axes[1]), Math.floor(z / axes[2]));
const positionOf = ({ x, y, z }: Position): Position => ({ x, y, z });
const cellAt = (x: number, y: number, z: number, [, h, l]: Vector) => z + l * (y + h * x);
const positionAt = (i: number, [, h, l]: Vector): Vector => [Math.floor(i / (h * l)), Math.floor(i / l) % h, i % l];
const plus = (a: Vector, b: Vector): Vector => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];

type Format = "mcpack" | "mcstructure";
type GridPart = { key: string; grid: Vector; local: Vector; origin: Vector; size: Vector; volume: number };
type Part = GridPart & { id: string; name: string };
type Cell = { palette: CompoundTag; legacy?: CompoundTag; wet: boolean; entity?: CompoundTag; chest: boolean };
type Chest = Position & { name: string; facing: string; left: boolean; dx: number; dz: number; paired: boolean };

const lossLabels = {
  "mod-block": "没有对应 Bedrock 方块的模组方块", "unsupported-block": "没有可用转换的方块",
  "block-substitution": "替换的方块", "block-state": "未保留的方块状态", waterlogging: "丢失的含水状态",
  "block-entity": "未导出的原 Java 方块实体", pairing: "无法配对的双箱半块", entity: "未导出的普通实体",
  biome: "未导出的群系数据", part: "未导出的工程部件", region: "未导出的源区域", entrance: "未导出的入口",
} as const;
type LossKind = keyof typeof lossLabels;

function makeChest(block: Position, source: ReturnType<typeof stateParts>): Chest | undefined {
  const { name, properties: { type, facing = "north" } } = source;
  if ((name !== "minecraft:chest" && name !== "minecraft:trapped_chest") || (type !== "left" && type !== "right")) return;
  const right = { north: [1, 0], south: [-1, 0], east: [0, 1], west: [0, -1] } as const;
  if (!Object.hasOwn(right, facing)) return;
  const [dx, dz] = right[facing as keyof typeof right];
  const left = type === "left";
  return { ...positionOf(block), name, facing, left, dx: left ? dx : -dx, dz: left ? dz : -dz, paired: false };
}

function littleHeader(type: TAG, name: string, length?: number, listType?: TAG) {
  const bytes = header(type, name, length, listType);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  data.setUint16(1, data.getUint16(1), true);
  if (length !== undefined) data.setInt32(bytes.length - 4, length, true);
  return bytes;
}

function tagNodes(tag: Tag): number {
  if (getTagType(tag) !== TAG.COMPOUND) return 1;
  return 1 + Object.values(tag as CompoundTag).reduce<number>((n, child) => n + (child === undefined ? 0 : tagNodes(child)), 0);
}

// ZIP retains each finished file's metadata until the central directory. Release its compressor at EOF.
class PackMember extends ZipPassThrough {
  compression = 8;
  #deflate: Deflate | undefined = new Deflate({ level: 3 }, (data, final) => this.ondata(null, data, final));
  protected process(chunk: Uint8Array, final: boolean) {
    this.#deflate!.push(chunk, final);
    if (final) this.#deflate = undefined;
  }
}

async function writeStructure(part: Part, cells: Int32Array, paletteCells: readonly Cell[], chests: ReadonlyMap<string, Chest>,
  legacy: boolean, byteLimit: number, nodeLimit: number, emit: Emit, signal?: AbortSignal) {
  const entries: CompoundTag[] = [];
  const mapped = new Map<CompoundTag, number>();
  const localIds = new Map<number, number>();
  // The two dense Int lists have their own checked shape and volume budget.
  let nodes = 19;
  limit("nodes", nodes, nodeLimit);
  const reserve = (count: number) => limit("nodes", nodes += count, nodeLimit);
  function localId(id: number) {
    const existing = localIds.get(id);
    if (existing !== undefined) return existing;
    const cell = paletteCells[id]!;
    const tag = legacy ? cell.legacy! : cell.palette;
    let index = mapped.get(tag);
    if (index === undefined) {
      reserve(tagNodes(tag));
      index = entries.length;
      mapped.set(tag, index);
      entries.push(tag);
    }
    localIds.set(id, index);
    return index;
  }

  let wet = false;
  for (let i = 0; i < cells.length; i++) {
    if (i % (IO_CHUNK / 4) === 0) signal?.throwIfAborted();
    const id = cells[i]!;
    if (id >= 0) {
      localId(id);
      wet ||= paletteCells[id]!.wet;
    }
  }
  if (!entries.length) localId(0);
  const water = wet ? localId(1) : -1;
  let written = 0, used = 0;
  const buffer = new Uint8Array(IO_CHUNK);
  async function flush() {
    signal?.throwIfAborted();
    if (used) await emit(buffer.slice(0, used));
    used = 0;
  }
  async function append(data: Uint8Array) {
    limit("expandedBytes", written += data.length, byteLimit);
    for (let offset = 0; offset < data.length;) {
      const length = Math.min(buffer.length - used, data.length - offset);
      buffer.set(data.subarray(offset, offset + length), used);
      used += length;
      offset += length;
      if (used === buffer.length) await flush();
    }
  }

  await append((await write({ format_version: new Int32(1), size: intList(part.size),
    structure_world_origin: intList([0, 0, 0]) }, littleNbt)).subarray(0, -1));
  await append(littleHeader(TAG.COMPOUND, "structure"));
  await append(littleHeader(TAG.LIST, "block_indices", 2, TAG.LIST));
  const layer = new Uint8Array(IO_CHUNK);
  const layerView = new DataView(layer.buffer);
  const listPrefix = new Uint8Array(5);
  listPrefix[0] = TAG.INT;
  new DataView(listPrefix.buffer).setInt32(1, cells.length, true);
  for (const secondary of [false, true]) {
    await append(listPrefix);
    for (let offset = 0; offset < cells.length; offset += layer.length / 4) {
      const length = Math.min(cells.length - offset, layer.length / 4);
      for (let i = 0; i < length; i++) {
        const id = cells[offset + i]!;
        const value = id < 0 ? -1 : secondary ? (paletteCells[id]!.wet ? water : -1) : localIds.get(id)!;
        layerView.setInt32(i * 4, value, true);
      }
      await append(layer.subarray(0, length * 4));
    }
  }
  await append(littleHeader(TAG.LIST, "entities", 0, TAG.COMPOUND));
  await append(littleHeader(TAG.COMPOUND, "palette"));
  await append(littleHeader(TAG.COMPOUND, "default"));
  await append(littleHeader(TAG.LIST, "block_palette", entries.length, TAG.COMPOUND));
  for (const tag of entries) await append((await write(tag, littleNbt)).subarray(3));
  await append(littleHeader(TAG.COMPOUND, "block_position_data"));
  const [ox, oy, oz] = part.local;
  for (let i = 0; i < cells.length; i++) {
    if (i % (IO_CHUNK / 4) === 0) signal?.throwIfAborted();
    const cell = paletteCells[cells[i]!] as Cell | undefined;
    if (!cell || (!cell.entity && !cell.chest)) continue;
    const [x, y, z] = positionAt(i, part.size);
    const chest = cell.chest ? chests.get(keyOf(x + ox, y + oy, z + oz)) : undefined;
    if (!cell.entity && !chest?.paired) continue;
    const data = chest?.paired ? { id: "Chest", isMovable: new Int8(1), pairlead: new Int8(Number(chest.left)),
      // Use this piece's frame even when the partner lies beyond its edge.
      pairx: new Int32(x + chest.dx), pairz: new Int32(z + chest.dz) } : cell.entity;
    const tag = { [i]: { block_entity_data: { ...data, x: new Int32(x), y: new Int32(y), z: new Int32(z) } } };
    reserve(tagNodes(tag) - 1);
    await append((await write(tag, littleNbt)).subarray(3, -1));
  }
  for (let i = 0; i < 5; i++) await append(end);
  await flush();
  return written;
}

export function prepareBedrock(ctx: EncodingContext): Promise<PreparedEncoding> {
  return prepare(ctx);
}

async function prepare(ctx: EncodingContext, small?: { slug?: string }) {
  const { format, mode, document, profile, limits } = ctx;
  if (format !== "mcpack" && format !== "mcstructure") throw new Error("Expected a Bedrock export format");
  const size = sizeVector(document.size);
  const pack = format === "mcpack";
  const clear = mode.air === "clear";
  const maxVolume = profile.tier === "regular" ? 8_000_000 : 32_000_000;
  if (!pack) {
    for (let i = 0; i < axes.length; i++) if (size[i]! > axes[i]!) {
      throw Object.assign(new Error("单个 .mcstructure 的上限为 64 × 384 × 64 格。Export the .mcpack to split the build."), {
        code: "FORMAT_LIMIT", metric: ["width", "height", "length"][i], actual: size[i], limit: axes[i], suggestion: "Export the .mcpack.",
      });
    }
  }
  if (!profile.streaming) limit("volume", volumeOf(size), MAX_EXCHANGE_CELLS, "STREAMING_REQUIRED");
  const grid = new Map<string, GridPart>();
  let volume = 0;
  function addPart(gx: number, gy: number, gz: number, at?: Position) {
    const key = keyOf(gx, gy, gz);
    if (grid.has(key)) return;
    const local: Vector = [gx * axes[0], gy * axes[1], gz * axes[2]];
    const dimensions: Vector = [Math.min(axes[0], size[0] - local[0]), Math.min(axes[1], size[1] - local[1]), Math.min(axes[2], size[2] - local[2])];
    const partVolume = volumeOf(dimensions);
    try {
      limit("pieces", grid.size + 1, maxPieces);
      limit("volume", volume + partVolume, maxVolume);
      const origin = checkSignedVector(plus(document.offset, local));
      checkSignedVector(plus(origin, [dimensions[0] - 1, dimensions[1] - 1, dimensions[2] - 1]));
      grid.set(key, { key, grid: [gx, gy, gz], local, origin, size: dimensions, volume: partVolume });
      volume += partVolume;
    } catch (error) {
      throw Object.assign(error as Error, { at: at ? positionOf(at) : { x: local[0], y: local[1], z: local[2] } });
    }
  }

  if (clear || !pack) {
    const counts = size.map((axis, i) => Math.ceil(axis / axes[i]!));
    limit("pieces", counts.reduce((a, b) => a * b, 1), maxPieces);
    limit("volume", volumeOf(size), maxVolume);
    for (let x = 0; x < counts[0]!; x++) for (let y = 0; y < counts[1]!; y++) for (let z = 0; z < counts[2]!; z++) addPart(x, y, z);
  }

  const groups = new Map<LossKind, { kind: LossKind; count: number; samples: (Position | string)[] }>();
  function record(kind: LossKind, at: Position | string, count = 1) {
    if (!count) return;
    let group = groups.get(kind);
    if (!group) groups.set(kind, group = { kind, count: 0, samples: [] });
    group.count += count;
    if (group.samples.length < 8) group.samples.push(typeof at === "string" ? at : positionOf(at));
  }
  const cells: Cell[] = [];
  const tags = new Map<string, CompoundTag>();
  let retained = buffers;
  let replayBytes = 0;
  function checkResident() {
    limit("workingBytes", retained + replayBytes, limits.resident, "WORKING_SET");
  }
  function register(kind: BedrockKind, old?: CompoundTag, chest = false) {
    const key = bedrockPaletteKey(kind);
    let palette = tags.get(key);
    if (!palette) tags.set(key, palette = bedrockPaletteTag(kind));
    retained += 512 + key.length * 4 + Object.keys(kind.states).length * 192;
    checkResident();
    const id = cells.length;
    cells.push({ palette, legacy: old, wet: kind.water, entity: kind.entity, chest });
    return id;
  }
  let useLegacy = small !== undefined && small.slug === undefined;
  register(bedrockAir, useLegacy ? legacyBedrockPalette(stateParts("air")) : undefined);
  register(bedrockWater, useLegacy ? legacyBedrockPalette(stateParts("water[level=0]")) : undefined);
  const converted = new Map<string, { id: number; losses: LossKind[]; corner: boolean; source: ReturnType<typeof stateParts> }>();
  const replaced: Record<string, string> = {};
  const chests = new Map<string, Chest>();
  let corners = 0;
  let firstLoss: { state: string; at: Position } | undefined;
  for await (const page of ctx.pages()) {
    replayBytes = Math.max(replayBytes, page.blocks.reduce((n, block) => n + 192 + (block.entity?.length ?? 0) * 2, 0));
    checkResident();
    for (const block of page.blocks) {
      const { x, y, z, state, entity } = block;
      let value = converted.get(state);
      if (!value) {
        const conversion = translateBedrock(state);
        const { kind, source } = conversion;
        const losses: LossKind[] = [];
        if (conversion.missing) losses.push(conversion.missing);
        if (kind && conversion.replaced) {
          losses.push("block-substitution");
          replaced[conversion.wire!] = bedrockPaletteKey(kind);
        }
        if (conversion.lostState) losses.push("block-state");
        if (source.properties.waterlogged === "true" && !kind?.water) losses.push("waterlogging");
        const legacy = useLegacy && kind && !kind.entity && !conversion.replaced ? legacyBedrockPalette(source) : undefined;
        if (kind && !legacy) useLegacy = false;
        const chest = makeChest(block, source) !== undefined;
        const id = kind && kind.name !== bedrockAir.name ? register(kind, legacy, chest) : -1;
        retained += 192 + state.length * 4;
        checkResident();
        converted.set(state, value = { id, losses, source, corner: !!conversion.corner });
      }
      for (const loss of value.losses) record(loss, block);
      if (value.corner) corners++;
      if (entity) record("block-entity", block);
      if (entity || value.losses.length) firstLoss ??= { state, at: positionOf(block) };
      if (value.id >= 0) {
        addPart(Math.floor(x / axes[0]), Math.floor(y / axes[1]), Math.floor(z / axes[2]), block);
        const chest = cells[value.id]!.chest ? makeChest(block, value.source) : undefined;
        if (chest) {
          retained += 192;
          checkResident();
          chests.set(keyOf(x, y, z), chest);
        }
      }
    }
  }
  for (const [key, chest] of chests) {
    const partner = chests.get(keyOf(chest.x + chest.dx, chest.y, chest.z + chest.dz));
    chest.paired = !!partner && partner.name === chest.name && partner.facing === chest.facing && partner.left !== chest.left;
    if (!chest.paired) {
      record("pairing", chest);
      firstLoss ??= { state: chest.name, at: positionOf(chest) };
      chests.delete(key);
    }
  }
  const original = document.original?.Schematic;
  if (getTagType(original) === TAG.COMPOUND) {
    const { Entities, Biomes } = original as CompoundTag;
    if (Array.isArray(Entities)) record("entity", "Schematic.Entities", Entities.length);
    if (Biomes !== undefined) record("biome", "Schematic.Biomes");
  }
  if (document.parts?.length) record("part", "parts", document.parts.length);
  if (document.regions?.length) record("region", "regions", document.regions.length);
  if (document.entrance) record("entrance", document.entrance);
  const losses: readonly Loss[] = [...groups.values()];
  if (mode.fidelity === "strict" && losses.length) {
    const at = firstLoss?.at ?? losses.flatMap(loss => loss.samples).find(sample => typeof sample !== "string");
    throw Object.assign(new Error(firstLoss ? `Bedrock conversion would lose data at ${firstLoss.state}.`
      : "Bedrock conversion would lose source metadata."), {
      code: "LOSSY", metric: "losses", actual: losses.reduce((n, loss) => n + loss.count, 0), limit: 0, at, losses,
      suggestion: "Review and confirm the conversion losses or choose a format that preserves the source.",
    });
  }
  if (!grid.size) addPart(0, 0, 0);

  const uuid = pack ? crypto.randomUUID() : "";
  const mtime = new Date(1980, 0, 1);
  const basename = small?.slug ? `${small.slug.replace(/[^a-z0-9_]/g, "_").slice(0, 64)}_${uuid.slice(0, 8)}` : "build";
  const namespace = small?.slug ? "genmc" : `voxelstudio_${uuid.slice(0, 8)}`;
  const command = pack ? `/function ${namespace}/${basename}` : undefined;
  const parts: Part[] = [...grid.values()].sort((a, b) => a.grid[0] - b.grid[0] || a.grid[1] - b.grid[1] || a.grid[2] - b.grid[2])
    .map(part => {
      const id = small?.slug && grid.size === 1 ? basename : `${small?.slug ? basename : "part"}_${part.grid.join("_")}`;
      return { ...part, id, name: pack ? `structures/${namespace}/${id}.mcstructure` : "build.mcstructure" };
    });
  const pieces: Piece[] = parts.map(({ name, origin, size }) => ({ name, origin, size }));
  const warnings = [...groups.values()].map(loss => `${lossLabels[loss.kind]}：${loss.count}。`);
  if (corners) warnings.push(`${corners} 个楼梯的转角由 Bedrock 根据相邻方块计算。`);
  warnings.push(clear ? "声明范围内的空格写入空气；结构空位保留原地形。" : "空格使用 Bedrock 的空位，保留加载处的地形。");
  if (pack) warnings.push(`.mcpack 包含 ${parts.length} 个结构分片。请站在源放置原点并在相应区块已加载时运行放置函数。`);
  else if (document.offset.some(Boolean)) warnings.push(`相对源放置原点使用结构加载补偿 ${document.offset.join(", ")}。`);
  if (size[1] > axes[1]) warnings.push("建筑高度超出主世界的建造范围，游戏会限制实际可放置的高度。");

  const title = (document.title?.trim().replace(/[\u0000-\u001f\u007f]/g, " ") || "Archivox").slice(0, 80);
  const position = (n: number) => n || small?.slug ? `~${n}` : "~";
  const files: [string, Uint8Array][] = pack ? [
    ["manifest.json", utf8.encode(JSON.stringify({ format_version: 2, header: {
      name: small?.slug ? `Archivox · ${title}`.slice(0, 64) : title, description: `Archivox · Place with ${command}`,
      uuid, version: [1, 0, 0], min_engine_version: useLegacy ? [1, 20, 0] : [1, 21, 60],
    }, modules: [{ type: "data", uuid: crypto.randomUUID(), version: [1, 0, 0] }] }, null, 2))],
    ["archivox/placement.json", utf8.encode(JSON.stringify({ version: 1, offset: document.offset, size, pieces }, null, 2))],
    [`functions/${namespace}/${basename}.mcfunction`, utf8.encode([
      `# Archivox · ${title}`, "# Run at the source placement origin.",
      ...parts.map(part => `structure load ${small?.slug ? `"${namespace}:${part.id}"` : `${namespace}:${part.id}`} ${part.origin.map(position).join(" ")}`), "",
    ].join("\n"))],
  ] : [];
  retained += 512 * parts.length + files.reduce((n, [, data]) => n + data.length, 0);

  // Source pages can arrive in any order. Replay for bounded groups of pieces instead of retaining all cells.
  const batches: Part[][] = [];
  const batchLimit = Math.min(16 * MiB, limits.resident - retained - replayBytes);
  let batchBytes = 0, peakBatchBytes = 0;
  for (const part of parts) {
    const bytes = part.volume * 4;
    limit("workingBytes", retained + replayBytes + bytes, limits.resident, "WORKING_SET");
    if (!batches.length || batchBytes + bytes > batchLimit) {
      batches.push([]);
      batchBytes = 0;
    }
    batches.at(-1)!.push(part);
    batchBytes += bytes;
    peakBatchBytes = Math.max(peakBatchBytes, batchBytes);
  }
  const byteLimit = Math.min(maxPartBytes, limits.expanded);
  const nodeLimit = limits.nodes;
  const outputLimit = Math.min(limits.compressed, pack ? maxZipBytes : maxPartBytes);

  async function* replayParts(signal?: AbortSignal) {
    for (const batch of batches) {
      signal?.throwIfAborted();
      const active = new Map(batch.map(part => [part.key, { part, cells: new Int32Array(part.volume).fill(clear ? 0 : -1) }]));
      for await (const page of ctx.pages(signal)) {
        signal?.throwIfAborted();
        for (const { x, y, z, state } of page.blocks) {
          const target = active.get(partKey(x, y, z));
          if (!target) continue;
          const { part, cells } = target;
          const [ox, oy, oz] = part.local;
          const value = converted.get(state);
          if (!value) throw Object.assign(new Error("Bedrock source replay changed"), { code: "REVISION_CHANGED", at: { x, y, z } });
          cells[cellAt(x - ox, y - oy, z - oz, part.size)] = value.id;
        }
      }
      yield* active.values();
    }
  }

  async function writeOutput(emit: Emit, signal?: AbortSignal) {
    signal?.throwIfAborted();
    let outputBytes = 0;
    const send: Emit = async data => {
      for (let offset = 0; offset < data.length; offset += IO_CHUNK) {
        signal?.throwIfAborted();
        const chunk = data.subarray(offset, offset + IO_CHUNK);
        outputBytes += chunk.length;
        limit(pack ? "zipBytes" : "structureBytes", outputBytes, outputLimit);
        limit("outputBytes", outputBytes, profile.maxOutputBytes, "OUTPUT_SPACE");
        await emit(chunk);
      }
    };
    if (!pack) {
      for await (const { part, cells: indices } of replayParts(signal)) {
        return writeStructure(part, indices, cells, chests, useLegacy, byteLimit, nodeLimit, send, signal);
      }
    }
    const pending: Uint8Array[] = [];
    const zip = new Zip((error, data) => {
      if (error) throw error;
      pending.push(data);
    });
    async function drain() {
      for (const data of pending) await send(data);
      pending.length = 0;
    }
    async function put(name: string, content: (emit: Emit) => Promise<unknown>) {
      const member = new PackMember(name);
      member.mtime = mtime;
      zip.add(member);
      await content(async data => {
        for (let i = 0; i < data.length; i += IO_CHUNK) {
          signal?.throwIfAborted();
          member.push(data.subarray(i, i + IO_CHUNK));
          await drain();
        }
      });
      member.push(empty, true);
      await drain();
    }
    try {
      for (const [name, bytes] of files) await put(name, emit => emit(bytes));
      for await (const { part, cells: indices } of replayParts(signal)) {
        await put(part.name, emit => writeStructure(part, indices, cells, chests, useLegacy, byteLimit, nodeLimit, emit, signal));
      }
      zip.end();
      await drain();
    } finally {
      zip.terminate();
    }
  }

  return { volume, pieces, losses, warnings, workingBytes: retained + replayBytes + peakBatchBytes,
    size, command, replaced, structures: pack ? parts.map(part => `${namespace}:${part.id}`) : undefined, write: writeOutput };
}

export async function encodeSmallBedrock(format: Format, sourceDocument: SchematicDocument, blocks: readonly SceneBlock[],
  title?: string, slug?: string, clear = false) {
  const { blocks: _blocks, warnings: _warnings, ...metadata } = sourceDocument;
  const document = { ...metadata, title: title ?? metadata.title };
  async function* pages() {
    for (let i = 0; i < blocks.length; i += 4096) {
      yield { sequence: i / 4096, blocks: blocks.slice(i, i + 4096).filter(block => !isAir(block.state)) };
    }
  }
  const mode = { box: "declared", air: clear ? "clear" : "skip", fidelity: "strict" } as const;
  const profile = { tier: "regular", streaming: false, maxResidentBytes: defaultLimits.resident, maxOutputBytes: defaultLimits.compressed } as const;
  const source = { ...document, fingerprint: "small-bedrock", revision: 0, pages };
  const plan = await prepare({ format, mode, profile, limits: defaultLimits, document, source, min: { x: 0, y: 0, z: 0 },
    solidBlocks: blocks.length, palette: [], entityBytes: 0, entityCount: 0, scanBytes: 0, paletteBytes: 0, pageBytes: 0, pages }, { slug });
  const chunks: Uint8Array[] = [];
  let length = 0;
  await plan.write(async bytes => {
    length += bytes.length;
    limit("residentBytes", plan.workingBytes + length * 2, profile.maxResidentBytes, "WORKING_SET");
    chunks.push(bytes);
  });
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes, warnings: plan.warnings, command: plan.command, size: plan.size, replaced: plan.replaced, structures: plan.structures };
}
