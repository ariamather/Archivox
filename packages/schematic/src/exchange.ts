import type { SceneBlock } from "../../core/src/index.ts";
import { decodeSchematic, encodeSchematic, type SchematicDocument } from "./index.ts";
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
