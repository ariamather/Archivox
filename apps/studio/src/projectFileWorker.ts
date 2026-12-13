import { historyExportIssue, type HistoryExportIssue } from "../../../packages/project-file/src/historyExportOffer.ts";
import { measureProjectedPortability, type Verification } from "./project/capacity.ts";
import type { SceneBlock } from "../../../packages/core/src/index";
import { decodeProjectFile, encodeProjectFile,
  type PortableProject, type StoredSourceFormat } from "../../../packages/project-file/src/index.ts";
import {
  decodeBlueprint, encodeBlueprint, type BlueprintExportFormat, type BlueprintExportOptions,
  type BlueprintExportResult, type BlueprintImportFormat,
} from "../../../packages/schematic/src/exchange.ts";
import { encodeSchematic, type SchematicDocument } from "../../../packages/schematic/src/index.ts";
import type { Stamp } from "../../../packages/world-save/src/index.ts";

export type FileTask =
  | { kind: "preflight"; project: PortableProject; mode: "full" | "current" }
  | { kind: "decode"; bytes: Uint8Array }
  | { kind: "encode"; project: PortableProject }
  | { kind: "prepare-project-export"; project: PortableProject; stored?: boolean }
  | { kind: "encode-current-project" }
  | { kind: "encode-world"; title: string; blocks: readonly SceneBlock[]; front: Stamp["front"] }
  | { kind: "decode-blueprint"; format: BlueprintImportFormat; bytes: Uint8Array; canonical?: boolean }
  | {
    kind: "encode-blueprint";
    format: BlueprintExportFormat;
    document: Omit<SchematicDocument, "blocks" | "original">;
    blocks: readonly SceneBlock[];
    options?: BlueprintExportOptions;
    source?: { format: StoredSourceFormat; bytes: Uint8Array };
  };

export type FileReply =
  | { kind: "preflight"; verification: Verification }
  | { kind: "decode"; project: PortableProject }
  | { kind: "encode"; bytes: Uint8Array }
  | { kind: "encode-world"; bytes: Uint8Array; warnings: string[]; command?: string }
  | HistoryExportIssue
  | { kind: "decode-blueprint"; document: SchematicDocument; canonicalSource?: Uint8Array }
  | ({ kind: "encode-blueprint" } & BlueprintExportResult)
  | { kind: "error"; message: string };

let pendingExport: PortableProject | undefined;

self.onmessage = async ({ data }: MessageEvent<FileTask>) => {
  try {
    switch (data.kind) {
      case "preflight":
        self.postMessage({ kind: "preflight", verification: measureProjectedPortability(data.project, data.mode) } satisfies FileReply);
        break;
      case "encode-world": {
        const { createZipSink, writeFlatWorld } = await import("../../../packages/world-save/src/index.ts");
        const { prepareJava1201Export } = await import("../../../packages/schematic/src/agent-export.ts");
        const converted = prepareJava1201Export(data.blocks);
        const chunks: Uint8Array[] = [];
        let size = 0;
        const sink = createZipSink("Archivox", chunk => {
          size += chunk.byteLength;
          if (size > 128 * 1024 * 1024) throw new Error("世界存档超过 128 MiB。");
          chunks.push(chunk);
        });
        await writeFlatWorld({ levelName: data.title, seed: 0n, preset: "raised63" },
          [{ id: data.title, blocks: converted.blocks, front: data.front }], sink);
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
        const warnings = [...converted.warnings];
        if (Object.keys(converted.replaced).length) warnings.push("已替换 Java 1.20.1 不支持的方块。");
        self.postMessage({ kind: "encode-world", bytes, warnings } satisfies FileReply, { transfer: [bytes.buffer] });
        break;
      }
      case "decode": {
        const project = decodeProjectFile(data.bytes);
        self.postMessage({ kind: "decode", project } satisfies FileReply);
        break;
      }
      case "encode":
      case "prepare-project-export": {
        pendingExport = undefined;
        const bytes = encodeProjectFile(data.project);
        self.postMessage({ kind: "encode", bytes } satisfies FileReply, { transfer: [bytes.buffer as ArrayBuffer] });
        break;
      }
      case "encode-current-project": {
        const project = pendingExport;
        pendingExport = undefined;
        if (!project) throw new Error("导出确认已失效，请重新导出。");
        const bytes = encodeProjectFile(project, "current");
        self.postMessage({ kind: "encode", bytes } satisfies FileReply, { transfer: [bytes.buffer as ArrayBuffer] });
        break;
      }
      case "decode-blueprint": {
        const { original, ...document } = await decodeBlueprint(data.format, data.bytes);
        // The original is kept as bytes. A structured clone would lose the
        // types of NBT primitive wrappers relied on by Sponge v3.
        const canonicalSource = data.canonical === false ? undefined : document.sourceSpongeVersion === 3
          ? data.bytes
          : await encodeSchematic({ ...document, original }, document.blocks);
        self.postMessage(
          { kind: "decode-blueprint", document, canonicalSource } satisfies FileReply,
          { transfer: canonicalSource ? [canonicalSource.buffer as ArrayBuffer] : [] },
        );
        break;
      }
      case "encode-blueprint": {
        const { original, regions } = data.source ? await decodeBlueprint(data.source.format, data.source.bytes) : {};
        const result = await encodeBlueprint(data.format, {
          ...data.document,
          blocks: [],
          original,
          regions: regions ?? data.document.regions,
        }, data.blocks, data.options);
        self.postMessage(
          { kind: "encode-blueprint", ...result } satisfies FileReply,
          { transfer: [result.bytes.buffer as ArrayBuffer] },
        );
        break;
      }
      default:
        throw new Error("未知的建筑文件任务。");
    }
  } catch (error) {
    const full = data.kind === "prepare-project-export" ? data : undefined;
    const issue = historyExportIssue(error, full?.stored ? () => measureProjectedPortability(full.project, "current").fits : undefined);
    if (issue) pendingExport = full?.project;
    const detail = error instanceof Error ? error.message : String(error);
    const message = data.kind === "encode-current-project" ? `无法仅导出当前建筑。${detail}` : detail;
    self.postMessage(issue ?? { kind: "error", message } satisfies FileReply);
  }
};
