import { compareBuildPositions } from "@voxel/workflow-kernel/buildInspection";
import { createHash } from "node:crypto";
import { SceneHistory, shellLockPartIds, validateWorkflowSceneState } from "../../packages/core/src/index.ts";
import { evaluateInspection, inspectionRules } from "../../packages/core/src/workflow.ts";
import { compileWorkflowBatch, materializeWorkflowBlocks } from "@voxel/workflow-kernel/workflowCandidateBatch";
import { inspectWorkflowCandidate } from "@voxel/workflow-kernel/workflowInspection";
import { compileNodeJob } from "./compiler.mjs";
import { withBuildHistoryPin } from "./project-v6-build.mjs";
import { openFitoutHistory } from "./project-v6-fitout.mjs";
import { requireWritableProject, withNodeProject } from "./project-v6.mjs";
import { plotBounds } from "./recipe.mjs";
import { inspectionStageContext, readWorkflowStage } from "./workflow-stages.mjs";

export function structureFingerprint(blocks, { ordered = false } = {}) {
  const hash = createHash("sha256");
  for (const { x, y, z, state, entity } of ordered ? blocks : [...blocks].sort(compareBuildPositions)) {
    hash.update(JSON.stringify([x, y, z, state, entity ? Buffer.from(entity).toString("base64") : null]) + "\n");
  }
  return hash.digest("hex");
}

export function inspectBuild(project, blocks, scene, candidate, {
  inspection, palette, previews, delivery = { kind: "structure" }, source = "candidate", resourceFingerprint,
  stage = readWorkflowStage(candidate.nodeId),
} = {}) {
  const { phase, reviewId: nodeId, repair } = stage;
  let evidence;
  try {
    evidence = inspectWorkflowCandidate({ candidate, nodeId, phase, repair: repair ?? { build: nodeId },
      size: project.size, blocks, macro: scene.macro, interior: scene.interior ?? scene.interiorPlan,
      inspection, palette, previews, delivery, source, resourceFingerprint });
  } catch (error) {
    evidence = { candidateId: candidate.candidateId, nodeId,
      coverage: { complete: false, visited: 0 }, issues: [], views: [],
      counts: Object.fromEntries(inspectionRules.map(rule => [rule, 0])),
      evidenceError: error instanceof Error ? error.message : String(error) };
  }
  if (!repair) evidence.issues = evidence.issues.map(({ repairNode, ...issue }) => issue);
  if (evidence.emptyBuild) evidence.buildError = "The build contains no non-air blocks.";
  const report = { ...evidence, delivery, structureHash: structureFingerprint(blocks), blockCount: blocks.length,
    stage: inspectionStageContext(stage), source, inspection, palette, resourceFingerprint };
  return { ...report, verdict: evaluateInspection(report, inspection, source) };
}

function bindInterior(layout, baseMarker) {
  if (!layout) throw new Error("Interior construction requires an interior layout");
  return { ...layout, baseMarker: layout.baseMarker ?? baseMarker,
    permits: (layout.permits ?? []).map(p => ({ ...p, baseMarker: p.baseMarker ?? baseMarker })) };
}

async function compileSeed(recipe, seed, resources, { timeoutMs, batchTimeoutMs, signal }, history, importedTitle) {
  const { size, projectId, palette, macro, imported } = recipe;
  const title = recipe.title + " " + seed;
  let scene = history.workflowState();
  let blocks = history.blocks();
  let baseMarker = imported?.marker ?? "base";
  if (imported) {
    const prior = history.workflowState();
    if (prior.shellLock || !blocks.some(({ state }) => !/^(?:minecraft:)?(?:air|cave_air|void_air)$/u.test(state))) {
      throw new Error("imported_fitout requires a nonempty project without a shell lock");
    }
    const interiorPlan = bindInterior(recipe.interior, baseMarker);
    scene = validateWorkflowSceneState({ macro, interiorPlan, guides: [...macro.guides, ...interiorPlan.guides],
      ownership: prior.ownership }, size);
  }
  const exteriorGuideIds = macro.guides.map(guide => guide.guideId);
  let exteriorPartIds = [];
  let candidate;
  let candidateStage;
  const policy = { ...resources, inspection: recipe.inspection, palette, delivery: recipe.delivery };
  function inspect() {
    return inspectBuild({ size }, blocks, scene, candidate, { ...policy, stage: candidateStage });
  }
  function capture(report) {
    const project = { sourceProjectId: projectId, sourceRevision: history.version, title, size };
    return { project, blocks, report: { ...report, seed, projectId, revision: project.sourceRevision } };
  }
  for (const stage of recipe.stages) {
    signal?.throwIfAborted();
    const workflow = readWorkflowStage(stage.nodeId, recipe.template ?? stage.template ?? undefined);
    const interiorStage = workflow.phase === "interior";
    if (interiorStage && !scene.shellLock && !imported) {
      if (!candidateStage) throw new Error("Interior construction requires a preceding shell build");
      const report = inspect();
      if (!report.verdict.eligible) return capture(report);
      if (!exteriorPartIds.length) {
        report.buildError = "Interior construction requires a shell with visible, owned non-air blocks.";
        report.evidenceError = report.buildError;
        report.verdict = evaluateInspection(report, policy.inspection, "candidate");
        return capture(report);
      }
      const shellLock = { baseMarker, partIds: exteriorPartIds };
      const interior = bindInterior(recipe.interior, baseMarker);
      scene = validateWorkflowSceneState({ ...scene, shellLock, interior, guides: [...macro.guides, ...interior.guides] }, size);
    }
    if (!interiorStage && scene.shellLock) throw new Error("A shell build cannot follow interior construction");
    candidateStage = workflow;
    const shellBaseline = imported && { source: "imported_shell", marker: imported.marker };
    const { interiorPlan, ...baseScene } = scene;
    const executionScene = imported ? { ...baseScene, interior: interiorPlan, importedShellMarker: imported.marker } : scene;
    candidate = await compileWorkflowBatch({ ...stage, nodeId: workflow.nodeId, scene: executionScene, shellBaseline, projectId, seed, palette, baseMarker,
      baseGeneration: history.version, engine: "scoped_v2", phase: workflow.phase,
      scope: { size, projectBounds: plotBounds(size), writeRange: null, blocks, blockCatalog: resources.blockCatalog } },
    signal, (request, signal) => compileNodeJob(request, signal, timeoutMs), batchTimeoutMs);
    if (candidate.shellConflictDiff) throw new Error("Imported shell changes require approval in Studio");
    blocks = materializeWorkflowBlocks(blocks, candidate.changes);
    scene = { ...scene, ownership: candidate.ownership };
    if (recipe.interior && !interiorStage) {
      exteriorPartIds = shellLockPartIds(scene.ownership, exteriorGuideIds, [...exteriorPartIds, ...candidate.affectedPartIds]);
    }
    baseMarker = candidate.candidateId;
    const titleChange = importedTitle && importedTitle !== title ? { before: importedTitle, after: title } : undefined;
    history.applyWorkflow(candidate.changes, scene, { author: "agent", marker: baseMarker, ...(titleChange && { title: titleChange }) });
    importedTitle = undefined;
  }
  return capture(inspect());
}

async function finishLiveBuild(result, history, legacy, signal, publish, source) {
  if (publish) {
    const project = { ...legacy, ...result.project, assets: legacy?.assets ?? [] };
    await withBuildHistoryPin(project, history, signal, pin => publish(pin, result.report, source));
    return result;
  }
  // In-process parity callers still consume the v1 snapshot returned by buildSeed.
  const snapshot = history.exportSnapshot();
  const project = { ...legacy, ...result.project, snapshot, assets: legacy?.assets ?? [] };
  if (legacy?.recipes) {
    const markers = new Set(snapshot.entryMeta?.map(({ meta }) => meta.marker));
    project.recipes = legacy.recipes.filter(({ marker }) => markers.has(marker));
  }
  return { ...result, project };
}

export async function buildSeed(recipe, seed, resources = {}, limits = {}) {
  const { signal, publish } = limits;
  const { imported, size, macro } = recipe;
  if (!imported) {
    const scene = validateWorkflowSceneState({ guides: macro.guides, macro, ownership: [] }, size);
    const history = new SceneHistory([], [], scene);
    const result = await compileSeed(recipe, seed, resources, limits, history);
    return finishLiveBuild(result, history, undefined, signal, publish);
  }
  function checkReceipt({ sha256 }) {
    if (imported.marker !== "macro:" + sha256) throw new Error("Imported project SHA-256 changed after recipe loading");
  }
  return withNodeProject(imported.path, { signal, checkReceipt }, async (opened, source) => {
    requireWritableProject(opened);
    if (opened.version === 5) {
      const history = SceneHistory.fromSnapshot(opened.project.snapshot);
      const result = await compileSeed(recipe, seed, resources, limits, history, opened.project.title);
      return finishLiveBuild(result, history, opened.project, signal, publish, source);
    }
    const history = await openFitoutHistory(opened, recipe.title + " " + seed, signal);
    const result = await compileSeed(recipe, seed, resources, limits, history);
    if (publish) await history.withPin(result.project, pin => publish(pin, result.report, source));
    return result;
  });
}
