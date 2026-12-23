export { pinnedBuildSnapshot } from "./confirmedPresentation.ts";
import type { SceneQueryHandle } from "../../../../packages/core/src/index";
import { buildProjectBounds } from "../../../../packages/agent-tools/src/build-edit";
import type { BuildBlockCatalog } from "../../../../packages/agent-tools/src/build-operations";
import type { useEditorState } from "../editor/useEditorState";
import type { Project } from "../project/useProjectSession";
import type { ConfirmedProjectScene } from "../projectWriteSet.ts";
import { structureViewData } from "../agentStructure";
import { emptyBuildScope, type BuildContext } from "../buildContext";
import type { RequestList } from "./useAgentInbox";
import { isStructureDialog } from "./commands/guards";
import { readForTool, sceneToolBudget } from "../sceneToolRead.ts";
import type { SceneBlock } from "../../../../packages/core/src/index.ts";

export type EditorState = ReturnType<typeof useEditorState>;
export type AgentEditor = Pick<EditorState, "agent" | "parts" | "view" | "viewport" | "toolsDisabled"> & {
  selection: Pick<EditorState["selection"], "selected" | "sharedSelection" | "agentRange" | "mask" | "rangeKey" | "currentBuildSelection">;
  actions: Pick<EditorState["actions"], "changeView" | "setSide" | "setClip" | "setCut">;
  circuit: Pick<EditorState["circuit"], "command">;
};
export type LiveBuildContext = BuildContext & { query: SceneQueryHandle; live: boolean; finished: boolean };
export type ConfirmedBuildContext = LiveBuildContext & { projectScene: ConfirmedProjectScene; selectionRevision: number };

export function requestContext(requests: RequestList) {
  return { requests: requests.pending, requestTotal: requests.total, pendingRequestTotal: requests.pendingTotal,
    live: requests.inbox?.live ?? false, finished: requests.inbox?.finished ?? false };
}

export function buildView(editor: AgentEditor, showDetails: boolean, dialog: string | undefined): BuildContext["view"] {
  const { mode, layer, clip, cut, brush, tool, side, structureView } = editor.view;
  const { hidden, isolated, agentIsolated } = editor.parts;
  return { ...structureViewData(structureView), mode,
    maxLayer: mode === "plan" ? layer : structureView.maxLayer ?? (clip ? cut?.max.y ?? layer : null),
    block: brush, tool: structureView.marking ?? tool, grid: structureView.grid ?? mode === "plan",
    blocksOpen: showDetails && side === "materials", buildOpen: showDetails && side === "structure",
    section: clip && cut ? { from: cut.min, to: cut.max } : null,
    hidden: hidden.map(id => id.startsWith("voxel-part:") ? "part:" + id.slice("voxel-part:".length) : "component:" + id)
      .concat([isolated, ...agentIsolated].filter(id => id !== undefined).map(id => "onlypart:" + id.replace(/^voxel-part:/u, ""))),
    dialog: isStructureDialog(dialog) ? dialog : "none",
  };
}

export function buildSnapshot(project: Project, editor: AgentEditor, view: BuildContext["view"], blockCatalog: BuildBlockCatalog | undefined,
  scope: typeof emptyBuildScope, requests: RequestList): LiveBuildContext {
  const { id: projectId, title, generation: revision, history, size, expandable } = project;
  const { query } = history;
  let blocks: readonly SceneBlock[];
  const context: LiveBuildContext = { ...scope, projectId, title, revision, size, expandable: scope.unitScope ? false : expandable,
    query, get blocks() { return blocks ??= readForTool(query, null, sceneToolBudget("Studio build snapshot")); },
    projectBounds: buildProjectBounds(size), templateDataVersion: project.document?.dataVersion,
    blockCatalog, parts: editor.parts.all, view, sharedSelection: editor.selection.sharedSelection,
    timeline: { position: history.version, latestPosition: history.latestVersion }, ...requestContext(requests),
  };
  // Worker requests supply scoped blocks. The borrowed query and compatibility getter stay in Studio.
  return Object.defineProperties(context, { query: { enumerable: false }, blocks: { enumerable: false } });
}
