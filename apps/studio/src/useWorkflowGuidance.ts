import { useCallback, useEffect, useRef, useState } from "react";
import { builtinGuidanceSkills, resolveNodeGuidanceDraft, type BuiltinGuidanceSkill } from "../../../packages/core/src/skills/builtins.ts";
import type { GuidanceNodeDraft } from "../../../packages/core/src/skills/guidance.ts";
import type { WorkflowInstanceId, WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import { errorText } from "./workflowBoardModel.ts";
import { readGuidanceState, saveNodeGuidance, type GuidanceState } from "./skills/storage.ts";

type Edit = { draft: GuidanceNodeDraft; revision: number; blobs: GuidanceState["blobs"] };

export function useWorkflowGuidance(projectId: string, open: boolean) {
  const [state, setState] = useState<GuidanceState & { builtins: readonly BuiltinGuidanceSkill[] }>();
  const [edits, setEdits] = useState(() => new Map<WorkflowInstanceId, Edit>());
  const [problem, setProblem] = useState("");
  const request = useRef(0);
  const reload = useCallback(async () => {
    const sequence = ++request.current;
    try {
      const [latest, builtins] = await Promise.all([readGuidanceState(projectId), builtinGuidanceSkills()]);
      if (sequence === request.current) {
        setState({ ...latest, builtins });
        setProblem("");
      }
    } catch (error) {
      if (sequence === request.current) setProblem(errorText(error));
      throw error;
    }
  }, [projectId]);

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
    try {
      await saveNodeGuidance(projectId, id, edit.draft, edit.revision, "user");
    } catch (error) {
      await reload().catch(() => {});
      throw error;
    }
    await reload().catch(() => {});
    setEdits(previous => {
      if (previous.get(id) !== edit) return previous;
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }

  return { state, edits, savedDraft, change, discard, rebase, save, reload, problem };
}

export type WorkflowGuidanceModel = ReturnType<typeof useWorkflowGuidance>;
