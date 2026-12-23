import { agentExportFormats, agentExportName, encodeAgentExport, type AgentExportFormat } from "../../../packages/schematic/src/agent-export.ts";
import type { SchematicDocument } from "../../../packages/schematic/src/index.ts";
import { JAVA_1201_DATA_VERSION, MAX_EXCHANGE_CELLS } from "@voxel-studio/schematic/nbt";
import type { StoredSourceFormat } from "../../../packages/project-file/src/sourceFormat.ts";
import { encodeTo, type EncodingPlan } from "../../../packages/schematic/src/preflight.ts";
import { blueprintMetadata, planBlueprint, type BlueprintExportFormat } from "../../../packages/schematic/src/exchange.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import type { Size } from "./scene.ts";
import { captureToolScene, readForTool, sceneToolBudget } from "./sceneToolRead.ts";

type ExportProject = { id?: string; source?: Uint8Array; sourceFormat?: StoredSourceFormat; title: string; size: Size; generation: number; history: SceneHistory; document?: SchematicDocument; worldOrigin?: SchematicDocument["offset"];
  inspection?: InspectionSettings };

export async function exportAgentBlueprint(project: ExportProject, args: Record<string, unknown>, verify: () => void,
  download: (kind: BlueprintExportFormat, bytes: Uint8Array, name: string) => Promise<boolean>,
  publish?: (plan: EncodingPlan, filename: string) => Promise<boolean>, signal?: AbortSignal) {
  if (!agentExportFormats.includes(args.format as AgentExportFormat)) throw new TypeError("Unknown export format.");
  const format = args.format as AgentExportFormat;
  const query = captureToolScene(project.history, "agent-export", project.generation);
  const doc: SchematicDocument = { offset: project.worldOrigin ?? [0, 0, 0], dataVersion: JAVA_1201_DATA_VERSION, blocks: [], warnings: [],
    ...project.document, size: project.size, parts: project.history.parts() };
  const name = agentExportName(project.title);
  const filename = `${name}.${format}`;
  const java = format === "schem" || format === "litematic";
  const legacyVersion = java && args.version !== undefined && args.version !== "1.20.1";
  if (format !== "json" && format !== "mcfunction" && !legacyVersion) {
    const metadata = project.source && await blueprintMetadata(project.sourceFormat ?? "schem", project.source, signal);
    const revision = project.generation;
    const source = { ...doc, ...metadata, parts: doc.parts, size: project.size, title: project.title, root: query, revision,
      fingerprint: (project.id ?? project.title) + "@" + revision, currentRevision() { signal?.throwIfAborted(); verify(); return project.generation; } };
    if (java && args.version === "1.20.1" && source.dataVersion !== JAVA_1201_DATA_VERSION) {
      throw Object.assign(new Error("LOSSY · Changing the source Java data version requires conversion."), { code: "LOSSY" });
    }
    const plan = await planBlueprint(format, source, { box: args.box as "declared" | "tight" | undefined,
      air: args.clearVolume === true ? "clear" : "skip" });
    verify();
    let downloaded;
    if (args.download) {
      if (publish) downloaded = await publish(plan, filename);
      else {
        // Compatibility for byte-only callers. Studio supplies the transactional publisher.
        if (plan.outputBytes > 32 * 1024 ** 2) throw new Error("STREAMING_REQUIRED");
        const bytes = new Uint8Array(plan.outputBytes);
        let offset = 0;
        await encodeTo(plan, source, { async write(chunk) { bytes.set(chunk, offset); offset += chunk.length; },
          async finish() {}, async abort() {} }, signal);
        verify();
        downloaded = await download(format, bytes, name);
      }
    }
    const { width, height, length } = plan.document.size;
    return { filename, format, revision, bytes: plan.outputBytes, sha256: plan.sha256, offset: plan.document.offset,
      warnings: plan.warnings, ...(plan.command && { command: plan.command }), downloaded,
      ...(java && (source.dataVersion === JAVA_1201_DATA_VERSION ? { version: "1.20.1" } : { dataVersion: source.dataVersion })),
      ...(format.startsWith("mc") && { edition: "bedrock", size: [width, height, length],
        structures: plan.pieces.map(piece => piece.name) }) };
  }
  if (legacyVersion && (doc.parts?.length || project.source || args.clearVolume || args.box === "declared")) {
    throw Object.assign(new Error("LOSSY · Legacy Java exports support only a tight block selection."), { code: "LOSSY" });
  }
  const blocks = readForTool(query, null, sceneToolBudget(`project.export (${format})`, { maxBlocks: MAX_EXCHANGE_CELLS }));
  const result = await encodeAgentExport(format, doc, blocks, {
    title: project.title, revision: project.generation,
    version: typeof args.version === "string" ? args.version : undefined, clearVolume: args.clearVolume === true,
    spawn: project.inspection?.spawn, preserveLitematicaOffset: true,
  });
  if (legacyVersion && Object.keys(result.replaced ?? {}).length) {
    throw Object.assign(new Error("LOSSY · Java version conversion requires block substitutions."), { code: "LOSSY" });
  }
  verify();
  const downloaded = args.download ? await download(format, result.bytes, name) : undefined;
  return { filename, format, revision: project.generation, bytes: result.bytes.length, warnings: result.warnings, downloaded,
    ...(result.version ? { version: result.version } : {}),
    ...(result.offset && { offset: result.offset }),
    ...(result.replaced ? { replaced: result.replaced } : {}),
    ...(result.size ? { edition: "bedrock", size: result.size } : {}),
    ...(result.command ? { command: result.command, structures: result.structures } : {}),
    ...(format === "json" || format === "mcfunction" ? { clearVolume: args.clearVolume === true, text: new TextDecoder().decode(result.bytes) } : {}),
  };
}
