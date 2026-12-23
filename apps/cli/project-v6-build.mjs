import { historyToken } from "../../packages/core/src/historySteps.ts";
import { V6_HISTORY_CHECKPOINT, V6_HISTORY_STEP, writeV6HistoryCheckpoint, writeV6HistoryStep } from "../../packages/project-file/src/v6History.ts";
import { writeV6ProjectNamedParts, writeV6ProjectRoot } from "../../packages/project-file/src/v6ProjectHistory.ts";
import { V6_SIDE_DATA_TYPE, writeV6SideRefs } from "../../packages/project-file/src/v6SideRecords.ts";
import { createWorkflowIndexWriter } from "../../packages/project-file/src/v6Workflow.ts";
import { isRecipeMarker, stageProjectManifest, withStagedProject } from "./project-v6.mjs";

/** Export the confirmed live history once, after all seed stages have settled. */
export function withBuildHistoryPin(project, history, signal, use) {
  return withStagedProject(undefined, signal, async intern => {
    const replay = history.replaySource();
    const stop = signal ?? { throwIfAborted() {} };
    const options = { signal };
    const baseId = replay.versionId(0);
    const base = await replay.readCheckpoint(baseId, stop);
    const head = history.head;
    const baseRoot = await writeV6ProjectRoot(base.root, intern, options);
    const writer = createWorkflowIndexWriter(intern);
    const baseWorkflowIndex = await writer.write(base.metadata.workflow);
    const baseParts = await writeParts([...base.metadata.parts.values()]);
    const workflowRefs = new Map();
    const checkpoints = [];
    const markers = new Set();
    let baseTitle, cursorRecipeMarker;
    const segments = head.latestVersion
      ? await writeV6SideRefs(steps(), intern, { ...options, expectedType: V6_HISTORY_STEP })
      : undefined;
    const currentRoot = head.cursor ? await writeV6ProjectRoot(history.capture(historyToken(project.sourceProjectId, head)), intern, options) : baseRoot;
    const workflowIndex = head.cursor ? await writer.write(history.workflowRef()) : baseWorkflowIndex;
    const parts = head.cursor ? await writeParts(history.parts()) : baseParts;
    const branch = { ...head, baseId, baseTitle: baseTitle ?? project.title, baseRoot, currentRoot, baseWorkflowIndex, workflowIndex,
      redo: head.latestVersion - head.cursor, headEditId: head.cursor ? replay.versionId(head.cursor) : null,
      latestEditId: head.latestVersion ? replay.versionId(head.latestVersion) : null,
      ...(baseParts && { baseParts }), ...(parts && { parts }), ...(segments && { segments }),
      ...(checkpoints.length && { checkpoints: await writeV6SideRefs(checkpoints, intern, { ...options, expectedType: V6_HISTORY_CHECKPOINT }) }),
      ...(workflowRefs.size && { workflowRefs: await writeV6SideRefs(workflowRefs.values(), intern, { ...options, expectedType: V6_SIDE_DATA_TYPE }) }) };
    const { recipes } = project;
    const manifest = await stageProjectManifest({ ...project, ...(recipes && { recipes: recipes.filter(({ marker }) => markers.has(marker)) }) },
      branch, intern, signal, marker => markers.has(marker));
    return { manifest, cursorRecipeMarker };

    function writeParts(parts) {
      return parts.length ? writeV6ProjectNamedParts(parts, project.size, intern, options) : undefined;
    }

    async function writeWorkflow(state) {
      const ref = await writer.write(state);
      workflowRefs.set(ref.hash, ref);
      return ref.hash;
    }

    async function* steps() {
      for (let version = 1; version <= head.latestVersion; version++) {
        const id = replay.versionId(version);
        const step = await replay.readStep(id, stop);
        const { marker, title } = step.metadata.entry ?? {};
        if (title) baseTitle ??= title.before;
        if (isRecipeMarker(marker)) {
          markers.add(marker);
          if (version <= head.cursor) cursorRecipeMarker = marker;
        }
        yield await writeV6HistoryStep(step, intern, writeWorkflow, options);
        const point = await replay.readCheckpoint(id, stop);
        if (point) {
          const root = await writeV6ProjectRoot(point.root, intern, options);
          checkpoints.push(await writeV6HistoryCheckpoint(point, root, intern, writeWorkflow, options));
        }
      }
    }
  }, use);
}
