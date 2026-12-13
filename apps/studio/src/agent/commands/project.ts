import { captureGeometry, captureLiveViewport, pinnedRenderTarget as renderTarget, renderMaterials, viewportFraming } from "../pinnedCapture.ts";
import { buildProjectBounds } from "../../../../../packages/agent-tools/src/build-edit";
import { awaitCapture, detachedCaptures, preparePng, readPng, verifyCapture, type CaptureGuard } from "../../agentCapture";
import type { PageScene } from "../../projectSceneProjection";
import type { Size } from "../../scene";
import type { ViewScene } from "../../agentView";
import { toBase64 } from "../../nativeBridge";
import { runProjectTool, type ProjectTool } from "../../agentProjects";
import type { KeyedProjectTool } from "../../agentProjectOperations";
import type { AgentAuthority } from "../../agentOperations";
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
  current: () => ConfirmedBuildContext, capture: Capture) {
  const context = current();
  if (input.expectedRevision !== context.revision) throw new Error("工程修订已改变。");
  const project = confirmedProject(handle, context);
  const verify = () => { if (input.expectedRevision !== current().revision) throw new Error("导出期间工程发生更改。"); };
  if (tool === "scene_viewport") return readPng(await prepareCurrentViewport(project, capture, handle, { signal: handle.signal, verify }));
  const { exportAgentBlueprint } = await import("../../agentExport");
  verify();
  const result = await exportAgentBlueprint({ ...project, history: context.projectScene.history }, input, verify,
    (kind, bytes, name) => capture.saveExport(project, kind, name, bytes));
  verify();
  return result;
}

async function executeProjectCommand(name: ProjectTool, args: Record<string, unknown>, host: Parameters<typeof runProjectTool>[2],
  verify: () => void, authority?: AgentAuthority) {
  try {
    const result = authority ? await (await import("../../agentProjectOperations")).runKeyedProjectTool(name as KeyedProjectTool,
      args as Record<string, unknown> & { guards: EditGuards; opId: string }, host, authority) : await runProjectTool(name, args, host);
    if (name !== "project.create") verify();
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
  const current = () => {
    if (writing) operation ??= handle.beginOperation("正在更新工程", { saving: name !== "project.select" });
    operation?.verify();
    return build.readBuild(writing);
  };
  let activeHandle = handle;
  let activeWriter: Pick<AgentBuildBinding, "isCurrent" | "verify"> = build;
  try {
    const host: Parameters<typeof runProjectTool>[2] = {
      current,
      confirmDelete: title => window.confirm("永久删除「" + title + "」及其本机素材和协作记录？"),
      activeProject: () => activeWriter.isCurrent() ? activeHandle.readConfirmed(true) : undefined,
      async activate(id, verifyCurrent) {
        if (!operation) throw new Error("工程操作已结束。");
        const next = await operation.openTarget(id, verifyCurrent ?? current);
        operation.verify();
        transfer(next.id);
        activeHandle = effects.activate(next);
        activeWriter = activeHandle.bindWriter();
        dismissDialog();
        await activeHandle.awaitReadable(next.head);
        activeWriter.verify();
        await effects.refreshLibrary();
        activeWriter.verify();
        return { head: next.head, history: next.history };
      },
      async refresh(change) {
        if (!operation) throw new Error("工程操作已结束。");
        operation.verify();
        await operation.refresh(change);
        operation.verify();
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
      export: (tool, input) => exportProject(tool, input, handle, current, capture),
    };
    return await executeProjectCommand(name, args, host, () => activeWriter.verify(), authority);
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
