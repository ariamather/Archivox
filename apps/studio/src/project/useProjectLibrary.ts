import { useCallback, useEffect, useRef, useState, type SetStateAction } from "react";
import { SceneHistory } from "../../../../packages/core/src/index";
import { demoSize } from "../scene";
import { listProjects, readProjectHead, removeProject, setProjectArchived } from "../storage";
import { perf } from "../perf.ts";
import { beginOpen, type OpenMeasurement } from "./sessionPerformance.ts";
import type { OpenProject, ProjectList, useProjectSession } from "./useProjectSession.ts";

export type ProjectSession = ReturnType<typeof useProjectSession>;
type ActivateProject = (project: OpenProject, layer?: number, opening?: OpenMeasurement) => unknown;

function emptyProject(title: string) {
  return { id: crypto.randomUUID(), title, size: demoSize, generation: 0, history: new SceneHistory(), expandable: true };
}

export function useProjectLibraryState() {
  const [projects, setProjects] = useState<ProjectList>([]);
  const libraryVersion = useRef(0);
  const libraryRead = useRef(0);
  const updateProjectList = useCallback((next: SetStateAction<ProjectList>) => {
    libraryVersion.current++;
    setProjects(next);
  }, []);
  const refreshLibrary = useCallback(async () => {
    const request = ++libraryRead.current;
    const version = libraryVersion.current;
    const rows = await listProjects();
    // A read begun before a local commit must not replace its newer project metadata.
    if (request === libraryRead.current && version === libraryVersion.current) {
      setProjects(rows.sort((a, b) => b.updated - a.updated));
    }
  }, []);
  return { projects, updateProjectList, refreshLibrary };
}

export function useProjectLibraryStatus(open: boolean, libraryBusy: boolean, refreshLibrary: () => Promise<void>) {
  const [libraryStatus, setLibraryStatus] = useState<{ loading?: boolean; error?: string }>({});
  useEffect(() => {
    if (!open) return;
    let active = true;
    setLibraryStatus({ loading: true });
    void refreshLibrary().then(() => {
      if (active) setLibraryStatus({});
    }, failure => {
      if (active) setLibraryStatus({ error: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => { active = false; };
  }, [open, libraryBusy, refreshLibrary]);

  return libraryStatus;
}

export function useProjectLibrary({ session, state: { updateProjectList, refreshLibrary }, activate, dismissDialog, clearDeletedProject }: {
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
    void run("正在创建工程", async () => {
      const opening = perf && beginOpen("create");
      const next = await persistNew(emptyProject(name));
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

  async function switchAfterRemoval(id: string, rows?: ProjectList) {
    const remaining = (rows ?? await listProjects()).sort((a, b) => b.updated - a.updated);
    updateProjectList(remaining);
    if (project?.id !== id) return;
    const active = remaining.find((entry) => !entry.archived);
    const opening = perf && beginOpen("fallback", active?.id);
    if (active) activate(await openProject(active.id), 0, opening);
    else {
      const empty = await persistNew(emptyProject("未命名建筑"));
      activate(empty, 0, opening);
    }
  }

  function toggleArchive(row: ProjectList[number]) {
    if (projectActionsLocked()) return;
    void run("正在更新工程库", async () => {
      await setProjectArchived(row.id, row.generation, !row.archived);
      const next = await readProjectHead(row.id);
      if (next) projectActions.announceHead(next);
      if (!row.archived) await switchAfterRemoval(row.id);
      else await refreshLibrary();
    }, { saving: true });
  }

  function deleteProject(row: ProjectList[number]) {
    if (projectActionsLocked()) return;
    if (!window.confirm("永久删除「" + row.title + "」及其本机素材和任务记录？")) return;
    void run("正在删除工程", async () => {
      await removeProject(row.id, row.generation);
      projectActions.announceDeletion(row.id);
      try {
        await clearDeletedProject(row.id);
      } finally {
        await switchAfterRemoval(row.id);
      }
    }, { saving: true });
  }

  function openFromLibrary(row: ProjectList[number]) {
    if (projectActionsLocked()) return;
    void run("正在打开工程", async () => {
      const opening = perf && beginOpen("library", row.id);
      activate(await openProject(row.id), row.id === "starter" ? 2 : 0, opening);
      dismissDialog();
    });
  }

  return { projectActionsLocked, createProject, renameProject, saveCopy, openFromLibrary, toggleArchive, deleteProject, switchAfterRemoval };
}
