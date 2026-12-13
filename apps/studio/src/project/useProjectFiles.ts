import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from "react";
import { SceneHistory } from "../../../../packages/core/src/index";
import { createSchematic, type SchematicDocument } from "../../../../packages/schematic/src/index";
import type { BlueprintExportFormat, BlueprintImportFormat } from "../../../../packages/schematic/src/exchange";
import type { PortableProject } from "../../../../packages/project-file/src/index";
import { removeAgentNotes } from "../agentNotes";
import { listExports, updateExports, type ExportRecord } from "../exportJournal";
import { getNativeBridge } from "../nativeBridge";
import { perf } from "../perf.ts";
import { documentMetadataOnly, packStoredProjectForExport, readBlueprint, readBlueprintFile, writeBlueprint, pickDesktopFile, readBrowserFile,
  saveStudioFile, studioFileName, unpackProject, writeWorld, type OutputKind, type ProjectHistoryBudgetItem, type StudioFile } from "../projectFiles";
import { createProjectBundle, listProjects, saveAsset } from "../storage";
import { beginOpen, type OpenMeasurement } from "./sessionPerformance.ts";
import type { OpenProject, Project } from "./useProjectSession.ts";
import type { ProjectSession } from "./useProjectLibrary.ts";

type IncomingProject = { kind: "blueprint"; format: BlueprintImportFormat; title: string; source: Uint8Array; document: SchematicDocument }
  | { kind: "voxelproj"; bundle: PortableProject };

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
  const { run, openProject, persistNew, savedList } = projectActions;
  const projectActionsLocked = () => {
    const { busy, dirty } = projectActions.readBlocked();
    return busy || dirty;
  };
  const [incoming, setIncoming] = useState<IncomingProject>();
  const [clearBeforePlace, setClearBeforePlace] = useState(false);
  const [importJob, setImportJob] = useState<AbortController>();
  const [exportJob, setExportJob] = useState<AbortController>();
  const exporting = useRef<{ id: string; job: AbortController } | undefined>(undefined);
  const [historyExport, setHistoryExport] = useState<{
    job: AbortController; historyError?: string; exceeded: ProjectHistoryBudgetItem[]; settle: (confirmed: boolean) => void;
  }>();
  const [exports, setExports] = useState<ExportRecord[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const importTrigger = useRef<HTMLButtonElement | undefined>(undefined);

  function cancelPendingProjectExport() {
    const active = exporting.current;
    if (!active) return;
    exporting.current = undefined;
    setExportJob(undefined);
    active.job.abort();
  }

  function cancelImportPreview() {
    setIncoming(undefined);
  }

  async function clearDeletedProject(id: string) {
    if (exporting.current?.id === id) exporting.current.job.abort();
    await Promise.all([removeAgentNotes(id), updateExports(id)]);
  }

  function readInput(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = "";
    if (file && !projectActionsLocked()) void run("正在解析文件", async () => previewImport(await readBrowserFile(file)));
  }
  useLayoutEffect(() => () => exporting.current?.job.abort(), []);

  useEffect(() => {
    let active = true;
    setExports([]);
    if (project && exportOptionsOpen) void listExports(project.id).then(rows => { if (active) setExports(rows); }).catch(() => {});
    return () => { active = false; };
  }, [sessionHandle?.id, exportOptionsOpen]);

  async function saveExport(project: Project, kind: OutputKind, title: string, bytes: Uint8Array,
    { warnings, command, scope }: Pick<ExportRecord, "warnings" | "command" | "scope"> = {}) {
    if (!await saveStudioFile(kind, title, bytes)) return false;
    try {
      await updateExports(project.id, { name: studioFileName(kind, title), revision: project.generation, warnings, command, scope }, { kind, bytes });
    } catch {
      if (sessionHandle?.isCurrent()) setError("文件已保存，但本机导出记录写入失败。");
    }
    return true;
  }

  async function previewImport(file: StudioFile | null) {
    if (!file) return;
    const job = new AbortController();
    setImportJob(job);
    try {
      if (file.kind === "voxelproj") {
        setIncoming({ kind: "voxelproj", bundle: await unpackProject(file.bytes, job.signal) });
      } else {
        const { document, canonicalSource } = file.kind === "json"
          ? await readBlueprintFile(file.kind, file.bytes, job.signal)
          : { document: await readBlueprint(file.kind, file.bytes, job.signal), canonicalSource: file.bytes };
        setIncoming({ kind: "blueprint", format: file.kind,
          title: document.title || file.name.slice(0, file.name.lastIndexOf(".")) || "导入的建筑",
          source: canonicalSource, document });
      }
      presentImport(importTrigger.current);
    } catch (error) {
      if (!job.signal.aborted) throw error;
      setNotice("已取消导入。");
    } finally {
      setImportJob(undefined);
    }
  }

  function chooseImport(trigger: HTMLButtonElement) {
    if (projectActionsLocked()) return;
    importTrigger.current = trigger;
    if (!getNativeBridge()) {
      input.current?.click();
      return;
    }
    void run("正在打开文件", async () => {
      const file = await pickDesktopFile();
      if (file) await previewImport(file);
      else requestAnimationFrame(() => trigger.focus({ preventScroll: true }));
    });
  }

  function confirmImport() {
    if (!incoming || projectActionsLocked()) return;
    void run("正在保存导入工程", async () => {
      const opening = perf && beginOpen("import");
      let next: OpenProject;
      if (incoming.kind === "voxelproj") {
        const created = await createProjectBundle(incoming.bundle);
        next = await openProject(created.id, undefined, created.document);
        savedList(next.head);
      } else {
        const { title, source, format, document } = incoming;
        const sourceFormat = format === "schem" || format === "json" ? undefined : format;
        const history = new SceneHistory(document.blocks, document.parts);
        next = await persistNew({ id: crypto.randomUUID(), title, size: document.size, source, sourceFormat,
          document: documentMetadataOnly(document), generation: 0, history });
      }
      activate(next, 0, opening);
      dismissDialog();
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
      const { title, document } = incoming;
      const result = await saveAsset({ projectId:project.id, expectedGeneration:project.generation,
        title:title.slice(0,80), size:document.size, blocks:document.blocks });
      await operation.changed(project.id, result.generation);
      if (!sessionHandle.isCurrent()) return;
      dismissDialog();
      setNotice(`已将「${result.asset.title}」加入当前工程素材库。`);
    } catch (failure) {
      if (sessionHandle.isCurrent()) setError(message(failure));
    } finally { operation.release(); }
  }

  function exportFile(kind: BlueprintExportFormat | "voxelproj" | "zip" = "schem") {
    if (!project || !sessionHandle?.isCurrent() || projectActionsLocked() || exporting.current) return;
    const job = new AbortController();
    exporting.current = { id: project.id, job };
    setExportJob(job);
    dismissDialog();
    setError("");
    setNotice("");

    function confirmCurrentProjectExport(exceeded: ProjectHistoryBudgetItem[], signal?: AbortSignal, historyError?: string): Promise<boolean> {
      if (signal?.aborted || exporting.current?.job !== job || !sessionHandle?.isCurrent()) return Promise.resolve(false);
      return new Promise(resolve => {
        let settled = false;
        const cancel = () => settle(false);
        function settle(confirmed: boolean) {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", cancel);
          setHistoryExport(current => current?.job === job ? undefined : current);
          resolve(confirmed);
        }
        signal?.addEventListener("abort", cancel, { once: true });
        setHistoryExport({ job, exceeded, settle, historyError });
      });
    }

    void (async () => {
      try {
        // Capture the selected revision and its block list before yielding to another edit.
        const result = kind === "voxelproj"
          ? { bytes: await packStoredProjectForExport(project.id, project.generation, confirmCurrentProjectExport, job.signal), warnings: [], command: undefined }
          : kind === "zip" ? await writeWorld(project.title, project.history.blocks(), project.history.workflowState().macro?.front ?? "+z", job.signal)
          : await writeBlueprint(kind, { ...(project.document ?? createSchematic(project.size)), size: project.size, parts: project.history.parts() }, project.history.blocks(),
              { title: project.title, clearBeforePlace: (kind === "mcfunction" || kind === "nbt") && clearBeforePlace }, project.source ? {format:project.sourceFormat ?? "schem",bytes:project.source} : undefined, job.signal);
        if (result.bytes === null) return;
        job.signal.throwIfAborted();
        if (!(await listProjects()).some(row => row.id === project.id)) throw new Error("源工程已删除。");
        job.signal.throwIfAborted();
        const saved = await saveExport(project, kind, project.title, result.bytes, result);
        if (saved && exporting.current?.job === job && sessionHandle.isCurrent()) {
          setNotice([`已导出 ${studioFileName(kind, project.title)}。`, ...result.warnings, result.command].filter(Boolean).join(" "));
        }
      } catch (error) {
        if (exporting.current?.job === job && sessionHandle.isCurrent()) {
          if (job.signal.aborted) setNotice("已取消导出。");
          else setError(message(error));
        }
      } finally {
        if (exporting.current?.job === job) {
          exporting.current = undefined;
          setExportJob(undefined);
        }
      }
    })();
  }

  return { incoming, importJob, exportJob, historyExport, exports, clearBeforePlace, setClearBeforePlace, input, readInput,
    chooseImport, confirmImport, importBlueprintAsset, exportFile, saveExport, cancelPendingProjectExport, cancelImportPreview, clearDeletedProject };
}
