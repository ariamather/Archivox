import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { newProjectSize } from "../scene";
import { listProjectStorage, openProjectStorageEntry, removeProject, setProjectArchived } from "../storage.ts";
import { readProjectHead } from "../projectStore/session.ts";
import { perf } from "../perf.ts";
import type { LegacyReadOnlyReason } from "../projectStore/migration.ts";
import {
  projectDocumentScope, refreshProjectDocumentVisibility, type ProjectLiveScope, checkProjectLiveScope,
} from "../projectStore/scope.ts";
import { authorizeProjectLibraryMutation } from "../projectStore/session.ts";
import { saveProjectDocumentOriginal } from "../projectStore/assets.ts";
import { getProjectStorageOperations } from "../projectStore/binding.ts";
import { sameProjectExpected } from "../projectStore/records.ts";
import { beginOpen, type OpenMeasurement } from "./sessionPerformance.ts";
import type { OpenProject, ProjectList, useProjectSession } from "./useProjectSession.ts";

export type ProjectSession = ReturnType<typeof useProjectSession>;
type ActivateProject = (project: OpenProject, layer?: number, opening?: OpenMeasurement) => unknown;
type LibraryRow = ProjectList[number];
type ReadOnlyRow = { projectId: string; reason: LegacyReadOnlyReason; summary?: LibraryRow };

function emptyProject(title: string) {
  return { kind: "blank" as const, title, size: newProjectSize(), expandable: true };
}

export function useProjectLibraryState() {
  const [projects, setProjects] = useState<ProjectList>([]);
  const [readOnly, setReadOnly] = useState<ReadOnlyRow[]>([]);
  const libraryVersion = useRef(0);
  const libraryRead = useRef(0);
  const updateProjectList = useCallback((next: SetStateAction<ProjectList>) => {
    libraryVersion.current++;
    setProjects(next);
  }, []);
  const noteReadOnly = useCallback((entry: ReadOnlyRow) => {
    libraryVersion.current++;
    setReadOnly(previous => [...previous.filter(row => row.projectId !== entry.projectId), entry]);
  }, []);
  const refreshLibrary = useCallback(async (route?: ProjectLiveScope) => {
    const scope = projectDocumentScope(route);
    const request = ++libraryRead.current;
    const version = libraryVersion.current;
    const catalog = await listProjectStorage(scope);
    checkProjectLiveScope(scope);
    // A read begun before a local commit must not replace its newer project metadata.
    if (request === libraryRead.current && version === libraryVersion.current) {
      setProjects(catalog.projects.map(({ summary }) => summary).sort((a, b) => b.updated - a.updated));
      const legacy = new Map(catalog.projects.filter(entry => entry.authority === "v2").map(({ summary }) => [summary.id, summary]));
      setReadOnly(previous => [...catalog.readOnly, ...previous.filter(row => {
        return row.summary?.generation === legacy.get(row.projectId)?.generation && legacy.has(row.projectId);
      })]);
    }
  }, []);
  return { projects, readOnly, hasEntries: projects.length > 0 || readOnly.length > 0, noteReadOnly, updateProjectList, refreshLibrary };
}

export function useProjectLibraryStatus(open: boolean, libraryBusy: boolean, refreshLibrary: (scope: ProjectLiveScope) => Promise<void>) {
  const [libraryStatus, setLibraryStatus] = useState<{ loading?: boolean; error?: string }>({});
  useEffect(() => {
    if (!open) return;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    setLibraryStatus({ loading: true });
    void refreshLibrary({ signal, verifyCurrent() { signal.throwIfAborted(); } }).then(() => {
      if (!signal.aborted) setLibraryStatus({});
    }, failure => {
      if (!signal.aborted) setLibraryStatus({ error: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => lifetime.abort();
  }, [open, libraryBusy, refreshLibrary]);

  return libraryStatus;
}

export function useProjectLibrary({ session, state: { noteReadOnly, updateProjectList, refreshLibrary }, activate, dismissDialog, clearDeletedProject }: {
  session: ProjectSession;
  state: ReturnType<typeof useProjectLibraryState>;
  activate: ActivateProject;
  dismissDialog: () => void;
  clearDeletedProject: (id: string) => Promise<void>;
}) {
  const { actions: projectActions, project, handle: sessionHandle, setNotice } = session;
  const { run, openProject, persistNew } = projectActions;
  function projectActionsLocked() {
    const { busy, dirty } = projectActions.readBlocked();
    return busy || dirty;
  }

  function createProject(name: string) {
    name = name.trim();
    if (!name) return;
    void run("正在创建工程", async route => {
      const scope = projectDocumentScope(route);
      const opening = perf && beginOpen("create");
      const next = await persistNew(emptyProject(name), scope);
      checkProjectLiveScope(scope);
      activate(next, 0, opening);
      dismissDialog();
    }, { saving: true });
  }

  function renameProject(name: string, freeView: boolean) {
    name = name.trim();
    const previous = sessionHandle?.readProject();
    const blocked = projectActions.readBlocked();
    if (!sessionHandle?.isCurrent() || freeView || blocked.busy || blocked.edit) {
      projectActions.recordEditRejection("rename", "handler");
      return;
    }
    if (!previous || !name) return;
    void projectActions.edit(sessionHandle, "rename", (history, currentTitle = previous.title) => history.stageRetitle(currentTitle, name,
      { label: "重命名工程", author: "user", time: Date.now() }), name);
    dismissDialog();
  }

  function saveCopy(layer: number) {
    void projectActions.saveCopy(sessionHandle, (next, opening) => {
      activate(next, layer, opening);
      dismissDialog();
      setNotice("已保存并打开副本。");
    });
  }

  async function openEntry(id: string, scope: ProjectLiveScope, summary?: LibraryRow) {
    await refreshProjectDocumentVisibility(scope, id);
    const entry = await openProjectStorageEntry(id, scope);
    checkProjectLiveScope(scope);
    if (entry.status === "readOnly") noteReadOnly({ projectId: entry.projectId, reason: entry.reason, summary });
    return entry;
  }

  async function openConfirmed(entry: Awaited<ReturnType<typeof openEntry>>, scope: ProjectLiveScope) {
    if (entry.status === "readOnly") return;
    if (entry.status === "missing") throw new Error("此工程已无法打开。");
    if (entry.head.summary.archived) throw new Error("请恢复这个工程后再打开。");
    const opened = await openProject(entry.head.id, scope.signal, undefined, scope);
    checkProjectLiveScope(scope);
    if (opened.head.refsDigest !== entry.head.refsDigest || !sameProjectExpected(opened.head, entry.head)) {
      throw new Error("工程已更新，请重新打开工程库。");
    }
    return opened;
  }

  async function switchAfterRemoval(id: string, rows: ProjectList | undefined, route: ProjectLiveScope) {
    const scope = projectDocumentScope(route);
    const remaining = [...(rows ?? (await listProjectStorage(scope)).projects.map(({ summary }) => summary))]
      .sort((a, b) => b.updated - a.updated);
    checkProjectLiveScope(scope);
    updateProjectList(remaining);
    if (project?.id !== id || !sessionHandle?.isCurrent()) return;
    for (const row of remaining) {
      if (row.archived) continue;
      const opening = perf && beginOpen("fallback", row.id);
      const entry = await openEntry(row.id, scope, row);
      if (entry.status === "missing") continue;
      const opened = await openConfirmed(entry, scope);
      if (!opened) continue;
      activate(opened, 0, opening);
      return;
    }
    const opening = perf && beginOpen("fallback");
    const empty = await persistNew(emptyProject("未命名建筑"), scope);
    checkProjectLiveScope(scope);
    activate(empty, 0, opening);
  }

  async function writeScope(row: LibraryRow, intent: Parameters<typeof authorizeProjectLibraryMutation>[2], scope: ProjectLiveScope) {
    const entry = await openEntry(row.id, scope, row);
    if (entry.status === "readOnly") return;
    const ops = await getProjectStorageOperations();
    const facts = await ops.readFacts(row.id, scope);
    return authorizeProjectLibraryMutation(scope, row, intent, facts);
  }

  function mutateLibrary(label: string, work: (scope: ProjectLiveScope) => Promise<void>) {
    void run(label, async route => {
      try { await work(projectDocumentScope(route)); }
      catch (error) {
        await refreshLibrary().catch(() => {});
        throw error;
      }
    }, { saving: true });
  }

  function toggleArchive(row: LibraryRow) {
    if (projectActionsLocked()) return;
    mutateLibrary("正在更新工程库", async scope => {
      const archived = !row.archived;
      const write = await writeScope(row, { kind: "setArchived", archived }, scope);
      if (!write) return;
      await setProjectArchived(row.id, row.generation, archived, write);
      const next = await readProjectHead(row.id, scope);
      checkProjectLiveScope(scope);
      if (next) projectActions.announceHead(next);
      if (archived && (!next || next.summary.archived)) await switchAfterRemoval(row.id, undefined, scope);
      await refreshLibrary();
    });
  }

  function deleteProject(row: LibraryRow) {
    if (projectActionsLocked() || !row.archived) return;
    if (!window.confirm("永久删除「" + row.title + "」及其本机素材和任务记录？")) return;
    mutateLibrary("正在删除工程", async scope => {
      const write = await writeScope(row, { kind: "delete" }, scope);
      if (!write) return;
      await removeProject(row.id, row.generation, write);
      checkProjectLiveScope(scope);
      projectActions.announceDeletion(row.id);
      try {
        await clearDeletedProject(row.id);
      } finally {
        await switchAfterRemoval(row.id, undefined, scope);
        await refreshLibrary();
      }
    });
  }

  function openFromLibrary(row: LibraryRow) {
    if (projectActionsLocked()) return;
    void run("正在打开工程", async route => {
      const scope = projectDocumentScope(route);
      const opening = perf && beginOpen("library", row.id);
      const opened = await openConfirmed(await openEntry(row.id, scope, row), scope);
      if (!opened) return;
      activate(opened, row.id === "starter" ? 2 : 0, opening);
      dismissDialog();
    });
  }

  function retrieveOriginal(row: ReadOnlyRow) {
    if (projectActionsLocked()) return;
    void run("正在取回原件", async route => {
      const scope = projectDocumentScope(route);
      const entry = await openEntry(row.projectId, scope, row.summary);
      if (entry.status !== "readOnly") throw new Error("工程状态已变化，请重新打开工程库。");
      const original = await entry.readSource();
      checkProjectLiveScope(scope);
      if (!original?.source) throw new Error("此只读工程没有可取回的原件。");
      await saveProjectDocumentOriginal(original.title, original.sourceFormat ?? "schem", original.source, scope);
    });
  }

  return { projectActionsLocked, createProject, renameProject, saveCopy, openFromLibrary, toggleArchive, deleteProject, switchAfterRemoval,
    retrieveOriginal };
}
