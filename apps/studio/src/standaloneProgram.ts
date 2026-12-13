import type { Position, SceneBlock, SceneHistory } from "../../../packages/core/src/index.ts";
import type { WorkflowCandidate } from "../../../packages/core/src/workflow.ts";
import { createWorkflowPlot, requiredMacroBounds } from "../../../packages/core/src/workflowPlanning.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { AIR } from "../../../packages/schematic/src/exchange-common.ts";
import {
  expandedProgramExtent, programLimits, recordProgramRegion, validBuildPosition,
  type ProgramDelta, type ProgramRegion, type ProgramScope,
} from "@voxel/workflow-kernel/agentProgramsModel";
import { assertWorkflowWrite, workflowMaterials, workflowWriteTarget, type CompileWorkflowCandidateRequest } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { buildAxes, buildPositionKey, containsBuildPosition, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import { bindWorkflowPalette, workflowCatalogFingerprint } from "@voxel/workflow-kernel/workflowPalette";
import { verifyTemplateEntityChanges } from "@voxel/workflow-kernel/workflowTemplateEntities";
import type { ScopedProgramOptions } from "../../../packages/project-file/src/programRecipe.ts";
import { assertGuideBox, withBuildContext, type BuildContext } from "./buildContext.ts";
import { workflowMarker, type ExecutionRow } from "./workflowExecutionStorage.ts";
import { workflowAvailableCommands } from "./workflowCommandDispatcher.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";
import type { ProjectHead } from "./projectPersistenceProtocol.ts";
import { executeConstruction, exteriorProgramJob } from "./workflowExecution.ts";
import { runWorkflowCandidateWithDiagnostics } from "./agentProgramsV2.ts";

export type WorkflowProgramTarget = { partId: string; guideId: string };
export type StrictProgramSource = { code: string; seed: number; autoConnect: boolean; target: WorkflowProgramTarget };
export type ProgramSnapshot = { build: BuildContext; head: ProjectHead; history: SceneHistory; workflow?: ExecutionRow };

const noSelection = () => new RangeError("There are no writable cells in the active selection.");
const buildPart = ["build"];

function programScope({ build, head }: ProgramSnapshot): ProgramScope {
  const { size, expandable } = head.summary;
  return { size, expandable, projectBounds: buildProjectBounds(size), blocks: build.blocks,
    writeRange: build.writeRange, writeMask: build.writeMask, blockCatalog: build.blockCatalog, templateDataVersion: build.templateDataVersion };
}

function intersect(left: BuildVolume, right: BuildVolume): BuildVolume {
  const min = { ...left.min }, max = { ...left.max };
  for (const axis of buildAxes) {
    min[axis] = Math.max(min[axis], right.min[axis]);
    max[axis] = Math.min(max[axis], right.max[axis]);
    if (min[axis] > max[axis]) throw noSelection();
  }
  return { min, max };
}

function maskBounds(mask: ReadonlySet<string>, limits: BuildVolume, needsBounds: boolean): BuildVolume {
  let bounds: BuildVolume | undefined;
  for (const key of mask) {
    const [x, y, z] = key.split(",").map(Number);
    const point = { x, y, z };
    if (!validBuildPosition(point) || buildPositionKey(point) !== key || !containsBuildPosition(limits, point)) continue;
    if (!needsBounds) return limits;
    if (!bounds) bounds = { min: { ...point }, max: { ...point } };
    else for (const axis of buildAxes) {
      bounds.min[axis] = Math.min(bounds.min[axis], point[axis]);
      bounds.max[axis] = Math.max(bounds.max[axis], point[axis]);
    }
  }
  if (!bounds) throw noSelection();
  return bounds;
}

function writablePlot(scope: ProgramScope) {
  const { expandable, projectBounds, writeRange, writeMask } = scope;
  const limit = programLimits.maxPlotAxis - 1;
  const bounds = expandable ? { min: projectBounds.min, max: { x: limit, y: limit, z: limit } } : projectBounds;
  const range = writeRange ? intersect(bounds, writeRange) : bounds;
  return writeMask ? maskBounds(writeMask, range, !writeRange) : writeRange ? range : projectBounds;
}

function validateGeometry(scope: ProgramScope, macro: NonNullable<ScopedProgramOptions["macro"]>) {
  const size = requiredMacroBounds(macro, scope.size);
  const bounds = buildProjectBounds(size);
  expandedProgramExtent(scope.projectBounds.max, bounds.max);
  const context = { ...scope, projectBounds: scope.expandable ? bounds : scope.projectBounds };
  let maskVisits = 0;
  for (const box of [...macro.guides.flatMap(guide => guide.boxes), ...macro.storeys.map(storey => storey.floor)]) {
    if (scope.writeMask) {
      maskVisits += buildAxes.reduce((volume, axis) => volume * (box.max[axis] - box.min[axis] + 1), 1);
      if (maskVisits > programLimits.maxWrites * 4) throw new RangeError("Macro geometry exceeds the write selection validation budget.");
    }
    assertGuideBox(context, box);
  }
  if (!scope.expandable && !containsBuildPosition(scope.projectBounds, bounds.max)) throw new RangeError("Macro geometry extends outside the project.");
}

/** Build the complete compiler request from the confirmed history and trusted write context. */
export async function standaloneRequest(snapshot: ProgramSnapshot, code: string, seed: number, options: ScopedProgramOptions) {
  const { head, history } = snapshot;
  const scope = programScope(snapshot);
  const plot = writablePlot(scope);
  const { macro, guideId = "plot", materials, allowOverwriteUnowned, autoConnect } = options;
  if (macro) validateGeometry(scope, macro);
  const guides = macro?.guides ?? createWorkflowPlot(scope.size).guides.map(guide => ({ ...guide, boxes: [plot] }));
  const roles = Object.keys(materials ?? {});
  const palette = roles.length ? await bindWorkflowPalette({ brief: "", style: "", components: [], roles }, materials!, scope.blockCatalog) : undefined;
  const catalogHash = palette?.catalogHash ?? await workflowCatalogFingerprint(scope.blockCatalog);
  const request = { code, seed, nodeId: "build.whole", projectId: head.id, baseGeneration: head.generation,
    baseMarker: workflowMarker(history), engine: "scoped_v2", phase: "whole", partId: "build", guideId,
    scope: { ...scope, writeRange: scope.writeRange || scope.writeMask ? plot : null }, scene: { guides, ownership: [], macro },
    palette, allowOverwriteUnowned, autoConnect, replacePart: false,
    ...(scope.expandable && !scope.writeRange && !scope.writeMask && !macro && { expandStandalonePlot: true }),
  } satisfies CompileWorkflowCandidateRequest;
  return { request, catalogHash };
}

function visibleDelta(changes: SceneBlock[], writes: number, max: Position): ProgramDelta {
  if (!integerInRange(writes, changes.length, programLimits.maxWrites) || changes.length > programLimits.maxChanges) {
    throw new Error("The construction worker returned an invalid write count.");
  }
  const parts = new Map<string, ProgramRegion>();
  let extent = max;
  for (const { x, y, z, state } of changes) {
    if (state === AIR) continue;
    const point = { x, y, z };
    extent = expandedProgramExtent(extent, point);
    recordProgramRegion(parts, buildPart, point);
  }
  return { changes, writes, extent, parts: [...parts.values()] };
}

/** Check the isolated candidate before keeping only its net edits and display metadata. */
export async function standaloneDelta(request: CompileWorkflowCandidateRequest, history: SceneHistory, candidate: WorkflowCandidate, writes: number) {
  const { projectId, baseMarker, baseGeneration, nodeId, engine, guideId, partId, scope } = request;
  if (candidate.projectId !== projectId || candidate.baseMarker !== baseMarker || candidate.baseGeneration !== baseGeneration ||
      candidate.nodeId !== nodeId || candidate.engine !== engine || candidate.shellConflictDiff ||
      candidate.baseTemplateEntities || candidate.releasedDraftTemplates || candidate.ownership.length > 1 ||
      candidate.affectedPartIds.length > 1 || candidate.affectedPartIds.some(id => id !== partId) ||
      candidate.ownership.some(part => part.partId !== partId || part.guideId !== guideId || part.engineVersion !== engine ||
        part.historyMarker !== baseMarker || part.seed !== request.seed || part.spans.some(span => span.under.some(layer => layer.partId !== undefined)))) {
    throw new Error("The construction worker returned a candidate for another project, guide, or owner.");
  }
  const target = workflowWriteTarget(request);
  const { compare } = workflowMaterials(scope.blockCatalog, undefined);
  for (const block of candidate.changes) {
    assertWorkflowWrite(scope, block);
    if (!target.contains(block)) throw new Error(`The construction worker wrote outside target guide ${guideId}.`);
    const before = compare(history.blockAt(block)?.state);
    if (!request.allowOverwriteUnowned && before !== AIR && before !== compare(block.state)) {
      throw new Error("The construction worker overwrote an unowned block without permission.");
    }
  }
  const delta = visibleDelta(candidate.changes, writes, scope.projectBounds.max);
  await verifyTemplateEntityChanges([], candidate, history.blockAt.bind(history), scope.blockCatalog, scope.templateDataVersion);
  return delta;
}

export async function strictProgramDelta(snapshot: ProgramSnapshot, source: StrictProgramSource, caller: WorkflowCaller, signal?: AbortSignal) {
  const { head, history, workflow } = snapshot;
  const run = workflow?.run;
  const nodeId = run?.currentInstance;
  const instance = run && nodeId ? workflowInstanceFor(run.graph, nodeId) : undefined;
  if (!workflow || !run || !nodeId || run.preset !== "replication" || instance?.typeId !== "build" || instance.config.phase !== "exterior" ||
      !workflowAvailableCommands(run, caller, { stale: run.baseMarker !== workflowMarker(history) ||
        workflow.execution !== undefined && workflow.execution.generation !== head.generation, hasAttempt: !!workflow.execution?.attempt,
        projectMode: head.summary.workflowMode, layoutRestart: () => false, layoutRepair: () => false })
        .some(command => command.nodeId === nodeId && command.action === "execute" && command.operation === undefined)) {
    throw new Error("Read workflow.get and choose a target at the current strict exterior build node.");
  }
  const scope = programScope(snapshot);
  const { blocks, ...context } = scope;
  const scene = history.workflowState();
  let writes = 0;
  const candidate = await executeConstruction(nodeId, exteriorProgramJob(run, nodeId, source), run,
    withBuildContext(snapshot.build, context), scene, blocks, signal, async (job, jobSignal) => {
      const { candidate, diagnostics } = await runWorkflowCandidateWithDiagnostics(job, jobSignal);
      writes += diagnostics.writes;
      return candidate;
    });
  await verifyTemplateEntityChanges(scene.ownership, candidate, history.blockAt.bind(history), scope.blockCatalog, scope.templateDataVersion);
  signal?.throwIfAborted();
  return { nodeId, delta: visibleDelta(candidate.changes, Math.max(writes, candidate.changes.length), scope.projectBounds.max) };
}
