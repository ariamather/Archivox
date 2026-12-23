import { Int32 } from "nbtify";
import type { SceneBlock } from "../../core/src/index.ts";
import { encodeSchematic, type SchematicDocument } from "./sponge.ts";
import { type BlueprintExportResult, type Vector, blockState, checkExchangeBytes, compoundList, crossFormatWarnings,
  nbtCompound, nbtList, readJavaNbt, stateParts, validatedBlocks, validatedPlotBlocks, writeJavaNbt } from "./exchange-common.ts";
import { encodeGenMc } from "./genmc.ts";
import { encodeLitematica } from "./litematica.ts";
import { java1201PropertyDomains } from "./java-catalog.ts";
import { encodeSmallBedrock } from "./bedrockParts.ts";
import targets from "./data/agent-export-targets.json" with { type: "json" };
import catalog from "./data/genmc-java.json" with { type: "json" };
import { materialNoteInstrument, noteInstrument } from "./note-instruments.ts";

export const agentExportFormats = ["json", "mcfunction", "mcpack", "mcstructure", "litematic", "schem", "nbt"] as const;
export type AgentExportFormat = typeof agentExportFormats[number];
type Target = typeof targets[number];
type ExportOptions = { title: string; revision: number; version?: string; clearVolume?: boolean;
  /** Legacy callers expect the cropped Litematica region at zero. */
  preserveLitematicaOffset?: boolean;
  spawn?: NonNullable<Parameters<typeof encodeGenMc>[3]>["spawn"] };

const states = catalog as Record<string, Record<string, readonly string[]>>;
const air = new Set(["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);
const sourceAliases: Readonly<Record<string, string>> = { grass: "short_grass", grass_path: "dirt_path", chain: "iron_chain" };
const releaseAliases: Readonly<Record<string, [release: string, name: string]>> = {
  short_grass: ["1.20.3", "grass"], dirt_path: ["1.17", "grass_path"], iron_chain: ["1.21.9", "chain"],
  oak_sign: ["1.16", "sign"], oak_wall_sign: ["1.16", "wall_sign"], smooth_stone_slab: ["1.16", "stone_slab"],
};

export function agentExportName(title: string) {
  return title.normalize("NFKD").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 64).toLowerCase() || "build";
}

function javaName(name: string) {
  if (!name.startsWith("minecraft:")) return name;
  const id = name.slice(10);
  return Object.hasOwn(sourceAliases, id) ? `minecraft:${sourceAliases[id]}` : name;
}

function sourceState(state: string) {
  const { name: original, properties } = stateParts(state);
  const name = javaName(original);
  if (name.startsWith("minecraft:")) {
    if (name.endsWith("_leaves") && properties.persistent === undefined) properties.persistent = "true";
    if (name === "minecraft:water" && properties.level === undefined) properties.level = "0";
  }
  return { name, properties };
}

function resolveNoteInstruments(blocks: readonly SceneBlock[]) {
  if (!blocks.some(block => /^(?:minecraft:)?note_block(?:\[|$)/.test(block.state))) return blocks;
  const at = new Map(blocks.map(({ x, y, z, state }) => [`${x},${y},${z}`, stateParts(state).name.replace(/^minecraft:/, "")]));
  return blocks.map(block => {
    const { name, properties } = stateParts(block.state);
    if (name !== "minecraft:note_block") return block;
    const { x, y, z } = block;
    const above = at.get(`${x},${y + 1},${z}`) ?? "";
    const below = at.get(`${x},${y - 1},${z}`) ?? "";
    const instrument = noteInstrument(above, below)?.instrument ?? materialNoteInstrument(below);
    if ((properties.instrument ?? "harp") === instrument) return block;
    return { ...block, state: blockState(name, { ...properties, instrument }) };
  });
}

function narrowBounds(document: SchematicDocument, blocks: readonly SceneBlock[], keepOffset: boolean) {
  if (!blocks.length) throw new Error("Add blocks before exporting a schematic or Bedrock structure.");
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const block of blocks) {
    [block.x, block.y, block.z].forEach((coordinate, axis) => {
      min[axis] = Math.min(min[axis]!, coordinate);
      max[axis] = Math.max(max[axis]!, coordinate);
    });
  }
  const offset: Vector = keepOffset
    ? [document.offset[0] + min[0], document.offset[1] + min[1], document.offset[2] + min[2]]
    : [0, 0, 0];
  return {
    document: { ...document, original: undefined, regions: undefined,
      size: { width: max[0] - min[0] + 1, height: max[1] - min[1] + 1, length: max[2] - min[2] + 1 },
      offset },
    blocks: blocks.map(block => ({ ...block, x: block.x - min[0], y: block.y - min[1], z: block.z - min[2] })),
  };
}

function convertJava(blocks: readonly SceneBlock[], target: Target) {
  const targetIndex = targets.indexOf(target);
  const substitutions = new Map(targets.slice(0, targetIndex + 1).flatMap(release => Object.entries(release.changes)));
  const replaced: Record<string, string> = {};
  const converted = new Map<string, { state: string; replaced: boolean }>();
  const output = blocks.map(block => {
    let entry = converted.get(block.state);
    if (!entry) {
      const { name, properties } = sourceState(block.state);
      const wireId = name.replace(/^minecraft:/, "");
      const replacement = name.startsWith("minecraft:") ? substitutions.get(wireId) : undefined;
      const selected = stateParts(replacement ?? name);
      const id = selected.name.replace(/^minecraft:/, "");
      const alias = Object.hasOwn(releaseAliases, id) ? releaseAliases[id] : undefined;
      const actualName = alias && targetIndex > targets.findIndex(release => release.version === alias[0])
        ? `minecraft:${alias[1]}` : selected.name;
      let valid: Record<string, readonly string[]> | undefined;
      if (actualName.startsWith("minecraft:")) {
        valid = target.version === "1.20.1" ? java1201PropertyDomains(actualName.slice(10))
          : Object.hasOwn(states, id) ? states[id] : undefined;
      }
      for (const [key, value] of Object.entries(properties)) {
        if (valid === undefined || Object.hasOwn(valid, key) && valid[key]!.includes(value)) selected.properties[key] = value;
      }
      if (selected.name.startsWith("minecraft:") && target.version === "1.13" && id.endsWith("_wall")) {
        for (const direction of ["north", "east", "south", "west"]) {
          if (selected.properties[direction] !== undefined) selected.properties[direction] = selected.properties[direction] === "none" ? "false" : "true";
        }
      }
      if (selected.name.startsWith("minecraft:") && id.endsWith("_leaves") &&
          targetIndex > targets.findIndex(release => release.version === "1.19")) delete selected.properties.waterlogged;
      entry = { state: blockState(actualName, selected.properties), replaced: replacement !== undefined };
      if (entry.replaced) replaced[blockState(name, stateParts(block.state).properties).replace(/^minecraft:/, "")] = entry.state;
      converted.set(block.state, entry);
    }
    return entry.replaced
      ? { x: block.x, y: block.y, z: block.z, state: entry.state }
      : { ...block, state: entry.state };
  });
  const entityLoss = output.filter((block, i) => blocks[i].entity !== undefined && block.entity === undefined).length;
  return { blocks: output, replaced, warnings: entityLoss ? [`替换方块时省略了 ${entityLoss} 个原方块实体的附属数据。`] : [] };
}

/** Convert Studio states to the same Java target used by schematic and Litematica exports. */
export function prepareJava1201Export(blocks: readonly SceneBlock[]) {
  return convertJava(resolveNoteInstruments(blocks), targets.find(row => row.version === "1.20.1")!);
}

function javaFunction(document: SchematicDocument, blocks: readonly SceneBlock[], clearVolume: boolean): BlueprintExportResult {
  const statements = [
    "# Archivox • Minecraft Java 1.21.1+",
    "# Invoke once at the desired minimum X/Y/Z corner in an empty plot.",
    clearVolume ? "# Clears the complete plot volume before placing blocks. Minecraft physics apply."
      : "# Sparse export preserves existing blocks at omitted positions. Minecraft physics apply.",
  ];
  let commands = 0;
  const add = (statement: string) => {
    if (++commands > 65_536) throw new Error("This scene needs more than 65,536 commands. Export JSON or simplify material runs.");
    statements.push(statement);
  };
  if (clearVolume) {
    const { width, height, length } = document.size;
    for (let x = 0; x < width; x += 128) for (let z = 0; z < length; z += 128) {
      const xx = Math.min(x + 127, width - 1);
      const zz = Math.min(z + 127, length - 1);
      const stride = Math.floor(32_768 / ((xx - x + 1) * (zz - z + 1)));
      for (let y = 0; y < height; y += stride) {
        add(`fill ~${x} ~${y} ~${z} ~${xx} ~${Math.min(y + stride - 1, height - 1)} ~${zz} minecraft:air`);
      }
    }
  }
  const ordered = blocks.map(block => {
    const { name, properties } = sourceState(block.state);
    const postponePlacement = /^(?:minecraft:)?water$/.test(block.state);
    return { ...block, state: blockState(name, properties), postponePlacement };
  }).sort((a, b) => Number(a.postponePlacement) - Number(b.postponePlacement) || a.y - b.y || a.z - b.z || a.x - b.x);
  for (let i = 0; i < ordered.length; i++) {
    const { x, y, z, state } = ordered[i]!;
    let endX = x;
    if (ordered.length > 50_000) {
      for (let next = ordered[i + 1]; next?.x === endX + 1 && next.y === y && next.z === z && next.state === state; next = ordered[i + 1]) {
        endX = next.x;
        i++;
      }
    }
    const from = `~${x} ~${y} ~${z}`;
    add(endX === x ? `setblock ${from} ${state}` : `fill ${from} ~${endX} ~${y} ~${z} ${state}`);
  }
  const warnings = crossFormatWarnings(document);
  if (blocks.some(block => block.entity)) warnings.push("函数没有写入方块实体附属数据。");
  if (document.offset.some(Boolean)) warnings.push("函数使用工程坐标，未写入原蓝图的额外偏移。");
  if (ordered.some(block => !block.state.startsWith("minecraft:"))) warnings.push("函数包含模组方块，需要安装对应模组。");
  return { bytes: checkExchangeBytes(new TextEncoder().encode(statements.join("\n") + "\n")), warnings,
    command: "/execute positioned <x> <y> <z> run function <namespace>:<name>" };
}

async function javaSchematic(document: SchematicDocument, blocks: readonly SceneBlock[], target: Target, title: string) {
  const metadata = { Name: title, Author: "Archivox", Date: BigInt(Date.now()) };
  const bytes = await encodeSchematic({ ...document, original: { Schematic: { Metadata: metadata, Offset: new Int32Array(document.offset) } } }, blocks);
  if (target.sponge === 3) return bytes;
  const v3 = nbtCompound((await readJavaNbt(bytes)).Schematic, "Schematic");
  const container = nbtCompound(v3.Blocks, "Blocks");
  const palette = nbtCompound(container.Palette, "Palette");
  const entities = compoundList(nbtList(container.BlockEntities ?? [], "BlockEntities").map(value => {
    const { Id, Pos, Data } = nbtCompound(value, "BlockEntity");
    return { ...(Data === undefined ? {} : nbtCompound(Data, "Data")), Id, Pos };
  }));
  return writeJavaNbt({
    Version: new Int32(target.sponge),
    ...(target.sponge === 1 ? {} : { DataVersion: new Int32(target.dataVersion) }),
    Metadata: metadata, Width: v3.Width, Height: v3.Height, Length: v3.Length,
    Offset: v3.Offset ?? new Int32Array(3), Palette: palette,
    PaletteMax: new Int32(Object.keys(palette).length), BlockData: container.Data,
    [target.sponge === 1 ? "TileEntities" : "BlockEntities"]: entities,
  }, false, undefined, "Schematic");
}

export async function encodeAgentExport(format: Exclude<AgentExportFormat, "nbt">, document: SchematicDocument, input: readonly SceneBlock[], options: ExportOptions)
: Promise<BlueprintExportResult & { size?: Vector; offset?: Vector; replaced?: Record<string, string>; structures?: readonly string[]; version?: string }> {
  const states = format === "json" || format === "mcfunction" ? validatedBlocks(document, input) : validatedPlotBlocks(document, input);
  const blocks = input.filter(block => !air.has(states.get(block.state)!.name));
  if (format === "json") return encodeGenMc(document, blocks, { title: options.title }, { revision: options.revision, spawn: options.spawn });
  const resolved = resolveNoteInstruments(blocks);
  if (format === "mcfunction") return javaFunction(document, resolved, options.clearVolume === true);
  const keepOffset = format === "schem" || (format === "litematic" && options.preserveLitematicaOffset === true);
  const cropped = narrowBounds(document, resolved, keepOffset);
  validatedBlocks(cropped.document, cropped.blocks);
  if (format === "mcpack" || format === "mcstructure") {
    return encodeSmallBedrock(format, cropped.document, cropped.blocks, options.title, agentExportName(options.title));
  }
  const target = targets.find(row => row.version === (options.version ?? "1.20.1"));
  if (!target) throw new Error("Unknown Java export version.");
  const converted = convertJava(cropped.blocks, target);
  const javaDoc = { ...cropped.document, dataVersion: target.dataVersion };
  const extra = { version: target.version, replaced: converted.replaced };
  const warnings = converted.warnings;
  if (format === "schem") {
    const bytes = await javaSchematic(javaDoc, converted.blocks, target, options.title);
    return { bytes, warnings, ...extra };
  }
  const litematica = await encodeLitematica(javaDoc, converted.blocks, { title: options.title, litematicaVersion: target.litematica });
  return { ...litematica, warnings: [...warnings, ...litematica.warnings], ...extra, ...(keepOffset && { offset: javaDoc.offset }) };
}
