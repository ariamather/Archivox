import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import type { ScenePageRoot } from "../../../../packages/core/src/index.ts";
import type { ByteSource } from "../../../../packages/project-file/src/v6Container.ts";
import { canImportBlueprintAsset } from "./capacity.ts";
import type { SchematicDocument } from "../../../../packages/schematic/src/index";
import type { BlueprintExportFormat, BlueprintImportFormat } from "../../../../packages/schematic/src/exchange";
import { removeAgentNotes } from "../agentNotes";
import { listExports, updateExports, type ExportRecord } from "../exportJournal";
import { getNativeBridge } from "../nativeBridge";
import { confirmAction } from "../confirmAction.ts";
import { perf } from "../perf.ts";
import { downloadSelectedProjectOriginal, documentMetadataOnly, downloadWorldZip, pickDesktopBlueprint, previewBlueprintFile, streamBlueprint, readBrowserFile,
  saveStudioFile, selectBrowserProject, streamWorldDirectory, studioFileName, writeWorld,
  type OutputKind, type SelectedProjectFile, type StudioFile } from "../projectFiles";
import { worldExportMessage } from "../worldDirectory.ts";
import { projectAssetWriteScope } from "../projectAttachmentAdmission.ts";
import { blueprintProjectInput } from "../projectCreationSources.ts";
import {
  projectDocumentScope, withProjectDocumentTarget, type ProjectLiveScope, checkProjectLiveScope,
} from "../projectStore/scope.ts";
import {
  deliverProjectRecordExport, journalProjectRecordExport, projectHistoryExportReason, type ProjectExportChoice,
  type ProjectRecordCurrentExportProof,
} from "../projectStore/projectExport.ts";
import {
  LegacyProjectConversionError, inspectSelectedProject, settleSelectedProject, type ProjectSelectionPreview,
} from "../projectStore/edits.ts";
import { sessionUserWrite } from "../projectStore/session.ts";
import { openNativeProjectSource, type NativeBlueprintSource } from "../projectStore/streams.ts";
import { matchesSavedHead, verifySavedHead } from "../projectWriteSet.ts";
import { createProject } from "../projectStore/edits.ts";
import { saveAsset } from "../storage.ts";
import { beginOpen, type OpenMeasurement } from "./sessionPerformance.ts";
import type { OpenProject, Project } from "./useProjectSession.ts";
import type { ProjectSession } from "./useProjectLibrary.ts";

type ImportChoice = "open" | "original";
type IncomingProject = { kind: "blueprint"; format: BlueprintImportFormat; title: string; name: string; source: ByteSource | Uint8Array; root: ScenePageRoot; entities: number;
    document: SchematicDocument; route: ProjectLiveScope; native?: NativeBlueprintSource; readonlyReason?: string }
  | { kind: "voxelproj"; preview: ProjectSelectionPreview; choose: (choice: ImportChoice) => void };

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useProjectFiles({ session, exportOptionsOpen, activate, presentImport, dismissDialog }: {
  session: ProjectSession;
  exportOptionsOpen: boolean;
  activate: (project: OpenProject, layer?: number, opening?: OpenMeasurement) => unknown;
  presentImport: (trigger?: HTMLButtonElement) => void;
  dismissDialog: () => void;
}) {
  const { actions: projectActions, project, handle: sessionHandle, setError, setNotice } = session;
  const { run, openProject, savedList } = projectActions;
  const projectActionsLocked = () => {
    const { busy, dirty } = projectActions.readBlocked();
    return busy || dirty;
  };
  const [incoming, setIncoming] = useState<IncomingProject>();
  const [box, setBox] = useState<"declared" | "tight">();
  const [clearBeforePlace, setClearBeforePlace] = useState(false);
  useEffect(() => {
    if (!exportOptionsOpen) { setBox(undefined); setClearBeforePlace(false); }
  }, [exportOptionsOpen, project?.id]);
  const [importJob, setImportJob] = useState<AbortController>();
  const importing = useRef<AbortController | undefined>(undefined);
  const blueprintLease = useRef<(() => void) | undefined>(undefined);
  const [nativeImportChoice, setNativeImportChoice] = useState(false);
  const [exportJob, setExportJob] = useState<AbortController>();
  const exporting = useRef<{ id: string; job: AbortController } | undefined>(undefined);
  const [historyExport, setHistoryExport] = useState<{
    job: AbortController; settle: (confirmed: boolean) => void;
  } & (
    { proof: ProjectRecordCurrentExportProof; failure?: never }
    | { proof?: never; failure: { description: string; budget: boolean } }
  )>();
  const [exports, setExports] = useState<ExportRecord[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const importTrigger = useRef<HTMLButtonElement | undefined>(undefined);

  function cancelPendingProjectExport() {
    setHistoryExport(undefined);
    const active = exporting.current;
    if (!active) return;
    exporting.current = undefined;
    setExportJob(undefined);
    active.job.abort();
  }

  function cancelImportPreview() {
    importing.current?.abort();
    blueprintLease.current?.();
    setNativeImportChoice(false);
    setIncoming(undefined);
  }

  async function clearDeletedProject(id: string) {
    if (exporting.current?.id === id) exporting.current.job.abort();
    await Promise.all([removeAgentNotes(id), updateExports(id)]);
  }

  function readInput(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (!file || projectActionsLocked()) return;
    void run("正在解析文件", async route => {
      const selected = selectBrowserProject(file);
      if (selected) {
        if (getNativeBridge()) throw new Error("请通过桌面工程包对话框打开 .voxelproj 文件。");
        await processProjectImport(route, async () => selected);
      }
      else await previewBlueprint(route, async () => readBrowserFile(file));
    }, { saving: true });
  }
  useLayoutEffect(() => () => {
    importing.current?.abort();
    blueprintLease.current?.();
    exporting.current?.job.abort();
  }, []);

  useEffect(() => {
    let active = true;
    setExports([]);
    if (project && exportOptionsOpen) void listExports(project.id).then(rows => { if (active) setExports(rows); }).catch(() => {});
    return () => { active = false; };
  }, [sessionHandle?.id, exportOptionsOpen]);

  async function saveExport(project: Project, kind: OutputKind, title: string, bytes: Uint8Array,
    { warnings, command, scope }: Pick<ExportRecord, "warnings" | "command" | "scope"> = {}) {
    if (!await saveStudioFile(kind, title, bytes)) return false;
    await recordExport(project, { name: studioFileName(kind, title), warnings, command, scope }, { kind, bytes });
    return true;
  }

  async function recordExport(project: Project, details: Pick<ExportRecord, "name" | "warnings" | "command" | "scope">,
    artifact?: Parameters<typeof updateExports>[2]) {
    try {
      await updateExports(project.id, { ...details, revision: project.generation }, artifact);
    } catch {
      if (sessionHandle?.isCurrent()) setError("文件已保存，但本机导出记录写入失败。");
    }
  }

  function startImport() {
    importing.current?.abort();
    blueprintLease.current?.();
    const job = new AbortController();
    importing.current = job;
    setImportJob(job);
    return job;
  }

  function stopImport(job: AbortController) {
    if (importing.current !== job) return;
    importing.current = undefined;
    setImportJob(undefined);
  }

  function importScope(route: ProjectLiveScope, job: AbortController) {
    return projectDocumentScope({ signal: AbortSignal.any([route.signal, job.signal]), verifyCurrent() { checkProjectLiveScope(route); } });
  }

  function requestImportChoice(preview: ProjectSelectionPreview, scope: ProjectLiveScope) {
    checkProjectLiveScope(scope);
    return new Promise<ImportChoice | undefined>(resolve => {
      function cancel() { resolve(undefined); }
      const choose = (value: ImportChoice) => {
        scope.signal.removeEventListener("abort", cancel);
        resolve(value);
      };
      scope.signal.addEventListener("abort", cancel, { once: true });
      setIncoming({ kind: "voxelproj", preview, choose });
      presentImport(importTrigger.current);
    });
  }

  async function processProjectImport(route: ProjectLiveScope, select: (signal: AbortSignal) => Promise<SelectedProjectFile | null>) {
    const job = startImport();
    const scope = importScope(route, job);
    let selected: SelectedProjectFile | null = null;
    try {
      selected = await select(scope.signal);
      if (!selected) return;
      const preview = await inspectSelectedProject(selected, scope);
      let choice = await requestImportChoice(preview, scope);
      if (!choice) return;
      setIncoming(undefined);
      checkProjectLiveScope(scope);
      if (choice === "open") {
        if (preview.readonlyReason !== null) throw new Error(preview.readonlyReason);
        const opening = perf && beginOpen("import");
        try {
          await settleSelectedProject(selected, preview.version === 5, scope, openProject, next => {
            savedList(next.head);
            activate(next, 0, opening);
          });
          setNotice("已作为独立工程打开。");
          return;
        } catch (error) {
          if (!(error instanceof LegacyProjectConversionError)) throw error;
          choice = await requestImportChoice({ ...preview, readonlyReason: error.message }, scope);
        }
      }
      if (choice === "original") {
        setIncoming(undefined);
        if (await downloadSelectedProjectOriginal(selected, scope)) setNotice("已取回工程包原件。");
      }
    } catch (error) {
      if (!job.signal.aborted) throw error;
      setNotice("已取消导入。");
    } finally {
      try {
        if (selected && !selected.file) await selected.source.close();
      } finally {
        stopImport(job);
        dismissDialog();
      }
    }
  }

  async function previewBlueprint(route: ProjectLiveScope, select: (signal: AbortSignal) => Promise<(StudioFile & { native?: NativeBlueprintSource }) | null>) {
    const job = startImport();
    const scope = importScope(route, job);
    let selected: NativeBlueprintSource | undefined;
    try {
      const file = await select(job.signal);
      if (!file) { dismissDialog(); return; }
      selected = file.native;
      checkProjectLiveScope(scope);
      if (file.kind === "voxelproj") throw new Error("请选择蓝图文件。");
      const preview = await previewBlueprintFile(file.kind, file.source, scope.signal, file.native ? true : undefined);
      const { document } = preview;
      checkProjectLiveScope(scope);
      const writer = sessionHandle?.bindWriter();
      const writerSignal = sessionHandle?.writerSignal ?? new AbortController().signal;
      const previewScope = projectDocumentScope({ signal: writerSignal, verifyCurrent() { writer?.verify(); } });
      checkProjectLiveScope(previewScope);
      if (selected) {
        const native = selected;
        function close() {
          previewScope.signal.removeEventListener("abort", close);
          if (blueprintLease.current === close) blueprintLease.current = undefined;
          void native.close().catch(() => {});
        }
        blueprintLease.current = close;
        previewScope.signal.addEventListener("abort", close, { once: true });
        selected = undefined;
      }
      setIncoming({ kind: "blueprint", format: file.kind, name: file.name, native: file.native,
        title: document.title || file.name.slice(0, file.name.lastIndexOf(".")) || "导入的建筑",
        ...preview, route: previewScope,
        readonlyReason: getNativeBridge() && !file.native ? "请通过桌面对话框选择要打开的蓝图。" : undefined });
      presentImport(importTrigger.current);
    } catch (error) {
      if (!job.signal.aborted) throw error;
      setNotice("已取消导入。");
    } finally {
      await selected?.close().catch(() => {});
      stopImport(job);
    }
  }

  function chooseImport(trigger: HTMLButtonElement) {
    if (projectActionsLocked()) return;
    importTrigger.current = trigger;
    if (!getNativeBridge()) {
      input.current?.click();
      return;
    }
    setNativeImportChoice(true);
    presentImport(trigger);
  }

  function chooseNativeImport(kind: "blueprint" | "voxelproj") {
    if (projectActionsLocked()) return;
    setNativeImportChoice(false);
    if (kind === "blueprint") {
      void run("正在解析文件", route => previewBlueprint(route, pickDesktopBlueprint), { saving: true });
      return;
    }
    void run("正在打开文件", route => processProjectImport(route, async signal => {
      const source = await openNativeProjectSource(signal);
      return source && { kind: "voxelproj", name: source.name, source };
    }), { saving: true });
  }

  function confirmImport() {
    if (!incoming) return;
    if (incoming.kind === "voxelproj") {
      if (incoming.preview.readonlyReason === null) incoming.choose("open");
      return;
    }
    if (projectActionsLocked() || incoming.readonlyReason) return;
    void run("正在保存导入工程", async route => {
      const opening = perf && beginOpen("import");
      const scope = projectDocumentScope({ signal: AbortSignal.any([route.signal, incoming.route.signal]), verifyCurrent() {
        checkProjectLiveScope(route);
        checkProjectLiveScope(incoming.route);
      } });
      const { name, source, format, document, native } = incoming;
      const projectId = crypto.randomUUID(), opId = crypto.randomUUID();
      const target = { projectId, opId, updated: Date.now() };
      try {
        await withProjectDocumentTarget(projectId, opId, scope, async targetScope => {
          const write = sessionUserWrite(targetScope, { projectId, opId, origin: "user", expected: null, refsDigest: null,
            mutation: { kind: "create" }, activeWorkflow: null });
          const head = await createProject(blueprintProjectInput(target, format, name, document, source, targetScope.signal, incoming.root), write);
          const next = await openProject(head.id, undefined, documentMetadataOnly(document), targetScope);
          checkProjectLiveScope(targetScope);
          if (!matchesSavedHead(next.head, head)) throw new Error("导入工程的已确认版本已变更。");
          savedList(next.head);
          activate(next, 0, opening);
        });
      } finally {
        if (native) dismissDialog();
      }
      if (!native) dismissDialog();
      setNotice("已作为独立工程打开。");
    }, { saving: true });
  }

  async function importBlueprintAsset() {
    if (!project || !sessionHandle?.isCurrent() || incoming?.kind !== "blueprint") return;
    const operation = sessionHandle.beginAssetMutation("正在导入工程素材");
    if (!operation) return;
    setError("");
    setNotice("");
    try {
      const { title, document, root } = incoming;
      if (!canImportBlueprintAsset(root)) throw new Error("素材过大，请作为新工程打开。");
      checkProjectLiveScope(incoming.route);
      const scope = await projectAssetWriteScope(project.id, project.generation, operation.scope);
      const result = await saveAsset({ projectId:project.id, expectedGeneration:project.generation,
        title:title.slice(0,80), size:document.size, blocks:Array.from(root.blockValues()) }, scope);
      await operation.changed(project.id, result.generation);
      if (!sessionHandle.isCurrent()) return;
      dismissDialog();
      setNotice(`已将「${result.asset.title}」加入当前工程素材库。`);
    } catch (failure) {
      if (sessionHandle.isCurrent()) setError(message(failure));
    } finally { operation.release(); }
  }

  function exportProject(mode: ProjectExportChoice) {
    if (!project || !sessionHandle?.isCurrent() || projectActionsLocked() || exporting.current) return;
    const job = new AbortController();
    const selected = sessionHandle.readHistory();
    if (!selected) return;
    const { head, history } = selected;
    exporting.current = { id: project.id, job };
    setExportJob(job);
    dismissDialog();
    setError("");
    setNotice("");
    const writer = sessionHandle.bindWriter();
    const scope = projectDocumentScope({ signal: AbortSignal.any([job.signal, sessionHandle.writerSignal ?? sessionHandle.signal]), verifyCurrent() {
      writer.verify();
      const current = sessionHandle.readHistory();
      if (current?.history !== history || !matchesSavedHead(current.head, head)) throw new Error("源工程已变更。");
    } });
    void (async () => {
      const intent = mode === "full" ? { mode } : { mode, confirmOmissions: confirmCurrentProjectExport };
      try {
        const result = await deliverProjectRecordExport(head, scope, intent);
        if (!result) return;
        try {
          const rows = await journalProjectRecordExport(head, result);
          checkProjectLiveScope(scope);
          setExports(rows);
        } catch {
          if (!scope.signal.aborted) setError("文件已保存，但本机导出记录写入失败。");
        }
        checkProjectLiveScope(scope);
        setNotice(`已导出 ${result.name}。`);
      } catch (error) {
        const reason = mode === "full" ? projectHistoryExportReason(error) : undefined;
        if (scope.signal.aborted || error instanceof DOMException && error.name === "AbortError") {
          if (sessionHandle.isCurrent()) setNotice("已取消导出。");
        } else if (exporting.current?.job === job && sessionHandle.isCurrent()) {
          if (!reason) {
            setError(message(error));
            return;
          }
          const failure = { description: message(error), budget: reason === "history_budget_exceeded" };
          setHistoryExport({ job, failure, settle(confirmed) {
            setHistoryExport(current => current?.job === job ? undefined : current);
            if (!confirmed || !sessionHandle.isCurrent()) return;
            try { checkProjectLiveScope(scope); }
            catch (error) { setError(message(error)); return; }
            exportProject("current");
          } });
        }
      } finally {
        clearExportJob(job);
      }
    })();
    function confirmCurrentProjectExport(proof: ProjectRecordCurrentExportProof, signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted || exporting.current?.job !== job || !sessionHandle?.isCurrent()) return Promise.resolve(false);
      return new Promise(resolve => {
        const cancel = () => settle(false);
        function settle(confirmed: boolean) {
          signal?.removeEventListener("abort", cancel);
          setHistoryExport(current => current?.job === job ? undefined : current);
          resolve(confirmed);
        }
        signal?.addEventListener("abort", cancel, { once: true });
        setHistoryExport({ job, proof, settle });
      });
    }
  }

  function clearExportJob(job: AbortController) {
    if (exporting.current?.job === job) {
      exporting.current = undefined;
      setExportJob(undefined);
    }
  }

  function exportFile(kind: BlueprintExportFormat | "zip" = "schem", preset: "auto" | "void" = "auto") {
    if (!project || !sessionHandle?.isCurrent() || projectActionsLocked() || exporting.current) return;
    const job = new AbortController();
    const selected = sessionHandle.readHistory();
    if (!selected) return;
    const writer = sessionHandle.bindWriter();
    const scope = projectDocumentScope({ signal: AbortSignal.any([job.signal, sessionHandle.writerSignal ?? sessionHandle.signal]),
      verifyCurrent() {
        writer.verify();
        if (!matchesSavedHead(sessionHandle.readHistory()?.head, selected.head) || projectActionsLocked()) {
          throw new Error("REVISION_CHANGED · 源工程已变更。");
        }
      } });
    exporting.current = { id: project.id, job };
    setExportJob(job);
    dismissDialog();
    setError("");
    setNotice("");

    void (async () => {
      try {
        const boundary = { prepare: () => verifySavedHead(selected.head, scope), begin() { checkProjectLiveScope(scope); } };
        const root = project.history.pageRoot;
        if (kind === "zip") {
          const front = project.history.workflowState().macro?.front ?? "+z";
          const title = preset === "void" ? `${project.title}-void` : project.title;
          if (getNativeBridge()) {
            const result = await streamWorldDirectory(title, root, front, scope.signal, boundary, preset);
            if (!result) return;
            await recordExport(project, { name: result.name, scope: "Java 1.20.1 新世界目录" });
            if (exporting.current?.job === job && sessionHandle.isCurrent()) setNotice(`已导出新世界目录 ${result.name}。`);
            return;
          }
          const archive = await writeWorld(title, root, front, scope.signal, preset);
          await downloadWorldZip(archive, boundary);
          const { name, warnings, command, bytes } = archive;
          await recordExport(project, { name, warnings, command }, { kind, bytes });
          if (exporting.current?.job === job && sessionHandle.isCurrent()) setNotice(`已导出 ${archive.name}。`);
          return;
        }
        const name = studioFileName(kind, project.title);
        const document: SchematicDocument = { offset: project.worldOrigin ?? [0, 0, 0], dataVersion: 3465, blocks: [], warnings: [],
          ...project.document, size: project.size, parts: project.history.parts() };
        const result = await streamBlueprint(kind, document, root, {
          title: project.title, box, clearBeforePlace, signal: scope.signal, boundary,
          source: project.source && { format: project.sourceFormat ?? "schem", bytes: project.source },
          async confirm(losses) {
            checkProjectLiveScope(scope);
            const details = losses.map(loss => `${loss.kind} × ${loss.count} · ${JSON.stringify(loss.samples[0])}`);
            const accepted = await confirmAction([`${name} · 修订 ${project.generation} 将丢失以下数据，仍要导出吗？`, ...details].join("\n"));
            if (accepted) checkProjectLiveScope(scope);
            return accepted;
          },
        });
        const placement = `放置偏移 ${result.offset.join(", ")}`;
        try {
          await updateExports(project.id, { name: result.path, revision: project.generation, warnings: result.warnings,
            command: result.command, scope: placement }, { receipt: { sourceRevision: project.generation,
            byteLength: BigInt(result.bytes), sha256: result.sha256 }, cache: result.blob && { kind, blob: result.blob } });
        } catch {
          if (sessionHandle.isCurrent()) setError("文件已保存，但本机导出记录写入失败。");
        }
        if (exporting.current?.job === job && sessionHandle.isCurrent()) {
          setNotice([`已导出 ${result.path}。`, placement, ...result.warnings, result.command].filter(Boolean).join(" "));
        }
      } catch (error) {
        if (exporting.current?.job === job && sessionHandle.isCurrent()) {
          if (job.signal.aborted || (error as { code?: string }).code === "CANCELLED") setNotice("已取消导出。");
          else setError(kind === "zip" ? worldExportMessage(error) : message(error));
        }
      } finally {
        clearExportJob(job);
      }
    })();
  }

  return { incoming, importJob, exportJob, historyExport, exports, nativeImportChoice, box, setBox, clearBeforePlace, setClearBeforePlace, input, readInput,
    chooseImport, chooseNativeImport, confirmImport, importBlueprintAsset, exportProject, exportFile, saveExport,
    cancelPendingProjectExport, cancelImportPreview, clearDeletedProject };
}
