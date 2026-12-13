import { agentExportFormats, agentExportName, encodeAgentExport, type AgentExportFormat } from "../../../packages/schematic/src/agent-export.ts";
import type { SchematicDocument } from "../../../packages/schematic/src/index.ts";
import { JAVA_1201_DATA_VERSION } from "../../../packages/schematic/src/exchange-common.ts";
import type { BlueprintExportFormat } from "../../../packages/schematic/src/exchange.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import type { Size } from "./scene.ts";

type ExportProject = { title: string; size: Size; generation: number; history: SceneHistory; document?: SchematicDocument;
  inspection?: InspectionSettings };

export async function exportAgentBlueprint(project: ExportProject, args: Record<string, unknown>, verify: () => void,
  download: (kind: BlueprintExportFormat, bytes: Uint8Array, name: string) => Promise<boolean>) {
  if (!agentExportFormats.includes(args.format as AgentExportFormat)) throw new TypeError("Unknown export format.");
  const format = args.format as AgentExportFormat;
  const blocks = project.history.blocks();
  const doc: SchematicDocument = { offset: [0, 0, 0], dataVersion: JAVA_1201_DATA_VERSION, blocks: [], warnings: [],
    ...project.document, size: project.size, parts: project.history.parts() };
  const result = await encodeAgentExport(format, doc, blocks, {
    title: project.title, revision: project.generation,
    version: typeof args.version === "string" ? args.version : undefined, clearVolume: args.clearVolume === true,
    spawn: project.inspection?.spawn,
  });
  verify();
  const name = agentExportName(project.title);
  const downloaded = args.download ? await download(format, result.bytes, name) : undefined;
  const filename = `${name}.${format}`;
  return { filename, format, revision: project.generation, bytes: result.bytes.length, warnings: result.warnings, downloaded,
    ...(result.version ? { version: result.version } : {}),
    ...(result.replaced ? { replaced: result.replaced } : {}),
    ...(result.size ? { edition: "bedrock", size: result.size } : {}),
    ...(result.command ? { command: result.command, structures: result.structures } : {}),
    ...(format === "json" || format === "mcfunction" ? { clearVolume: args.clearVolume === true, text: new TextDecoder().decode(result.bytes) } : {}),
  };
}
