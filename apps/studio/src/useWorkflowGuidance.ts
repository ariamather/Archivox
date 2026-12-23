import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { builtinGuidanceSkills, resolveNodeGuidanceDraft, type BuiltinGuidanceSkill } from "../../../packages/core/src/skills/builtins.ts";
import type { GuidanceNodeDraft } from "../../../packages/core/src/skills/guidance.ts";
import type { WorkflowInstanceId, WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import { errorText } from "./workflowBoardModel.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { deleteLibrarySkill, readGuidanceState, saveLibrarySkill, saveNodeGuidance, type GuidanceState, type SkillInput } from "./skills/storage.ts";

type Edit = { draft: GuidanceNodeDraft; revision: number; blobs: GuidanceState["blobs"] };

export function useWorkflowGuidance(projectId: string, open: boolean, bindReadScope: (signal?: AbortSignal) => ProjectLiveScope) {
  const [state, setState] = useState<GuidanceState & { builtins: readonly BuiltinGuidanceSkill[] }>();
  const [edits, setEdits] = useState(() => new Map<WorkflowInstanceId, Edit>());
  const [problem, setProblem] = useState("");
  const request = useRef(0);
  const lifetime = useRef<AbortController>(undefined);
  useLayoutEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    lifetime.current = controller;
    return () => { controller.abort(); lifetime.current = undefined; ++request.current; };
  }, [open, projectId, bindReadScope]);

  const bind = useCallback(() => {
    if (!lifetime.current) throw new Error("工作流画板已关闭。");
    return bindReadScope(lifetime.current.signal);
  }, [bindReadScope]);

  const load = useCallback(async (scope: ProjectLiveScope) => {
    const sequence = ++request.current;
    try {
      const [latest, builtins] = await Promise.all([readGuidanceState(projectId, true, scope), builtinGuidanceSkills()]);
      checkProjectLiveScope(scope);
      if (sequence === request.current) {
        setState({ ...latest, builtins });
        setProblem("");
      }
    } catch (error) {
      if (sequence === request.current && !scope.signal.aborted) setProblem(errorText(error));
      throw error;
    }
  }, [projectId]);
  const reload = useCallback(async () => load(bind()), [bind, load]);

  useEffect(() => {
    if (!open) return;
    const refresh = () => void reload().catch(() => {});
    refresh();
    window.addEventListener("focus", refresh);
    return () => { ++request.current; window.removeEventListener("focus", refresh); };
  }, [open, reload]);

  function savedDraft(id: WorkflowInstanceId, typeId: WorkflowTypeId) {
    return resolveNodeGuidanceDraft(state?.nodes ?? {}, id, typeId, state?.builtins ?? []);
  }

  function change(id: WorkflowInstanceId, draft: GuidanceNodeDraft) {
    if (!state) return;
    setEdits(previous => {
      const edit = previous.get(id);
      // Unsaved mounts retain their preview if the library entry changes before the draft is saved.
      const blobs = Object.fromEntries(draft.skills.flatMap(({ contentHash }) => {
        const version = state.blobs[contentHash] ?? edit?.blobs[contentHash];
        return version ? [[contentHash, version]] : [];
      }));
      return new Map(previous).set(id, { draft, revision: edit?.revision ?? state.guidanceRevision, blobs });
    });
  }

  function discard(id: WorkflowInstanceId) {
    setEdits(previous => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  function rebase(id: WorkflowInstanceId) {
    if (!state) return;
    setEdits(previous => {
      const edit = previous.get(id);
      return edit ? new Map(previous).set(id, { ...edit, revision: state.guidanceRevision }) : previous;
    });
  }

  async function save(id: WorkflowInstanceId) {
    const edit = edits.get(id);
    if (!edit) return;
    const scope = bind();
    try {
      await saveNodeGuidance(projectId, id, edit.draft, edit.revision, "user", scope);
    } catch (error) {
      await load(scope).catch(() => {});
      throw error;
    }
    await load(scope).catch(() => {});
    checkProjectLiveScope(scope);
    setEdits(previous => {
      if (previous.get(id) !== edit) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  async function saveSkill(skill: SkillInput) {
    const scope = bind();
    await saveLibrarySkill(skill, "user", projectId, scope);
    await load(scope);
  }

  async function deleteSkill(id: string) {
    const scope = bind();
    await deleteLibrarySkill(id, "user", projectId, scope);
    await load(scope);
  }

  return { state, edits, savedDraft, change, discard, rebase, save, reload, saveSkill, deleteSkill, problem };
}

export type WorkflowGuidanceModel = ReturnType<typeof useWorkflowGuidance>;
