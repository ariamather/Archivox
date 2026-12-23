import type { ByteSource } from "../../../packages/project-file/src/v6Container.ts";
import { SceneHistory, type ScenePageRoot } from "../../../packages/core/src/index.ts";
import type { SchematicDocument } from "../../../packages/schematic/src/index.ts";
import type { BlueprintImportFormat } from "../../../packages/schematic/src/exchange.ts";
import { cabin, demoSize } from "./scene.ts";
import type { ProjectRecordCreateInput } from "./projectStore/edits.ts";

type FreshTarget = Readonly<{ projectId: string; opId: string; updated: number }>;

export function blueprintProjectInput(target: FreshTarget, format: BlueprintImportFormat, name: string,
  document: SchematicDocument, original: Uint8Array | ByteSource, signal?: AbortSignal, root?: ScenePageRoot): Extract<ProjectRecordCreateInput, { kind: "scene" }> {
  const { projectId, opId, updated } = target;
  const sourceFormat = format === "schem" || format === "json" ? undefined : format;
  const title = document.title || name.slice(0, name.lastIndexOf(".")) || "导入的建筑";
  return { kind: "scene", projectId, opId, origin: "user", signal,
    summary: { title, size: document.size, updated, ...(sourceFormat && { sourceFormat }), expandable: true },
    history: new SceneHistory(root ?? document.blocks, document.parts), worldOrigin: document.offset,
    openAttachments: () => ({ originals: [{ id: "source", primary: true, format: sourceFormat, bytes: original }] }),
  };
}

export function desktopCabinInput({ projectId, opId, updated }: FreshTarget, signal?: AbortSignal) {
  return { kind: "scene", projectId, opId, origin: "user", signal,
    summary: { title: "云杉小屋", size: demoSize, updated }, history: new SceneHistory(cabin()),
  } as const;
}
