import { exportWorkflowState, prepareStep } from "../../packages/core/src/historySteps.ts";
import {
  readV6HistoryCheckpoint, readV6HistoryStep, V6_HISTORY_CHECKPOINT, V6_HISTORY_STEP, writeV6HistoryStep,
} from "../../packages/project-file/src/v6History.ts";
import { writeV6ProjectAssets } from "../../packages/project-file/src/v6ProjectAssets.ts";
import { writeV6ProjectRoot } from "../../packages/project-file/src/v6ProjectHistory.ts";
import { readV6SideRefs, V6_SIDE_DATA_TYPE, writeV6SideRefs } from "../../packages/project-file/src/v6SideRecords.ts";
import { createWorkflowIndexWriter, readWorkflowIndex } from "../../packages/project-file/src/v6Workflow.ts";
import { projectRootBlocks, readProjectCursorRoot, requireWritableProject, withStagedProject } from "./project-v6.mjs";

/** Fit-out appends at the verified cursor without rebuilding its imported history as a snapshot. */
export async function openFitoutHistory(opened, title, signal) {
  requireWritableProject(opened);
  if (opened.manifest.mode === "current" && opened.manifest.recipes && !opened.baseRecipe) {
    throw new Error("Cannot retain the current-only project's recipes as a verified base link");
  }
  let head = opened.manifest;
  let root = await readProjectCursorRoot(opened, signal);
  let metadata = opened.history.current;
  let parentId = head.headEditId ?? head.baseId;
  const steps = [];
  return {
    get version() { return head.cursor; },
    blocks() { return projectRootBlocks(root); },
    workflowState() { return exportWorkflowState(metadata.workflow); },
    applyWorkflow(blocks, workflow, meta) {
      signal?.throwIfAborted();
      const before = metadata.title ?? opened.manifest.title;
      if (before !== title) meta = { ...meta, title: { before, after: title } };
      const stepId = `fitout-${opened.manifestRef.hash}:${head.cursor + 1}`;
      const prepared = prepareStep(root, head, { blocks, workflow, meta }, { metadata, parentId, stepId });
      steps.push(prepared.step);
      head = prepared.to;
      root = prepared.afterRoot;
      metadata = prepared.state;
      parentId = stepId;
    },
    withPin(project, use) {
      return withStagedProject(opened, signal, async intern => ({
        manifest: await fitoutManifest(opened, project, { head, root, metadata, parentId, steps }, intern, signal),
        cursorRecipeMarker: opened.cursorRecipeMarker,
      }), use);
    },
  };
}

async function* listedRefs(opened, root, type, signal) {
  if (root) yield* readV6SideRefs(root, opened.readRecord, { expectedType: type, signal });
}

function retainedHistory(opened, workflowRefs, signal) {
  const { cursor, redo, segments, checkpoints } = opened.manifest;
  const options = { signal };
  async function resolveWorkflow(hash) {
    const { header } = await opened.readRecordByHash(hash);
    workflowRefs.set(hash, header);
    return readWorkflowIndex(hash, opened.readRecordByHash);
  }
  return {
    async *steps() {
      if (!cursor) return;
      let version = 0;
      for await (const ref of listedRefs(opened, segments, V6_HISTORY_STEP, signal)) {
        if (redo) await readV6HistoryStep(ref, opened.readRecord, resolveWorkflow, options);
        yield ref;
        if (++version === cursor) return;
      }
    },
    async *checkpoints() {
      for await (const ref of listedRefs(opened, checkpoints, V6_HISTORY_CHECKPOINT, signal)) {
        if (redo) {
          const point = await readV6HistoryCheckpoint(ref, opened.readRecord, hash => readWorkflowIndex(hash, opened.readRecordByHash), options);
          if (point.version > cursor) return;
          // A retained checkpoint's workflow is also the base workflow or is introduced by a retained step.
        }
        yield ref;
      }
    },
  };
}

async function retainedRecipes(opened, intern, signal) {
  const { recipes, redo, cursor, size } = opened.manifest;
  if (!recipes) return;
  if (!redo) return recipes;
  const hasRecipeMarker = marker => marker === opened.baseRecipe?.marker || opened.history.recipeMarkerVersion(marker) <= cursor;
  async function* retained() {
    for await (const link of opened.assets.recipes) if (hasRecipeMarker(link.marker)) yield link;
  }
  return (await writeV6ProjectAssets({ mode: "full", size, recipes: retained() }, intern, { signal, hasRecipeMarker })).recipes;
}

async function fitoutManifest(opened, project, changes, intern, signal) {
  const base = opened.manifest;
  const { baseParts, baseTitle, baseWorkflowIndex, checkpoints: originalCheckpoints, recipes: originalRecipes,
    workflowRefs: originalWorkflowRefs, ...initial } = base;
  const { head, root, metadata, parentId, steps } = changes;
  const workflowRefs = new Map();
  if (!base.redo) {
    for await (const ref of listedRefs(opened, originalWorkflowRefs, V6_SIDE_DATA_TYPE, signal)) workflowRefs.set(ref.hash, ref);
  }
  const retained = retainedHistory(opened, workflowRefs, signal);
  const writer = createWorkflowIndexWriter(intern);
  const segments = await writeV6SideRefs(allSteps(), intern, { expectedType: V6_HISTORY_STEP, signal });
  const checkpoints = base.redo && originalCheckpoints
    ? await writeV6SideRefs(retained.checkpoints(), intern, { expectedType: V6_HISTORY_CHECKPOINT, signal })
    : originalCheckpoints;
  const recipes = originalRecipes && await retainedRecipes(opened, intern, signal);
  const currentRoot = await writeV6ProjectRoot(root, intern, { signal });
  const parts = base.mode === "full" ? baseParts : base.parts;
  const workflow = base.mode === "full" ? baseWorkflowIndex : base.workflowIndex;
  const manifest = { ...initial, ...project, ...head, mode: "full", redo: 0, headEditId: parentId, latestEditId: parentId, segments,
    baseTitle: baseTitle ?? base.title, currentRoot, ...(parts && { baseParts: parts }), ...(workflow && { baseWorkflowIndex: workflow }),
    ...(checkpoints && { checkpoints }), ...(recipes && { recipes }),
    workflowIndex: await writer.write(metadata.workflow),
    ...(workflowRefs.size && { workflowRefs: await writeV6SideRefs(workflowRefs.values(), intern, { expectedType: V6_SIDE_DATA_TYPE, signal }) }) };
  if (base.mode === "current" && opened.baseRecipe) {
    const { withV6BaseRecipe } = await import("../../packages/project-file/src/v6Manifest.ts");
    return withV6BaseRecipe(manifest, opened.baseRecipe);
  }
  return manifest;

  async function* allSteps() {
    yield* retained.steps();
    for (const step of steps) {
      yield await writeV6HistoryStep(step, intern, async state => {
        const ref = await writer.write(state);
        workflowRefs.set(ref.hash, ref);
        return ref.hash;
      }, { signal });
    }
  }
}
