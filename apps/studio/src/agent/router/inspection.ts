import { capturePin, type ReadPin } from "./readBinding.ts";
import { resolveSceneTarget } from "../sceneReadTarget.ts";
import { clipBoundsFromBox, type SceneBlock, type SceneQueryHandle } from "../../../../../packages/core/src/index.ts";
import { contains, type ScopedEditContext } from "../../../../../packages/agent-tools/src/index.ts";
import { readSelectedTemplate } from "../../../../../packages/agent-tools/src/template-edit.ts";
import { materialBlockName } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import { readBuildContextTool, type BuildContextReadTool } from "../../buildContext.ts";
import { readProjectOverview, readSelectedBlocks, type AgentProjectView } from "../../agentInspection.ts";
import { inspectBuildScene } from "../../agentSceneReport.ts";
import { context, matchesBuild, verifyCurrentScope } from "./scope.ts";
import { readPng } from "../../agentCapture.ts";
import type { Handler, RouteModel, ToolCall } from "./types.ts";
import { preflightSceneTool, preflightToolRows, readForTool, readToolMask, sceneToolBudget } from "../../sceneToolRead.ts";

function readSelection(scope: ScopedEditContext, query?: SceneQueryHandle) {
  const { projectId, generation, selectionRevision, selection: range } = scope;
  const counts = new Map<string, number>();
  let blockCount = 0;
  if (range) {
    const inspect = ({ x, y, z, state }: SceneBlock) => {
      if (!contains(range, { x, y, z }) || scope.selectionMask?.has(`${x},${y},${z}`) === false) return;
      blockCount++;
      const id = state.split("[", 1)[0];
      counts.set(id, (counts.get(id) ?? 0) + 1);
    };
    const budget = sceneToolBudget("scene_selection", { entities: false });
    const blocks = query
      ? scope.selectionMask ? readToolMask(query, range, scope.selectionMask, budget) : readForTool(query, clipBoundsFromBox(range), budget)
      : scope.scene.readBlocks?.(range) ?? scope.scene.blocks();
    if (!query) preflightToolRows(blocks, budget);
    blocks.forEach(inspect);
  }
  const materials = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 64).map(([blockId, count]) => ({ blockId, count }));
  return { projectId, generation, selectionRevision, range, maskedPositions: scope.selectionMask?.size ?? null,
    blockCount, materials, materialTypes: counts.size };
}

function selectionGuards(scope: ScopedEditContext, build: RouteModel["buildContext"]) {
  return {
    projectId: scope.projectId, revision: scope.generation, contextRevision: build.contextRevision, selectionRevision: scope.selectionRevision,
  };
}

export function selectionSummary(scope: ScopedEditContext, { buildContext: build }: RouteModel) {
  return { ...readSelection(scope, matchesBuild(build, scope) ? build.query : undefined), guards: selectionGuards(scope, build) };
}

export const readProject: Handler = ({ scope, workspace }) => {
  const build = workspace.model.buildContext;
  const scene = { size: build.size, generation: build.revision, parts: build.parts ?? [] };
  const view: AgentProjectView = build.query
    ? { ...scene, query: build.query }
    : { ...scene, get blocks() { return build.blocks; } };
  return { ...readProjectOverview(scope, build.title, view),
    guards: { projectId: build.projectId, revision: build.revision, contextRevision: build.contextRevision } };
};

export const readBlocks: Handler = ({ scope, workspace }, args) => ({
  ...readSelectedBlocks(scope, workspace.model.buildContext.size, args.positions),
  guards: { projectId: scope.projectId, revision: scope.generation, selectionRevision: scope.selectionRevision,
    contextRevision: workspace.model.buildContext.contextRevision },
});

async function scopedRead(call: ToolCall, scope: ScopedEditContext, result: Promise<unknown>) {
  const value = await result;
  verifyCurrentScope(call, scope);
  return value;
}

export const readView: Handler = (route, args) => {
  const pin = capturePin(route);
  return route.workspace.tools.readView(route.call.session, args.view, { pin, signal: route.call.signal, verifyNow: pin.verify })
    .then(result => { pin.verify(); return result; });
};

export const readTemplate: Handler = async ({ call, scope, workspace }, args) => ({
  ...await scopedRead(call, scope, readSelectedTemplate(scope, args.position)) as object,
  guards: selectionGuards(scope, workspace.model.buildContext),
});

export function readContext(name: BuildContextReadTool): Handler {
  return ({ workspace }, args) => {
    const build = workspace.model.buildContext;
    const result = readBuildContextTool(name, args, build);
    return name === "scene_state" || name === "scene_context" ? { ...result,
      guards: { projectId: build.projectId, revision: build.revision, contextRevision: build.contextRevision } } : result;
  };
}

export const readMarks: Handler = async ({ call, workspace }, args) => {
  if (typeof args.requestId !== "string") return readBuildContextTool("inbox.marks", args, workspace.model.buildContext);
  const snapshot = await workspace.tools.loadBuildRequest(call.session, args.requestId);
  context(call);
  return readBuildContextTool("inbox.marks", args, call.verify().model.buildContext, snapshot);
};

export async function prepareScene(route: Parameters<Handler>[0], args: Record<string, unknown>) {
  const pin = capturePin(route);
  const target = await resolveSceneTarget(pin, route.call, args);
  const input = { ...args, expectedRevision: target.binding.revision };
  return route.workspace.tools.prepareScene(route.call.session, input, { pin, signal: route.call.signal,
    verify: target.verify, verifyNow: target.verifyNow, saveCheck: target.durable }, () => target);
}

export const renderScene: Handler = async (route, args) => readPng(await prepareScene(route, args));

export function prepareViewport(route: Parameters<Handler>[0], revision: unknown) {
  const pin = capturePin(route);
  return route.workspace.tools.prepareViewport(route.call.session, revision, {
    pin, signal: route.call.signal, verifyNow: pin.verify,
  });
}

export const renderViewport: Handler = async (route, args) => readPng(await prepareViewport(route, args.expectedRevision));

function inspectTargetArgs(pin: ReadPin, args: Record<string, unknown>) {
  return Object.keys(args).length === 0 ? { expectedRevision: pin.snapshot.head.generation } : args;
}

export const inspectScene: Handler = async (route, args) => {
  const pin = capturePin(route);
  const { model: { buildContext: build } } = pin;
  const target = await resolveSceneTarget(pin, route.call, inspectTargetArgs(pin, args));
  const report = { projectId: build.projectId, title: build.title, revision: target.binding.revision,
    size: target.size, query: target.scene.query, capacity: target.capacity };
  preflightSceneTool(report.query, null, sceneToolBudget("scene_inspect", { signal: route.call.signal }));
  return { ...inspectBuildScene(report, target.parts, { ...args, expectedRevision: report.revision }, target.regions, id => {
    const mod = build.blockCatalog?.[id.split("[", 1)[0]];
    return mod?.nameZh ?? mod?.nameEn ?? materialBlockName(id);
  }), ...target.binding };
};
