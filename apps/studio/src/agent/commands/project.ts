import { captureGeometry, captureLiveViewport, pinnedRenderTarget as renderTarget, renderMaterials, viewportFraming } from "../pinnedCapture.ts";
import { buildProjectBounds } from "../../../../../packages/agent-tools/src/build-edit";
import { awaitCapture, captureSignal, detachedCaptures, preparePng, readPng, verifyCapture, type CaptureGuard } from "../../agentCapture";
import type { PageScene } from "../../projectSceneProjection";
import type { Size } from "../../scene";
import type { ViewScene } from "../../agentView";
import { toBase64 } from "../../nativeBridge";
import { runProjectTool, type ProjectTool } from "../../agentProjects";
import type { KeyedProjectTool } from "../../agentProjectOperations";
import type { AgentAuthority } from "../../agentOperations";
import { AgentProjectWriteUnknown } from "../../projectStore/agentWrites.ts";
import { studioProjectScope, checkProjectLiveScope, type ProjectLiveScope } from "../../projectStore/scope.ts";
import { ProjectWriteSupersededError } from "../../projectWriteSet.ts";
import type { EditGuards } from "../../../../../packages/agent-tools/src/edit-transaction";
import { applyViewClip, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import { loadViewport } from "../../editor/viewportModel";
import { studioFileName, withFileSaveBoundary, type FileSaveBoundary } from "../../projectFiles";
import { projectViewportKey } from "../../projectSize.ts";
import { ProjectResizeError } from "../../projectResize.ts";
import type { useProjectFiles } from "../../project/useProjectFiles";
import type { OpenProject, Project } from "../../project/useProjectSession";
import type { AgentEditor, ConfirmedBuildContext } from "../buildSnapshot";
import type { useAgentMaterials } from "../useAgentMaterials";
import type { AgentBuildBinding, SessionHandle } from "../useAgentScope";

export type AgentProjectEffects = Pick<ReturnType<typeof useProjectFiles>, "saveExport" | "clearDeletedProject"> & {
  activate: (opened: OpenProject) => SessionHandle;
  announceDeletion: (projectId: string) => void;
  refreshLibrary: () => Promise<unknown>;
};
type SaveExport = AgentProjectEffects["saveExport"];
type CaptureMaterials = ReturnType<typeof useAgentMaterials>["settle"];
type Capture = {
  editor: {
    view: Pick<AgentEditor["view"], "mode" | "layer" | "filter" | "structureView">;
    viewport: Pick<AgentEditor["viewport"], "agentCapture" | "agentViewportMemory" | "agentViewCommand" | "canvasArea">;
  };
  materials: CaptureMaterials;
  saveExport: SaveExport;
};
type ExportTool = "project.export" | "scene_viewport";

function exportBox(volume?: BuildVolume) {
  return volume ? { from: volume.min, to: volume.max } : null;
}

async function captureCurrentViewport(project: Project, capture: Capture, handle: SessionHandle, guard: CaptureGuard) {
  const { editor } = capture;
  const { mode, layer, filter, structureView } = guard.pin?.view ?? editor.view;
  const { agentCapture, agentViewportMemory, agentViewCommand, canvasArea } = editor.viewport;
  const active = await captureLiveViewport(mode, agentCapture, guard);
  if (active) return { ...active, panel: mode };
  const viewportKey = projectViewportKey(handle.id, project.size);
  const { frame: remembered, filter: viewportFilter } = viewportFraming(agentViewportMemory, viewportKey, filter, project.size);
  const snapshot = await detachedCaptures.run(guard.signal, async () => {
    await verifyCapture(guard);
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    const resolution = remembered ?? {
      width: Math.round((canvasArea.current?.clientWidth || 640) * pixelRatio),
      height: Math.round((canvasArea.current?.clientHeight || 480) * pixelRatio),
    };
    const plot = buildProjectBounds(project.size);
    const planSection = { min: { ...plot.min, y: layer }, max: { ...plot.max, y: layer } };
    const captureFilter = mode === "plan" ? applyViewClip(filter, planSection) : viewportFilter;
    const [{ captureDetachedViewport }, materials] = await awaitCapture(
      Promise.all([loadViewport(), renderMaterials(capture.materials, guard)]), guard.signal);
    await verifyCapture(guard);
    return captureDetachedViewport({
      scene: captureGeometry(project, guard.pin), size: project.size, filter: captureFilter, blockPreviews: materials.previews,
      templateDataVersion: project.document?.dataVersion, resolution, remembered, settings: structureView, signal: guard.signal,
    });
  });
  await verifyCapture(guard);
  if (!remembered && !agentCapture.current) {
    agentViewportMemory.current = { key: viewportKey, frame: snapshot.frame, command: agentViewCommand?.id ?? null };
  }
  return { ...snapshot, panel: mode };
}

async function prepareCurrentViewport(project: Project, capture: Capture, handle: SessionHandle, guard: CaptureGuard) {
  await verifyCapture(guard);
  const { blob, frame, signal, panel } = await captureCurrentViewport(project, capture, handle, guard);
  const { cameraPose, camera, fov, lighting, maxLayer, section, focus, width, height } = frame;
  const spec = { camera, fov, lighting, maxLayer, section: exportBox(section), focus: exportBox(focus), width, height,
    pose: { position: cameraPose.eye, target: cameraPose.target } };
  const metadata = { projectId: project.id, revision: project.generation, previewId: null, ...spec, cameraPose,
    view: { currentView: true, panel, ...spec } };
  return preparePng(blob, { ...guard, signal }, metadata, studioFileName("png", project.title),
    (bytes, boundary) => saveRender(project, capture, bytes, boundary));
}

function saveRender(project: Project, capture: Capture, bytes: Uint8Array, boundary: FileSaveBoundary) {
  return withFileSaveBoundary(bytes, boundary, () => capture.saveExport(project, "png", project.title, bytes));
}

function confirmedProject(handle: SessionHandle, context: { revision: number }) {
  const project = handle.readProject();
  if (!project || project.generation !== context.revision) throw new Error("工程已更改，请重新读取。");
  return project;
}

async function exportProject(tool: ExportTool, input: Record<string, unknown>, handle: SessionHandle,
  current: () => ConfirmedBuildContext, capture: Capture, route: ProjectLiveScope,
  boundary?: FileSaveBoundary) {
  const context = current();
  if (input.expectedRevision !== context.revision) throw new Error("工程修订已改变。");
  const project = confirmedProject(handle, context);
  const { signal } = route;
  const verify = () => { signal.throwIfAborted(); if (input.expectedRevision !== current().revision) throw new Error("导出期间工程发生更改。"); };
  if (tool === "scene_viewport") return readPng(await prepareCurrentViewport(project, capture, handle, { signal: handle.signal, verify }));
  if (input.format === "voxelproj") {
    const { exportAgentProject } = await import("../../agentProjectExport.ts");
    return exportAgentProject(input, context.projectScene, handle.readHistory, route, boundary);
  }
  const { exportAgentBlueprint } = await import("../../agentExport");
  verify();
  const result = await exportAgentBlueprint({ ...project, history: context.projectScene.history }, input, verify, (kind, bytes, name) => {
    const save = () => capture.saveExport(project, kind, name, bytes);
    return boundary ? withFileSaveBoundary(bytes, boundary, save) : save();
  }, async (plan, filename) => {
    const { openBlueprintSink } = await import("../../projectStore/streams.ts");
    const { encodeTo } = await import("../../../../../packages/schematic/src/preflight.ts");
    verify();
    const sink = await openBlueprintSink(filename, signal, boundary);
    if (!sink) return false;
    const receipt = await encodeTo(plan, plan.source, {
      write: sink.write, abort: sink.abort, async finish() { verify(); await sink.finish(); },
    }, signal);
    const { updateExports } = await import("../../exportJournal.ts");
    await updateExports(project.id, { name: sink.name, revision: project.generation, warnings: receipt.warnings,
      command: receipt.command, scope: "放置偏移 " + receipt.offset.join(", ") },
      { receipt: { sourceRevision: project.generation, byteLength: BigInt(receipt.bytes), sha256: receipt.sha256 } })
      .catch(() => { /* The file has already been published. */ });
    return true;
  }, signal);
  verify();
  return result;
}

async function executeProjectCommand(name: ProjectTool, args: Record<string, unknown>, host: Parameters<typeof runProjectTool>[2],
  verify: () => void, authority?: AgentAuthority) {
  try {
    const result = authority && name !== "project.export" ? await (await import("../../agentProjectOperations")).runKeyedProjectTool(name as KeyedProjectTool,
      args as Record<string, unknown> & { guards: EditGuards; opId: string }, host, authority) : await runProjectTool(name, args, host);
    verify();
    return result;
  } catch (error) {
    if (error instanceof ProjectResizeError) return { error: { code: error.code, message: error.message, ...error.details } };
    throw error;
  }
}

export async function runProjectCommand(build: AgentBuildBinding, name: ProjectTool, args: Record<string, unknown>,
  transfer: (id: string) => void, effects: AgentProjectEffects, capture: Capture, dismissDialog: () => void, authority?: AgentAuthority) {
  if (authority) build.verify();
  else build.readEdit();
  const writing = !["project.list", "history.list", "project.export", "scene_viewport"].includes(name);
  const { handle } = build;
  let operation: ReturnType<SessionHandle["beginOperation"]> | undefined;
  const held = () => {
    if (writing) operation ??= handle.beginOperation("正在更新工程", { saving: name !== "project.select" });
    operation?.verify();
    return operation;
  };
  const current = () => { held(); return build.readBuild(writing || !!authority?.fileSave); };
  let activeHandle = handle;
  let activeWriter: Pick<AgentBuildBinding, "isCurrent" | "verify"> = build;
  const signal = captureSignal(handle.writerSignal ?? handle.signal, authority?.signal) ?? handle.signal;
  const owner = { signal, verifyCurrent() { authority?.verify(); build.verify(); } };
  const delivery = () => activeHandle === handle ? owner : {
    signal: captureSignal(activeHandle.writerSignal ?? activeHandle.signal, authority?.signal) ?? activeHandle.signal,
    verifyCurrent: activeWriter.verify,
  };
  try {
    const host: Parameters<typeof runProjectTool>[2] = {
      current, sessionId: handle.id,
      retainSuccessor: () => held()?.successorScope(),
      scope() {
        const route = delivery();
        if (activeHandle !== handle) return route;
        const lock = held();
        return lock ? studioProjectScope(lock.scope, route) : route;
      },
      confirmDelete: title => window.confirm("永久删除「" + title + "」及其本机素材和协作记录？"),
      activeProject: () => activeWriter.isCurrent() ? activeHandle.readConfirmed(true) : undefined,
      async activate(id, verifyCurrent) {
        if (!operation) throw new Error("工程操作已结束。");
        const verifySource = verifyCurrent ?? current;
        const next = await operation.openTarget(id, verifySource);
        operation.verify();
        verifySource();
        owner.signal.throwIfAborted();
        transfer(next.id);
        activeHandle = effects.activate(next);
        activeWriter = activeHandle.bindWriter();
        dismissDialog();
        const target = delivery();
        await activeHandle.awaitReadable(next.head, target);
        checkProjectLiveScope(target);
        await effects.refreshLibrary();
        checkProjectLiveScope(target);
        return { head: next.head, history: next.history };
      },
      async refresh(change) {
        if (!operation) throw new Error("工程操作已结束。");
        await operation.refresh(change, owner);
      },
      resize(request) {
        if (!operation) throw new Error("工程操作已结束。");
        return operation.resize(request);
      },
      async deleted(id) {
        effects.announceDeletion(id);
        await effects.clearDeletedProject(id);
        build.verify();
        await effects.refreshLibrary();
        build.verify();
      },
      export: (tool, input) => exportProject(tool, input, handle, current, capture, owner, authority?.fileSave),
    };
    return await executeProjectCommand(name, args, host, () => {
      const current = delivery();
      checkProjectLiveScope(current);
      authority?.beforeDelivery?.(async () => checkProjectLiveScope(current));
    }, authority);
  } catch (error) {
    if (error instanceof AgentProjectWriteUnknown || error instanceof ProjectWriteSupersededError) operation?.refreshAfterRelease();
    throw error;
  } finally { operation?.release(); }
}

export type CaptureCandidate = () => { scene: PageScene; size: Size; binding?: { revision: number; candidateId?: string; runId?: string } } | undefined;

export function prepareAgentViewport(build: AgentBuildBinding, capture: Capture, revision: unknown, guard: CaptureGuard) {
  const target = renderTarget(build, guard);
  if (revision !== target.project.generation) throw new Error("工程修订已改变。");
  return prepareCurrentViewport(target.project, capture, build.handle, target);
}

async function captureView<T>(build: AgentBuildBinding, capture: Capture, guard: CaptureGuard, candidate: CaptureCandidate | undefined,
  read: (module: typeof import("../../agentView"), scene: ViewScene, signal?: AbortSignal) => Promise<T>) {
  const target = renderTarget(build, guard);
  const { project, signal } = target;
  const result = await detachedCaptures.run(signal, async () => {
    await verifyCapture(target);
    const [module, materials] = await awaitCapture(Promise.all([import("../../agentView"), renderMaterials(capture.materials, target)]), signal);
    await verifyCapture(target);
    return read(module, {
      projectId: project.id, generation: project.generation, scene: target.pin.snapshot.pageScene, size: project.size,
      dataVersion: project.document?.dataVersion, filter: target.pin.view.filter, ...materials, ...candidate?.(),
    }, signal);
  });
  await verifyCapture(target);
  return { result, target };
}

export async function readAgentView(build: AgentBuildBinding, capture: Capture, view: unknown, guard: CaptureGuard = {}) {
  const { result: { blob, metadata }, target } = await captureView(build, capture, guard, undefined,
    (module, scene, signal) => module.captureAgentDirection(view, scene, signal));
  const buffer = await awaitCapture(blob.arrayBuffer(), target.signal);
  await verifyCapture(target);
  return { ...metadata, image: { mimeType: "image/jpeg", data: toBase64(new Uint8Array(buffer)) } };
}

export async function prepareAgentScene(build: AgentBuildBinding, capture: Capture, input: unknown, guard: CaptureGuard, candidate?: CaptureCandidate) {
  const { result: { blob, metadata }, target } = await captureView(build, capture, guard, candidate,
    (module, scene, signal) => module.captureAgentScene(input, scene, signal));
  const { project } = target;
  return preparePng(blob, target, metadata, studioFileName("png", project.title),
    (bytes, boundary) => saveRender(project, capture, bytes, boundary));
}
