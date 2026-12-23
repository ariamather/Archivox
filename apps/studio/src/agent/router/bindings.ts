import { describeDomain, type HandlerKey } from "../../../../relay/catalog.mjs";
import { readBuildComponents } from "../../agentComponents.ts";
import type { InboxTool } from "../../agentInbox.ts";
import type { AgentMaterialTool } from "../../agentMaterials.ts";
import type { AgentNavigationTool } from "../../agentNavigation.ts";
import type { ProjectTool } from "../../agentProjects.ts";
import type { WorkflowToolName } from "../../workflowEndpoint.ts";
import { inspectScene, readBlocks, readContext, readMarks, readProject, readTemplate, readView, renderScene, renderViewport, selectionSummary } from "./inspection.ts";
import { discardCandidate, exportDownload, lookupReceipt, renderDownload, runKeyedProject, runKeyedSceneWrite, runKeyedSessionWrite } from "./editActions.ts";
import { commitPreview, preparePreview, prepareProgramPreview } from "./previews.ts";
import { invocationOptions } from "./resolve.ts";
import { verifyCurrentScope } from "./scope.ts";
import { runKeyedWorkflow } from "./workflowEdits.ts";
import { workflowStepFailure } from "../../workflowStepRecovery.ts";
import { relayToolError } from "../../agentRelayDelivery.ts";
import { capturePin } from "./readBinding.ts";
import { captureSignal } from "../../agentCapture.ts";
import { agentReadScope } from "../../projectStore/agentWrites.ts";
import { agentAuthority } from "./edits.ts";
import type { Handler } from "./types.ts";
import { runSiteTool, type SiteTool } from "../../agentSiteTools.ts";

function site(key: SiteTool) {
  return ({ call, beforeDelivery }: Pick<Parameters<Handler>[0], "call" | "beforeDelivery">, args: Record<string, unknown>) => runSiteTool(key, { call, args }, beforeDelivery);
}

function workflowRead(name: WorkflowToolName): Handler {
  return async ({ call, workspace, pin }, args) => {
    if (!workspace.runWorkflowTool) throw new Error("此工作台未加载模块化工作流。");
    const result = await workspace.runWorkflowTool(name, args, call.local ? "provider" : "mcp", call.signal, call.owner, undefined, undefined, pin);
    if (name !== "workflow.get") return result;
    const { projectId, unitScope } = workspace.model.buildContext;
    const scoped = unitScope ? { ...result, unitScope } : result;
    if (args.compact === true) return scoped;
    const { revision, contextRevision } = result as { revision?: number; contextRevision?: number };
    if (revision === undefined || contextRevision === undefined) return scoped;
    return { ...scoped, guards: { projectId, revision, contextRevision } };
  };
}

function workflowWrite(name: Parameters<typeof runKeyedWorkflow>[1]): Handler {
  return async ({ call }, args) => {
    const input = args as Parameters<typeof runKeyedWorkflow>[2];
    const result = await runKeyedWorkflow(call, name, input).catch(error => workflowWriteFailure(name, error));
    if (call.local || result.error) return result;
    const receipt = await lookupReceipt(call, input);
    return { ...result, receipt };
  };
}

function workflowWriteFailure(name: Parameters<typeof runKeyedWorkflow>[1], error: unknown) {
  if (name === "workflow.step") {
    const { code, message } = relayToolError(error).error;
    const result = workflowStepFailure(code, message);
    if (result) return result;
  }
  throw error;
}

function inbox(name: InboxTool, updatesScope = false): Handler {
  return ({ call, workspace, captureInbox }, args) => {
    const run = () => workspace.tools.runInboxTool(call.session, name, args, call.signal);
    return updatesScope && call.local ? captureInbox(call, run) : run();
  };
}

function project(name: ProjectTool): Handler {
  return (route, args) => route.workspace.tools.runProjectTool(route.call.session, name, args, route.call.transferTo);
}

function keyedProject(name: Parameters<typeof runKeyedProject>[1]): Handler {
  return ({ call, beforeDelivery }, args) => runKeyedProject(call, name, args as Parameters<typeof runKeyedProject>[2], beforeDelivery);
}

function navigation(name: AgentNavigationTool): Handler {
  return ({ call, workspace }, args) => workspace.tools.runNavigationTool(call.session, name, args);
}

function sceneWrite(name: Parameters<typeof runKeyedSceneWrite>[1]): Handler {
  return ({ call, beforeDelivery }, args) => runKeyedSceneWrite(call, name, args as Parameters<typeof runKeyedSceneWrite>[2], beforeDelivery);
}

function sessionWrite(name: Parameters<typeof runKeyedSessionWrite>[1]): Handler {
  return (route, args) => runKeyedSessionWrite(route, name, args as Parameters<typeof runKeyedSessionWrite>[2]);
}

function material(name: AgentMaterialTool): Handler {
  return async ({ call, scope, workspace }, args) => {
    const { runAgentMaterialTool } = await import("../../agentMaterials.ts");
    verifyCurrentScope(call, scope);
    const { buildContext: build, materialScene } = workspace.model;
    return runAgentMaterialTool(name, args, {
      projectId: build.projectId, revision: build.revision, ...(build.query ? { query: build.query } : { blocks: build.blocks }),
      parts: build.parts ?? [], ...materialScene,
    });
  };
}

function sceneRevision(args: Record<string, unknown>) {
  const { revision, ...rest } = args;
  return { ...rest, ...(revision === undefined ? {} : { expectedRevision: revision }) };
}

const projectExport = project("project.export");

export const bindings = {
  scene_state: (route, args) => {
    const { size, bounds, ...overview } = readProject(route, args) as Record<string, unknown>;
    return { ...readContext("scene_state")(route, args) as object, ...overview, saveState: route.pin?.snapshot.saveState, dimensions: size, projectBounds: bounds };
  },
  scene_selection: ({ scope, workspace }) => selectionSummary(scope, workspace.model),
  scene_positions: readBlocks,
  scene_box: (route, args) => readContext("scene_box")(route, sceneRevision(args)),
  scene_context: readContext("scene_context"),
  scene_parts: ({ workspace }, args) => {
    const { buildContext: build, componentView } = workspace.model;
    return readBuildComponents(build, build.parts ?? [], componentView, Object.keys(args).length ? sceneRevision(args) : undefined);
  },
  scene_inspect: (route, args) => inspectScene(route, sceneRevision(args)),
  scene_direction: (route, args) => readView(route, { view: args.direction }),
  scene_custom: (route, args) => route.leaf.effect === "external" ? renderDownload(route, args as Parameters<typeof renderDownload>[1])
    : renderScene(route, sceneRevision(args)),
  scene_viewport: (route, args) => route.leaf.effect === "external" ? renderDownload(route, args as Parameters<typeof renderDownload>[1])
    : renderViewport(route, sceneRevision(args)),
  edit_material: preparePreview("material"),
  edit_cells: preparePreview("cells"),
  edit_commit: commitPreview,
  edit_discard: async ({ call, previews }, args) => {
    const result = await discardCandidate(call, { opId: args.opId as string, previewId: args.previewId as string });
    if (previews.staged.current?.previewId === args.previewId) previews.discard();
    return result;
  },
  edit_receipt: ({ call }, args) => lookupReceipt(call, { opId: args.opId as string }),
  domain_describe: ({ call }, args) => describeDomain(args, invocationOptions(call)),
  "template.read": readTemplate,
  "template.preview": preparePreview("template"),
  "construction.preview_operations": preparePreview("operations"),
  "construction.set_components": sceneWrite("construction.set_components"),
  "construction.set_selection": sessionWrite("construction.set_selection"),
  "construction.set_view": sessionWrite("construction.set_view"),
  "history.list": project("history.list"),
  "history.checkout": keyedProject("history.checkout"),
  "project.list": project("project.list"),
  "project.create": keyedProject("project.create"),
  "project.select": keyedProject("project.select"),
  "project.rename": keyedProject("project.rename"),
  "project.resize": keyedProject("project.resize"),
  "project.delete": keyedProject("project.delete"),
  "project.export": (route, args) => route.leaf.effect === "external"
    ? exportDownload(route, args as Parameters<typeof exportDownload>[1])
    : projectExport(route, sceneRevision(args)),
  "project.upload_chunk": async ({ call }, args) => {
    const { putProgramChunk } = await import("../../agentPrograms.ts");
    const { programHost } = await import("./editActions.ts");
    return putProgramChunk(programHost(call), args as Parameters<typeof putProgramChunk>[1]);
  },
  "project.preview_import": prepareProgramPreview("import"),
  "inbox.marks": readMarks,
  "inbox.images": inbox("inbox.images"),
  "inbox.post": sessionWrite("inbox.post"),
  "inbox.complete": sessionWrite("inbox.complete"),
  "inbox.wait": inbox("inbox.wait", true),
  "inbox.suggest_publish": sessionWrite("inbox.suggest_publish"),
  "materials.search": material("materials.search"),
  "materials.gradient": material("materials.gradient"),
  "materials.family": material("materials.family"),
  "materials.support": material("materials.support"),
  "materials.bill": material("materials.bill"),
  "materials.feasibility": material("materials.feasibility"),
  "program.capabilities": async (route, args) => {
    const pin = capturePin(route);
    const { readProgramCapabilities } = await import("../../agentProgramsExamples.ts");
    pin.verify();
    return readProgramCapabilities(args, { capacityStatus: pin.snapshot.capacity });
  },
  "program.example": async (_, { id }) => (await import("../../agentProgramsExamples.ts")).readProgramExample(id),
  "program.recipe": async route => {
    const pin = capturePin(route);
    const { readAgentRecipe } = await import("../../agentProgramsStorage.ts");
    const authority = agentAuthority(route.call, pin.snapshot.projectId);
    return readAgentRecipe(pin.model.buildContext, pin.snapshot.head, agentReadScope({ ...authority, signal: captureSignal(route.call.signal),
      verify() { authority.verify(); pin.verify(); } }));
  },
  "program.preview": prepareProgramPreview("program"),
  "navigation.set_spawn": sceneWrite("navigation.set_spawn"),
  "navigation.walk": sessionWrite("navigation.walk"),
  "navigation.set_tour": sceneWrite("navigation.set_tour"),
  "navigation.tour": navigation("navigation.tour"),
  "navigation.check_tour": navigation("navigation.check_tour"),
  "navigation.play_tour": sessionWrite("navigation.play_tour"),
  "navigation.redstone": (route, args) => route.leaf.effect === "read" ? navigation("navigation.redstone")(route, args)
    : sessionWrite("navigation.redstone")(route, args),
  "workflow.get": workflowRead("workflow.get"),
  "workflow.create": workflowWrite("workflow.create"),
  "workflow.step": workflowWrite("workflow.step"),
  "workflow.view": workflowRead("workflow.view"),
  "workflow.attach_reference": workflowWrite("workflow.attach_reference"),
  "site.list": site("site.list"),
  "site.create": site("site.create"),
  "site.open": site("site.open"),
  "site.tree": site("site.tree"),
  "site.inspect": site("site.inspect"),
  "site.sample": site("site.sample"),
  "site.render": site("site.render"),
  "site.propose": site("site.propose"),
  "site.focus_unit": site("site.focus_unit"),
  "site.unfocus_unit": site("site.unfocus_unit"),
} satisfies Record<HandlerKey, Handler>;
