import { decodeFrom, preflight, type Input, type Metadata, type PinnedSource, type PlacementMode, type TargetProfile } from "./preflight.ts";
import { MiB } from "./nbtStream.ts";
import type { SceneBlock } from "../../core/src/index.ts";
import { decodeSchematic, encodeSchematic, type SchematicDocument } from "./sponge.ts";
import type { BlueprintExportOptions, BlueprintExportResult } from "./exchange-common.ts";

export type { BlueprintExportOptions, BlueprintExportResult } from "./exchange-common.ts";
export const blueprintImportFormats = ["schem", "litematic", "nbt", "schematic", "json"] as const;
export type BlueprintImportFormat = typeof blueprintImportFormats[number];
export type BlueprintExportFormat = "schem" | "litematic" | "nbt" | "blueprint" | "mcfunction" | "mcstructure" | "mcpack" | "json";

export async function decodeBlueprint(format: BlueprintImportFormat, bytes: Uint8Array): Promise<SchematicDocument> {
  switch (format) {
    case "schem": return decodeSchematic(bytes);
    case "litematic": return (await import("./litematica.ts")).decodeLitematica(bytes);
    case "nbt": return (await import("./java-structure.ts")).decodeJavaStructure(bytes);
    case "schematic": return (await import("./mcedit.ts")).decodeMcEdit(bytes);
    case "json": return (await import("./genmc.ts")).decodeGenMc(bytes);
    default: throw new Error("未知的建筑导入格式。");
  }
}

export async function encodeBlueprint(
  format: BlueprintExportFormat,
  document: SchematicDocument,
  blocks: readonly SceneBlock[],
  options: BlueprintExportOptions = {},
): Promise<BlueprintExportResult> {
  switch (format) {
    case "schem": return { bytes: await encodeSchematic(document, blocks), warnings: [] };
    case "litematic": return (await import("./litematica.ts")).encodeLitematica(document, blocks, options);
    case "nbt": return (await import("./java-structure.ts")).encodeJavaStructure(document, blocks, options);
    case "blueprint": return (await import("./structurize.ts")).encodeStructurize(document, blocks, options);
    case "mcfunction": return (await import("./mcfunction.ts")).encodeMcFunction(document, blocks, options);
    case "mcstructure":
    case "mcpack": return (await import("./bedrock.ts")).encodeBedrock(format, document, blocks, options);
    case "json": return (await import("./genmc.ts")).encodeGenMc(document, blocks, options);
    default: throw new Error("未知的建筑导出格式。");
  }
}

/** Extended formats stay closed until both streaming directions have real load evidence. */
export const blueprintProfile: TargetProfile = Object.freeze({
  tier: "regular", streaming: true, maxResidentBytes: 256 * MiB, maxOutputBytes: 256 * MiB,
});

export function blueprintInput(bytes: Uint8Array): Input {
  return { length: BigInt(bytes.length), async read(offset, length) {
    return bytes.subarray(Number(offset), Number(offset) + length);
  } };
}

/** Rehydrate typed original tags without retaining a second copy of the scene. */
export async function blueprintMetadata(format: BlueprintImportFormat, input: Input | Uint8Array,
  signal?: AbortSignal): Promise<Metadata> {
  const { pages, verify, warnings, ...metadata } = await decodeFrom(format,
    input instanceof Uint8Array ? blueprintInput(input) : input, blueprintProfile, signal);
  for await (const _page of pages) { /* validate through the trailer */ }
  verify();
  return { ...metadata, original: metadata.original ?? {} };
}

export async function planBlueprint(format: BlueprintExportFormat, source: PinnedSource,
  options: Partial<PlacementMode> = {}) {
  const { box = source.original || source.regions ? "declared" : "tight", air = "skip", fidelity = "strict" } = options;
  const result = await preflight(format, source, { box, air, fidelity }, blueprintProfile);
  if (result.ok) return result.plan;
  const { code, metric, actual, limit, at, suggestion } = result.error;
  const location = at ? [at.x, at.y, at.z].join(", ") : source.fingerprint;
  throw Object.assign(new Error(`${code} (${format}, ${location}): ${metric} = ${actual}, limit ${limit}. ${suggestion}`), result.error);
}

export function blueprintFileLimit(format: string) {
  return (format === "mcpack" ? 256 : format === "schem" || format === "litematic" ? 128 : 32) * MiB;
}
