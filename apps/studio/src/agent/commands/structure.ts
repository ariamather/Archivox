import { integerInRange } from "../../../../../packages/core/src/workflowNumbers";
import { parseBlockState } from "../../../../../packages/mod-resources/src/blockstates";
import { inboxToolError } from "../../agentInbox";
import { readManualComponents, readStructureBox, readStructureCamera, readStructureSelection, structurePartVisibility,
  structureViewData, type AgentStructureView, type StructureMarkTool, type StructureTool } from "../../agentStructure";
import { readBuildContextTool, withBuildContext } from "../../buildContext";
import type { AgentEditor, ConfirmedBuildContext } from "../buildSnapshot";
import type { AgentBuildBinding } from "../useAgentScope";
import { isStructureDialog, matchesBuildGuards } from "./guards";
import { SceneOverlay } from "../../../../../packages/core/src/index";
import { saveProjectPatch } from "../../storage";
import type { OperationContext } from "../../agentOperations";

export type AgentPanels = {
  dialog?: string;
  showDetails: boolean;
  setShowDetails: (show: boolean) => void;
  presentDialog: (dialog: "new" | "export" | "help") => void;
  dismissDialog: () => void;
};

type StructureEditor = {
  actions: Pick<AgentEditor["actions"], "setSide" | "setCut" | "setClip">;
  agent: AgentEditor["agent"];
  parts: Pick<AgentEditor["parts"], "all">;
  view: Pick<AgentEditor["view"], "side" | "structureView">;
};

function readViewChange(args: Record<string, unknown>, plot: ConfirmedBuildContext["projectBounds"], parts: AgentEditor["parts"]["all"]) {
  const camera = readStructureCamera(args, plot);
  const section = args.clearSection === true ? null : args.section === undefined ? undefined : readStructureBox(args.section, plot, "section");
  const visibility = args.hidden === undefined ? undefined : structurePartVisibility(args.hidden, parts);
  const maxLayer = args.maxLayer as number | undefined;
  if (maxLayer !== undefined && !integerInRange(maxLayer, 0, plot.max.y)) throw new RangeError("The visible layer must be inside the project.");
  const marking = args.tool as StructureMarkTool | undefined;
  const activeBlock = typeof args.block === "string" ? args.block.includes(":") ? args.block : "minecraft:" + args.block : undefined;
  if (activeBlock && !parseBlockState(activeBlock)) throw new TypeError("Invalid active block.");
  const dialog: "none" | "new" | "export" | "help" | undefined = args.dialog === "none" || isStructureDialog(args.dialog) ? args.dialog : undefined;
  const use3d = Boolean(camera.camera || camera.focus !== undefined || camera.pose !== undefined || camera.fit === true ||
    camera.fov !== undefined || camera.lighting !== undefined || marking || maxLayer !== undefined || section !== undefined);
  return { camera, maxLayer, marking, activeBlock, section, visibility, dialog, use3d };
}

function showStructurePanel(args: Record<string, unknown>, editor: StructureEditor, panels: AgentPanels) {
  const { side } = editor.view;
  if (args.blocksOpen === true || args.buildOpen === true) {
    panels.setShowDetails(true);
    editor.actions.setSide(args.buildOpen === true ? "structure" : "materials");
  } else if (side === "materials" && args.blocksOpen === false || side === "structure" && args.buildOpen === false) {
    panels.setShowDetails(false);
  }
}

function setStructureView(context: ConfirmedBuildContext, args: Record<string, unknown>, editor: StructureEditor, panels: AgentPanels) {
  const { camera, maxLayer, marking, activeBlock, section, visibility, dialog, use3d } =
    readViewChange(args, context.projectBounds, editor.parts.all);
  const { agent, actions } = editor;
  const command = { id: crypto.randomUUID(), ...camera, marking, grid: args.grid as boolean | undefined,
    brushSize: args.brushSize as number | undefined, brushSpace: args.brushSpace as boolean | undefined };
  const controls = Object.fromEntries(Object.entries({ ...command, id: undefined, fit: undefined, maxLayer, blocksOpen: args.blocksOpen,
    buildOpen: args.buildOpen, showPreview: args.showPreview }).filter(([, value]) => value !== undefined));
  const nextView = { ...editor.view.structureView, ...controls } as AgentStructureView;
  agent.setStructureView(nextView);
  agent.setAgentViewCommand(command);
  if (marking) agent.setTool(marking === "orbit" ? "inspect" : marking === "block" ? "place" : "select");
  if (activeBlock) agent.setBrush(activeBlock);
  if (section !== undefined) { actions.setCut(section ?? undefined); actions.setClip(Boolean(section)); }
  if (visibility) {
    agent.setHidden(visibility.hidden);
    agent.setIsolated(visibility.isolated[0]);
    agent.setAgentIsolated(visibility.isolated.slice(1));
  }
  showStructurePanel(args, editor, panels);
  if (dialog === "none") panels.dismissDialog();
  else if (dialog) panels.presentDialog(dialog);
  if (use3d) agent.setView("3d");
  return readBuildContextTool("scene_state", {}, withBuildContext(context, {
    view: { ...context.view, ...structureViewData(nextView), ...(use3d ? { mode: "3d" as const } : {}),
      ...(marking ? { tool: marking } : {}), ...(activeBlock ? { block: activeBlock } : {}),
      ...(dialog && { dialog }), ...(section === undefined ? {} : { section: section ? { from: section.min, to: section.max } : null }),
      ...(visibility ? { hidden: args.hidden as string[] } : {}) },
  }));
}

async function setStructureComponents(build: AgentBuildBinding, context: ConfirmedBuildContext, components: unknown, editor: StructureEditor,
  keyed?: OperationContext) {
  const { count, changes } = readManualComponents(components, context.projectBounds, context.parts ?? []);
  const operation = build.handle.beginOperation("正在保存结构部件", { saving: true });
  try {
    const stage: Parameters<typeof operation.commitEdit>[0] = history => history.stageEdit({ partChanges: changes,
      meta: { label: "更新结构部件", author: "agent", time: Date.now() } });
    if (keyed) {
      const { head, history } = context.projectScene;
      const patch = stage(new SceneOverlay(history));
      const data = { ...readBuildContextTool("scene_state", {}, context), revision: head.generation + Number(!!patch), components: count };
      const saved = await saveProjectPatch({ head, patch, opId: keyed.key, projectScene: context.projectScene,
        verifyCurrent: () => { operation.verify(); build.verifyBuild(context); },
        agentOperation: { digest: keyed.digest, receipt: { ...keyed.receipt, status: "committed", scope: "durable" }, result: data } });
      if (patch) await operation.refresh({ head: saved.head, receipt: saved.receipt, patch });
      operation.verify();
      const live = build.readBuild(true);
      editor.agent.pruneParts(new Set(live.parts?.map(part => part.id)));
      return data;
    }
    const committed = await operation.commitEdit(stage);
    operation.verify();
    const current = build.readBuild(true);
    if (committed) {
      const { head, project: { history } } = committed;
      if (current.revision !== head.generation) throw new Error("工程已更新，请重新读取。");
      editor.agent.pruneParts(new Set(history.parts().map(part => part.id)));
    }
    return { ...readBuildContextTool("scene_state", {}, current), components: count };
  } finally { operation.release(); }
}

export async function runStructureCommand(build: AgentBuildBinding, name: StructureTool, args: Record<string, unknown>,
  editor: StructureEditor, panels: AgentPanels, scope: { advance: () => void; currentScope: () => { contextRevision: number } },
  keyed?: OperationContext) {
  const context = build.readBuild();
  if (!matchesBuildGuards(args, context)) {
    return inboxToolError("stale_context", "Read fresh state and context before changing the structure.");
  }
  if (context.finished && name !== "construction.set_view") {
    return inboxToolError("collaboration_finished", "Wait for a new request before editing the build.");
  }
  if (name === "construction.set_components") return setStructureComponents(build, context, args.components, editor, keyed);
  if (name === "construction.set_selection") {
    if (context.writeRange) return inboxToolError("restricted_selection", "Only the user can change a locked selection.");
    const box = readStructureSelection(args, context.projectBounds);
    editor.agent.selectForAgent(box);
    scope.advance();
    return readBuildContextTool("scene_state", {}, withBuildContext(context,
      { sharedSelection: box, contextRevision: scope.currentScope().contextRevision }));
  }
  return setStructureView(context, args, editor, panels);
}
