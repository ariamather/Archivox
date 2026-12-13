import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { asHex } from "../../../packages/core/src/workflowEvidenceId.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { ShellDiffApproval } from "../../../packages/core/src/workflowShellConflict.ts";
import { analyzeWorkflowRunGraph, workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { maxPlotAxis, maxPlotCells } from "../../../packages/agent-tools/src/build-limits.ts";
import { defaultWorkflowMaxRetries, inspectionLevels, inspectionRules, maxWorkflowRetries,
  createWorkflowWaiver, runInspectionVerdict, resolveInspectionSettings, validateWorkflowDelivery, workflowArtifactForNode, workflowHumanApproval,
  workflowReferenceFor, workflowReferenceNode, workflowRootScope, workflowRunScope, type InspectionRule, type MacroSpatialSpec, type WorkflowArtifact, type WorkflowCommand,
  type WorkflowBuildNode, type WorkflowCandidate, type WorkflowCommitNode, type WorkflowNodeId, type WorkflowNodeState,
  type WorkflowPreset, type WorkflowReferenceArtifact, type WorkflowRun, type WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { isNonBlankText, isWorkflowObject, choice, containsPoint, covers, integer, object } from "../../../packages/core/src/workflowGeometry.ts";
import { interiorMatchesShell, requiredMacroBounds, validateMacroSpatialSpec } from "../../../packages/core/src/workflowPlanning.ts";
import { workflowCommandActions, workflowModuleGate, workflowModuleRegistry, type NodeInstance, type WorkflowArtifactValidationContext, type WorkflowTypeId } from "../../../packages/core/src/workflowModules/index.ts";
import { createTemplateGraph } from "../../../packages/core/src/workflowTemplates.ts";
import type { ReplicationAcceptance, ReplicationApprovalActor, ReplicationHashes } from "../../../packages/core/src/workflowReplicationTypes.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { workflowPolicyPreset, workflowShellSourceFor, readWorkflowGraph, workflowInstanceFor, workflowUsesPlot,
  type WorkflowGraph, type WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";
import { compareBuildPositions, buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import { WorkflowInputError, type WorkflowCaller } from "./workflowEndpoint.ts";
import { isWorkflowAutomaticApproval, isWorkflowCaller, type WorkflowAutomaticApproval } from "./workflowApprovalAuthority.ts";
import type { GuidanceBindings, GuidanceCapture } from "./workflowGuidanceBinding.ts";
import { assertWorkflowGateCommand, workflowEffectiveGate, workflowInitialBreakpoint, workflowNeedsCheckedLayout } from "./workflowHumanGate.ts";
import { applyReferenceTransition, applyReplicationRerun, recordStrictShell, requireReplicationApproval, requireReplicationRun, requireStrictShell,
  rerunInspectionReview, validateReplicationStage } from "./workflowReplicationRunPolicy.ts";
import { applyShellDiffDecision, clearStaleShellDiffApproval, requireShellApproval } from "./workflowShellDiffPolicy.ts";
import { invalidateDownstream, markStale, mergeScope, workflowRollbackNodes } from "./workflowRunInvalidation.ts";
import { assertWorkflowPlanningRestart, type WorkflowRepairAuthority } from "./workflowLayoutRepairPolicy.ts";
import { workflowCanReconcileLayout, workflowOrdinaryReviewRepairStop, workflowRerunAffectsReview, workflowReviewFeedback } from "./workflowServiceRouting.ts";
import { checkReport, pendingCandidate, pendingInspection, requireCandidateBase } from "./workflowRunReview.ts";
import { assertWorkflowWriteAncestry, compiledRunGraph, workflowCandidateGate,
  workflowCandidateSource, workflowDependencies, workflowInputSource, workflowInputArtifact,
  workflowHasInput, workflowHasRunningStage, workflowInstanceInRun, workflowInstanceState, workflowMissingInput,
  workflowIsInterior, workflowIsReference, workflowMacroGuideSource, workflowNeedsApprovedShell, workflowReadyToStart, workflowRequireAttempt, workflowRunCapabilities, workflowRunConfig,
  workflowStyleContext, workflowSucceededArtifact } from "./workflowRunGraph.ts";

export { workflowCurrentInstance };
export { workflowDownstreamOf, workflowRollbackNodes } from "./workflowRunInvalidation.ts";
export { checkReport, pendingCandidate, pendingInspection } from "./workflowRunReview.ts";
export { requireShellApproval } from "./workflowShellDiffPolicy.ts";

export interface StoredWorkflowRun {
  id: string;
  run: WorkflowRun;
  initialBaseMarker: string;
  guidanceBindings?: GuidanceBindings;
  archived?: boolean;
  /** Last exterior approval marker, retained across interior guide and construction edits. */
  shellMarker?: string;
  /** Authorization captured when the evaluated G2 candidate became the shell. */
  strictShell?: { marker: string; candidateId: string; hashes: ReplicationHashes; acceptance?: ReplicationAcceptance };
  /** Node outputs already written into project history during this run. */
  sceneNodes?: WorkflowNodeId[];
}

export interface StoredWorkflowReceipt {
  id: string;
  digest: string;
  run: WorkflowRun;
  start?: import("./workflowCompactDto.ts").WorkflowDeltaOrigin;
  guidanceBindings?: GuidanceBindings;
  guidanceCapture?: GuidanceCapture;
}

const presets = new Set<WorkflowPreset>(["standard", "exterior", "create_workshop", "replication"]);
const invalid = (message: string) => new Error(message);
const executeTransitions: readonly WorkflowRunCommand["action"][] = ["start", "submit", "fail"];
const administrativeTransitions: readonly WorkflowRunCommand["action"][] = ["configure", "rollback"];
const scopedTransitions: readonly WorkflowRunCommand["action"][] = ["rerun", "rollback"];
const shellDiffOperations = new Set<WorkflowRunCommand["operation"]>(["approveShellDiff", "rejectShellDiff"]);
const domainTransitions: Partial<Record<(typeof workflowCommandActions)[keyof typeof workflowCommandActions], readonly WorkflowRunCommand["action"][]>> = {
  approve: ["approve"], rerun: ["update", "rerun"],
};

/** Returns a stable input or receipt digest, including the bytes of block entities. */
export async function workflowDigest(value: unknown): Promise<string> {
  const canonical = JSON.stringify(value, (_key, entry: unknown) => {
    if (entry instanceof Uint8Array) return Array.from(entry);
    if (typeof entry === "number" && !Number.isFinite(entry)) throw invalid("Invalid non-finite workflow value.");
    if (isWorkflowObject(entry)) {
      return Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]));
    }
    return entry;
  });
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return asHex(new Uint8Array(hash));
}

/** Returns the next safe integer version or throws before a version can be reused. */
export function nextWorkflowVersion(version: number): number {
  if (!Number.isSafeInteger(version + 1)) throw invalid("Workflow run version limit reached.");
  return version + 1;
}

export const interiorShellRequired = () => invalid("室内改造需要已批准的外壳或非空导入建筑。请导入 .schem，或在完整建筑或外观施工模板中完成并批准外壳检查。");

function initialNode(instance: NodeInstance, preset: WorkflowPreset, humanApproval: boolean): WorkflowNodeState {
  const { id: nodeId } = instance;
  const review = instance.typeId === "review" ? instance.config : undefined;
  return { nodeId, status: "ready", attempt: 0, enabled: true, engine: "scoped_v2", maxRetries: defaultWorkflowMaxRetries,
    breakpoint: workflowInitialBreakpoint(instance, preset, humanApproval),
    ...(review && { inspection: structuredClone(review.inspection) }) };
}

/** Opens a new run with a validated module graph. */
export function newWorkflowRun(projectId: string, baseMarker: string, preset: WorkflowPreset, version: number,
  { graph = createTemplateGraph(undefined, { strict: preset === "replication" }), humanApproval = false }:
    { graph?: WorkflowGraph; humanApproval?: boolean } = {}): StoredWorkflowRun {
  if (!presets.has(preset)) throw invalid("Unknown workflow preset.");
  if (typeof humanApproval !== "boolean") throw invalid("humanApproval must be a boolean.");
  graph = readWorkflowGraph(graph);
  preset = workflowPolicyPreset(graph, preset);
  const nodes = Object.fromEntries(graph.instances.map(instance => [instance.id, initialNode(instance, preset, humanApproval)]));
  const run: WorkflowRun = { runId: crypto.randomUUID(), projectId, baseMarker, preset, runVersion: version,
    schemaVersion: 2, humanApproval, currentInstance: null, nodes, artifacts: {}, graph,
    ...(preset === "replication" && { scopeId: workflowRootScope }) };
  if (preset === "replication") requireReplicationRun(run);
  run.currentInstance = workflowCurrentInstance(run);
  return { id: projectId, initialBaseMarker: baseMarker, run };
}

function requireInputs(run: WorkflowRun, nodeId: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  const dependency = workflowMissingInput(run, nodeId, analysis);
  if (dependency === undefined) return;
  if (run.preset === "replication" && workflowIsReference(run, dependency)) throw invalid("Approve the reference at G0 before planning.");
  throw invalid(`${nodeId} requires a current, approved ${dependency} artifact.`);
}

export async function importedLayoutMarker(run: WorkflowRun, consumerId?: WorkflowInstanceId) {
  if (run.shellSource === "shell_lock") return;
  const node = consumerId ?? run.graph.instances.find(instance => workflowNeedsApprovedShell(run, instance.id, "start"))?.id;
  const source = node === undefined ? undefined : workflowShellSourceFor(run.graph, node);
  const artifact = workflowSucceededArtifact(run, source);
  if (artifact && "base" in artifact) return "macro:" + await workflowDigest([run.runId, artifact.base]);
}

export function approvedInteriorMacro(run: WorkflowRun, id: WorkflowNodeId) {
  const source = workflowInputSource(run, id, "MACRO_GUIDES");
  if (source === undefined) return;
  const input = workflowSucceededArtifact(run, source);
  if (!input || !("macro" in input)) throw invalid(`${id} requires approved ${source} macro guides.`);
  return input.macro;
}

export async function workflowMacroDigest(macro: MacroSpatialSpec) {
  return "macro:" + await workflowDigest(macro);
}

export async function workflowMacroMarker(run: WorkflowRun, id?: WorkflowInstanceId) {
  const layout = id ?? run.graph.instances.find(instance => workflowRunConfig(run, instance.id, "layout")?.basis === "macro")?.id;
  const macro = layout ? approvedInteriorMacro(run, layout) : undefined;
  if (macro) return workflowMacroDigest(macro);
}

function inputDigest(row: StoredWorkflowRun, id: WorkflowNodeId, analysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  const inputs = workflowDependencies(run, id, analysis).map(dependency => workflowIsReference(run, dependency, analysis)
    ? workflowReferenceFor(run, undefined, dependency) : workflowArtifactForNode(run, dependency));
  const instance = workflowInstanceInRun(run, id, analysis);
  return workflowDigest({ id, typeId: instance.typeId, config: instance.config, inputs,
    ...(workflowNeedsApprovedShell(run, id, "start") && { shellMarker: row.shellMarker }) });
}

function scopeFor(run: WorkflowRun, nodeId: WorkflowNodeId, command: WorkflowRunCommand): string[] | undefined {
  if (command.partIds === undefined) return;
  const { partIds } = command;
  if (!Array.isArray(partIds)) throw invalid("Part scope must be an array.");
  if (!partIds.length) return;
  if ((!workflowRunConfig(run, nodeId, "build") && !workflowIsInterior(run, nodeId)) || partIds.some(id => !isNonBlankText(id))) {
    throw invalid(`${nodeId} does not accept that part scope.`);
  }
  return [...new Set(partIds)].sort();
}

function configureNode(row: StoredWorkflowRun, node: WorkflowNodeState, config: NonNullable<WorkflowCommand["config"]>) {
  object(config, "config", ["breakpoint", "engine", "maxRetries", "inspection"]);
  const { breakpoint, engine, maxRetries, inspection } = config;
  const { run } = row;
  const gate = workflowModuleGate(workflowInstanceFor(run.graph, node.nodeId));
  if (breakpoint !== undefined && !workflowHumanApproval(run)) {
    throw invalid("Human breakpoints require a workflow opened with humanApproval.");
  }
  if (breakpoint === false && gate?.kind === "layout" && gate.mandatory) {
    throw invalid("Plot layout requires human approval.");
  }
  const inspectionOnly = workflowRunConfig(run, node.nodeId, "review") && inspection !== undefined && Object.keys(config).length === 1;
  if (node.status === "running" || node.status === "awaiting_review" && !inspectionOnly) {
    throw invalid(`${node.nodeId} has an active attempt.`);
  }
  if (inspection !== undefined) {
    if (!workflowRunConfig(run, node.nodeId, "review")) throw invalid("Only review nodes accept inspection settings.");
    const patch = object(inspection, "inspection", ["rules", "doorSweep"]);
    const { rules: rawOverrides = {} } = patch;
    const overrides = object(rawOverrides, "inspection.rules", inspectionRules);
    const rules = { ...node.inspection?.rules };
    for (const [rule, level] of Object.entries(overrides)) {
      rules[rule as InspectionRule] = choice(level, `inspection.rules.${rule}`, inspectionLevels);
    }
    const doorSweep = patch.doorSweep === undefined ? node.inspection?.doorSweep
      : choice(patch.doorSweep, "inspection.doorSweep", inspectionLevels);
    const settings = { rules, ...(doorSweep === undefined ? {} : { doorSweep }) };
    if (JSON.stringify(resolveInspectionSettings(node.inspection)) !== JSON.stringify(resolveInspectionSettings(settings))) {
      node.inspection = settings;
      if (["awaiting_review", "failed"].includes(node.status)) {
        // A different inspection policy can be applied to the pending candidate with a fresh retry budget.
        node.status = "ready";
        node.attempt = 0;
        delete node.error;
        delete node.inputHash;
        delete row.run.artifacts[node.nodeId];
      }
    }
  }
  if (breakpoint !== undefined && (gate?.kind !== "layout" || typeof breakpoint !== "boolean")) {
    throw invalid("Only layout nodes have configurable breakpoints.");
  }
  if (engine !== undefined && (!workflowRunConfig(run, node.nodeId, "build") || engine !== "scoped_v2")) {
    throw invalid("Workflow construction requires the scoped_v2 engine.");
  }
  if (maxRetries !== undefined && !integerInRange(maxRetries, 0, maxWorkflowRetries)) {
    throw invalid(`Workflow retries must be an integer from 0 to ${maxWorkflowRetries}.`);
  }
  Object.assign(node, { breakpoint: breakpoint ?? node.breakpoint,
    engine: engine ?? node.engine, maxRetries: maxRetries ?? node.maxRetries });
}

function changedShellInput(row: StoredWorkflowRun, before: StoredWorkflowRun, id: WorkflowNodeId) {
  return row.shellMarker !== before.shellMarker && workflowNeedsApprovedShell(row.run, id, "start");
}

function clearRewiredShell(row: StoredWorkflowRun, before: StoredWorkflowRun) {
  const { run } = row;
  const consumers = new Set([...run.graph.instances, ...before.run.graph.instances].map(instance => instance.id));
  const changed = [...consumers].some(id => workflowShellSourceFor(run.graph, id) !== workflowShellSourceFor(before.run.graph, id));
  if (!changed || row.strictShell) return;
  delete row.shellMarker;
}

async function reconcileGraphInputs(row: StoredWorkflowRun, before: StoredWorkflowRun,
  beforeAnalysis?: WorkflowGraphAnalysis, afterAnalysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  clearRewiredShell(row, before);
  const { order, inputs } = compiledRunGraph(run, afterAnalysis);
  const previousInputs = compiledRunGraph(before.run, beforeAnalysis).inputs;
  for (const id of order) {
    if (workflowIsReference(run, id)) continue;
    const node = run.nodes[id];
    const changedSource = !sameWorkflowValue(previousInputs[id] ?? {}, inputs[id] ?? {}) ||
      !sameWorkflowValue(workflowRunInstance(before.run, id)?.config, workflowRunInstance(run, id)?.config);
    const reconnected = !before.run.nodes[id]?.enabled;
    if (!node.enabled || !(changedSource || reconnected || changedShellInput(row, before, id))) continue;
    if (node.status === "awaiting_review" || node.inputHash && workflowHasInput(run, id) &&
        (changedSource && !reconnected || node.inputHash !== await inputDigest(row, id, afterAnalysis))) {
      markStale(node);
      invalidateDownstream(row, id, undefined, afterAnalysis);
    }
  }
}

function preservePendingStages(row: StoredWorkflowRun, before: StoredWorkflowRun,
  beforeAnalysis?: WorkflowGraphAnalysis, afterAnalysis?: WorkflowGraphAnalysis) {
  const { run } = row;
  for (const id of compiledRunGraph(before.run, beforeAnalysis).order) {
    if (workflowIsReference(before.run, id)) continue;
    const node = run.nodes[id], previous = before.run.nodes[id];
    if (previous.status === "awaiting_review" && (node?.status !== "awaiting_review" || !node.enabled || changedShellInput(row, before, id))) {
      throw invalid(`请先批准或重跑 ${id}，再修改它的连接。`);
    }
    const oldGate = workflowCandidateGate(before.run, id, beforeAnalysis);
    if (!oldGate || !previous.enabled || !workflowHasInput(before.run, id) || workflowHasInput(before.run, oldGate)) continue;
    const gate = workflowCandidateGate(run, id, afterAnalysis);
    if (!node?.enabled || !workflowHasInput(run, id) || gate !== oldGate || !run.nodes[gate].enabled) {
      throw invalid(`请先检查或重跑 ${id} 的候选方案，再修改它的连接。`);
    }
  }
}

const workflowRunInstance = (run: WorkflowRun, id: WorkflowInstanceId) =>
  run.graph.instances.find(instance => instance.id === id);

async function replaceRunGraph(row: StoredWorkflowRun, before: StoredWorkflowRun, graph: WorkflowGraph,
  beforeAnalysis: WorkflowGraphAnalysis | undefined) {
  const { run } = row;
  if (workflowHasRunningStage(run)) throw invalid("Finish the active attempt before editing the workflow graph.");
  if (workflowPolicyPreset(graph, run.preset) !== run.preset ||
      workflowUsesPlot(graph) !== workflowUsesPlot(run.graph)) throw invalid("Archive the active workflow before changing its mode.");
  const reference = workflowReferenceNode(run);
  if (reference && !graph.instances.some(instance => instance.id === reference.nodeId) && workflowReferenceFor(run)) {
    throw invalid("The current reference is bound to this workflow.");
  }
  const humanApproval = workflowHumanApproval(run);
  for (const instance of graph.instances) {
    const previous = workflowRunInstance(run, instance.id);
    if (previous && previous.typeId !== instance.typeId) throw invalid("An existing instance ID must keep its node type.");
    const initial = initialNode(instance, run.preset, humanApproval);
    if (previous && sameWorkflowValue(previous.config, instance.config)) continue;
    const node = Object.hasOwn(run.nodes, instance.id) ? run.nodes[instance.id] : undefined;
    if (node?.status === "awaiting_review") throw invalid(`Settle the pending review at ${instance.id} before editing its configuration.`);
    run.nodes[instance.id] = node ? { ...node, inspection: initial.inspection, breakpoint: initial.breakpoint } : initial;
  }
  run.graph = graph;
  const afterAnalysis = analyzeWorkflowRunGraph(run);
  if (run.preset === "replication") requireReplicationRun(run, afterAnalysis);
  assertWorkflowWriteAncestry(before.run, run, row.sceneNodes ?? [], beforeAnalysis, afterAnalysis);
  await reconcileGraphInputs(row, before, beforeAnalysis, afterAnalysis);
  const members = new Set(graph.instances.map(instance => instance.id));
  for (const id of Object.keys(run.nodes)) if (!members.has(id)) {
    delete run.nodes[id];
    delete run.artifacts[id];
  }
  preservePendingStages(row, before, beforeAnalysis, afterAnalysis);
  return afterAnalysis;
}

async function configure(row: StoredWorkflowRun, before: StoredWorkflowRun, nodeId: WorkflowNodeId, command: WorkflowRunCommand,
  analysis: WorkflowGraphAnalysis | undefined) {
  const { run } = row, { config } = command;
  if (!command.graph && !Object.keys(config ?? {}).length) throw invalid("Workflow node configuration is required.");
  if (command.graph && Object.values(run.nodes).some(node => node.staleGuideIds)) {
    throw invalid("Finish the selected layout repair or explicitly roll it back before changing the graph.");
  }
  if (command.graph) analysis = await replaceRunGraph(row, before, readWorkflowGraph(command.graph), analysis);
  if (config && Object.keys(config).length) {
    const node = run.nodes[nodeId];
    if (!node) throw invalid("The configured instance must be a member of the submitted graph.");
    configureNode(row, node, config);
  }
  return analysis;
}

/** Validates a new replication layout and computes the smallest project size that can hold it. */
export function planReplicationLayout(input: unknown, current: WorkflowSize) {
  const value = object(current, "size", ["width", "height", "length"]);
  const bounded = {
    width: integer(value.width, "size.width", 1, maxPlotAxis),
    height: integer(value.height, "size.height", 1, maxPlotAxis),
    length: integer(value.length, "size.length", 1, maxPlotAxis),
  };
  const macro = validateMacroSpatialSpec(input, { width: maxPlotAxis, height: maxPlotAxis, length: maxPlotAxis });
  const requiredBounds = requiredMacroBounds(macro, bounded);
  if (requiredBounds.width * requiredBounds.height * requiredBounds.length > maxPlotCells) {
    throw invalid("The expanded project exceeds the supported build volume.");
  }
  return { macro, requiredBounds };
}

function verifyLayoutRepair(before: MacroSpatialSpec, after: MacroSpatialSpec, guideIds: string[]) {
  const selected = new Set(guideIds);
  function unaffected(macro: MacroSpatialSpec) {
    return { ...macro, guides: macro.guides.filter(guide => !selected.has(guide.guideId)),
      bays: (macro.bays ?? []).filter(bay => !selected.has(bay.guideId)) };
  }
  if (!sameWorkflowValue(unaffected(before), unaffected(after))) {
    throw invalid("A targeted layout rerun may only edit the selected guides and their bays.");
  }
}

/** Project a candidate's sparse ownership after removing the layers the repair is allowed to change. */
function unaffectedOwnership(candidate: WorkflowCandidate, selected: Set<string>) {
  const runs = candidate.ownership.flatMap(part => part.spans.flatMap(({ start: { x, y, z }, length, state, priority, under }) => {
    const layers = [...under, { partId: part.partId, state, priority }].filter(layer => layer.partId && !selected.has(layer.partId));
    return layers.length ? [{ x, y, z, end: x + length, layers }] : [];
  }));
  runs.sort(compareBuildPositions);
  const result: typeof runs = [];
  for (const run of runs) {
    const last = result.at(-1);
    if (last && last.y === run.y && last.z === run.z && last.end === run.x && sameWorkflowValue(last.layers, run.layers)) {
      last.end = run.end;
    } else {
      result.push(run);
    }
  }
  return result;
}

function verifyConstructionRepair(run: WorkflowRun, nodeId: WorkflowBuildNode, candidate: WorkflowCandidate, partIds: string[]) {
  const previous = workflowArtifactWith(run, nodeId, "candidate");
  const approved = workflowArtifactWith(run, workflowMacroGuideSource(run, nodeId), "macro");
  if (!previous || !approved) {
    throw invalid("A targeted construction rerun requires the current candidate and approved guides.");
  }
  const selected = new Set(partIds);
  const scopeError = () => invalid("A targeted construction rerun may only change the selected parts.");
  const guides = new Map(approved.macro.guides.map(guide => [guide.guideId, guide.boxes]));
  const parts = new Map(previous.candidate.ownership.filter(part => selected.has(part.partId)).map(part => [part.partId, part.guideId]));
  const boxes = [...new Set(parts.values())].flatMap(guide => guides.get(guide) ?? []);
  const outside = (block: typeof candidate.changes[number]) => !boxes.some(box => containsPoint(box, block));
  const priorChanges = new Map(previous.candidate.changes.map(change => [buildPositionKey(change), change]));
  for (const change of candidate.changes) {
    const key = buildPositionKey(change);
    if (!sameWorkflowValue(priorChanges.get(key), change) && outside(change)) throw scopeError();
    priorChanges.delete(key);
  }
  for (const change of priorChanges.values()) if (outside(change)) throw scopeError();
  for (const part of candidate.ownership) {
    if (selected.has(part.partId) && part.guideId !== parts.get(part.partId)) throw scopeError();
    for (const span of part.spans) {
      for (const partId of [part.partId, ...span.under.map(layer => layer.partId)]) {
        if (!partId || !selected.has(partId)) continue;
        const regions = guides.get(parts.get(partId) ?? "") ?? [];
        const bounds = { min: span.start, max: { ...span.start, x: span.start.x + span.length - 1 } };
        if (!covers(bounds, regions)) throw scopeError();
      }
    }
  }
  if (!sameWorkflowValue(unaffectedOwnership(previous.candidate, selected), unaffectedOwnership(candidate, selected))) throw scopeError();
}

function checkCandidate(run: WorkflowRun, artifact: Extract<WorkflowArtifact, { candidate: unknown }>, generation: number) {
  const { candidate, nodeId } = artifact;
  if (candidate.projectId !== run.projectId || candidate.engine !== "scoped_v2" || candidate.engine !== run.nodes[nodeId].engine) {
    throw invalid("Candidate does not match this workflow node or its scoped_v2 engine.");
  }
  requireCandidateBase(candidate, generation, run.baseMarker);
  const stale = run.nodes[nodeId].stalePartIds;
  if (stale && !stale.every((partId) => candidate.affectedPartIds.includes(partId))) {
    throw invalid("Candidate does not cover all stale parts.");
  }
  if (run.preset === "replication" && !workflowIsInterior(run, nodeId) && stale) verifyConstructionRepair(run, nodeId, candidate, stale);
}

function validateRunArtifact(run: WorkflowRun, id: WorkflowInstanceId, artifact: WorkflowArtifact,
  context?: WorkflowArtifactValidationContext) {
  const instance = workflowRunInstance(run, id);
  if (!instance) throw invalid("Unknown workflow instance.");
  validateInstanceArtifact(instance, artifact, context);
}

function validateInstanceArtifact<K extends WorkflowTypeId>(instance: NodeInstance<K>, artifact: WorkflowArtifact,
  context?: WorkflowArtifactValidationContext) {
  workflowModuleRegistry[instance.typeId].validateArtifact(artifact, instance.config, context);
}

async function checkArtifact(row: StoredWorkflowRun, nodeId: WorkflowNodeId, artifact: WorkflowArtifact | undefined,
  generation: number, size?: WorkflowSize, analysis?: WorkflowGraphAnalysis): Promise<WorkflowArtifact> {
  if (artifact?.nodeId !== nodeId) throw invalid(`${nodeId} requires a matching artifact.`);
  const { run } = row;
  const scopeId = workflowRunScope(run);
  if (artifact.scopeId !== undefined && artifact.scopeId !== scopeId) throw invalid("Workflow artifact belongs to another scope.");
  validateRunArtifact(run, nodeId, artifact, workflowNeedsCheckedLayout(artifact) ? undefined : { size });
  if ("candidate" in artifact) checkCandidate(run, artifact, generation);
  else if ("report" in artifact) checkReport(run, artifact, generation, analysis);
  else if ("interior" in artifact) {
    const macro = approvedInteriorMacro(run, nodeId);
    if (macro) {
      validateRunArtifact(run, nodeId, artifact, { interior: { size, macroMarker: await workflowMacroDigest(macro), macro, ownership: [] } });
    } else if (!interiorMatchesShell(artifact.interior, row.shellMarker)) {
      throw invalid("Interior layout and aperture permits must reference the approved exterior shell.");
    }
  }
  if ("styleContext" in artifact && artifact.styleContext !== undefined &&
      !sameWorkflowValue(artifact.styleContext, workflowStyleContext(run, artifact.nodeId))) {
    throw invalid("The style context does not match the connected reference.");
  }
  let checked = artifact;
  const selected = run.nodes[nodeId].staleGuideIds;
  if ("macro" in artifact && (workflowNeedsCheckedLayout(artifact) || run.preset === "replication" || selected)) {
    if (!artifact.requiredBounds) throw invalid("This layout requires a checked draft with requiredBounds.");
    const draft = planReplicationLayout(artifact.macro, artifact.requiredBounds);
    if (!sameWorkflowValue(artifact.requiredBounds, draft.requiredBounds)) throw invalid("The layout lies outside its declared bounds.");
    if (artifact.delivery) validateWorkflowDelivery(artifact.delivery, draft.requiredBounds);
    if (selected) {
      const previous = workflowArtifactWith(run, artifact.nodeId, "macro");
      if (!previous) throw invalid("A targeted layout rerun requires the previous layout.");
      verifyLayoutRepair(previous.macro, draft.macro, selected);
      if (run.preset === "replication" && !workflowHumanApproval(run) && !sameWorkflowValue(previous.delivery, artifact.delivery)) {
        throw invalid("A targeted G1 repair must preserve the submitted delivery.");
      }
    }
    checked = { ...artifact, ...draft };
  }
  return run.preset === "replication" ? { ...checked, scopeId } : checked;
}

function complete(node: WorkflowNodeState) {
  node.status = "succeeded";
  delete node.stalePartIds;
  delete node.staleGuideIds;
  delete node.error;
}

export type WorkflowRunCommand = Omit<WorkflowCommand, "nodeId" | "action"> & {
  nodeId: WorkflowInstanceId;
  action: WorkflowCommand["action"] | "update";
  operation?: string;
};

export interface WorkflowTransitionContext {
  projectGeneration: number;
  repairAuthority?: WorkflowRepairAuthority;
  projectSize?: WorkflowSize;
  caller?: WorkflowCaller;
  projectMode?: "free" | "strict_replication";
  /** Marker of the scene after a supplied history write. */
  sceneMarker?: string;
  /** Shell marker verified against the live scene, including the scope lock in strict mode. */
  approvedShellMarker?: string | null;
  /** Shell lock at the restored cursor of an explicit run. */
  restoredShellMarker?: string | null;
  /** Checked layout authorized as part of the same scene write. */
  layoutApproval?: { size: WorkflowSize; confirmExpansion: boolean };
  automaticApproval?: WorkflowAutomaticApproval;
  /** A Studio user explicitly reconciled a layout against the changed scene. */
  reconcileLayout?: boolean;
  /** Supplied by the service after replication check validation. */
  replicationApproval?: { gate: "G1"; size: WorkflowSize; confirmExpansion?: boolean } |
    { gate: "G2"; candidateId: string; hashes: ReplicationHashes };
  /** Supplied by the service after validating the retry for a current hard finding. */
  replicationRepairRule?: InspectionRule;
  replicationReinspection?: true;
  shellDecision?: ShellDiffApproval;
  inspectionWaiver?: { candidateId: string; findingId: string; reason: string; recordedAt: string };
  /** Validated review changes from domain commands. A command cannot supply this data on the wire. */
  domain?: Pick<WorkflowRun, "replication" | "checkReceipts"> & { reference?: WorkflowReferenceArtifact & { nodeId: WorkflowInstanceId };
    approvalActor?: ReplicationApprovalActor };
}

function applyDomain(row: StoredWorkflowRun, command: WorkflowRunCommand, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis): boolean {
  const { run } = row, { nodeId, operation, action } = command, { domain, caller } = context;
  if (shellDiffOperations.has(operation)) {
    applyShellDiffDecision(row, command, context);
    return true;
  }
  if (operation === "inspectionWaiver") {
    const waiver = context.inspectionWaiver;
    const review = workflowRunConfig(run, nodeId, "review");
    if (!waiver || action !== "update" || caller !== "user" || !review || run.preset === "replication" && review.lock === "shell") {
      throw invalid("A current inspection and a human decision are required.");
    }
    const { report } = pendingInspection(run, nodeId as WorkflowCommitNode, context.projectGeneration, analysis);
    if (run.preset === "replication") requireStrictShell(row, context.approvedShellMarker);
    const { recordedAt, ...draft } = waiver;
    const receipt = createWorkflowWaiver(run, report, draft, caller, recordedAt);
    run.waivers = [...run.waivers ?? [], receipt];
    return true;
  }
  if (operation === undefined) {
    if (domain || workflowIsReference(run, nodeId) || action === "update") throw invalid("A registered workflow operation is required.");
    return false;
  }
  if (operation === "mode" || operation === "nextGate") {
    const node = workflowInstanceState(run, nodeId);
    if (domain || action !== "update" || (operation === "mode" ? caller !== "user" :
        run.preset !== "replication" || !isWorkflowCaller(caller)) || !node?.enabled ||
        workflowHasRunningStage(run)) {
      throw invalid("Invalid workflow control operation.");
    }
    return true;
  }
  const definition = workflowRunCapabilities(run, nodeId);
  const registered = definition.commands.find(command => command === operation);
  if (!domain || !isWorkflowCaller(caller) || !registered || registered === workflowCommandActions[registered]) {
    throw invalid("This operation is not available on the selected workflow node.");
  }
  assertWorkflowGateCommand(workflowEffectiveGate(run, nodeId, undefined, analysis), registered, caller, definition.humanCommands);
  run.replication = domain.replication;
  run.checkReceipts = domain.checkReceipts;
  if (workflowIsReference(run, nodeId)) {
    applyReferenceTransition(row, nodeId, action, operation, domain, caller, context.repairAuthority, analysis);
    return true;
  }
  if (domain.reference !== undefined) {
    throw invalid("Reference changes require a reference instance.");
  }
  const allowed = domainTransitions[workflowCommandActions[registered]] ?? ["update"];
  if (run.preset !== "replication" || run.nodes[nodeId].status !== "awaiting_review" || !allowed.includes(action)) {
    throw invalid("This replication operation requires the current review and its authorized caller.");
  }
  return action === "update";
}

function validateStageTransition(row: StoredWorkflowRun, node: WorkflowNodeState, command: WorkflowRunCommand, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = node, { action } = command;
  const { caller, sceneMarker, layoutApproval, approvedShellMarker } = context;
  const { commands, writes } = workflowRunCapabilities(run, nodeId, analysis);
  const capability = executeTransitions.includes(action) ? "execute" : action;
  if (!commands.some(command => command === capability)) throw invalid("This action is not available on the selected workflow node.");
  if ((command.graph || command.config) && action !== "configure") throw invalid("Workflow settings require a configure transition.");
  if (command.artifact && !["submit", "approve"].includes(action)) throw invalid("Workflow artifacts require a submit or approval transition.");
  const layout = workflowRunConfig(run, nodeId, "layout");
  if (layoutApproval && (action !== "approve" || layout?.scope !== "exterior")) {
    throw invalid("Layout expansion requires approval at the configured layout node.");
  }
  const administrative = administrativeTransitions.includes(action);
  if (!administrative && !node.enabled) throw invalid(`${nodeId} is disabled.`);
  if (sceneMarker !== undefined) {
    const allowed = action === "rollback" || action === "submit" && writes.includes("guides") || action === "approve" && writes.length;
    if (!allowed) throw invalid(`${nodeId} ${action} cannot write to scene history.`);
    if (action === "submit" && layout?.scope === "exterior" && (run.preset === "replication" || workflowNeedsCheckedLayout(command.artifact))) {
      throw invalid("Layout submits a draft. Apply it at approval.");
    }
  }
  const reviewRerun = action === "rerun" && !!workflowRunConfig(run, nodeId, "review");
  if (command.guideIds !== undefined && !reviewRerun && !(command.operation === "repair" && context.domain && action === "rerun")) {
    throw invalid("Guide scope requires a review rerun.");
  }
  if (command.partIds !== undefined && !scopedTransitions.includes(action)) throw invalid("Part scope requires a rerun or rollback.");
  if (caller && caller !== "user" && administrative) {
    throw invalid("This workflow transition requires the Studio user.");
  }
  validateReplicationStage(row, nodeId, command, context, administrative, reviewRerun, analysis);
  if (!administrative) {
    if (action !== "fail") requireInputs(run, nodeId, analysis);
    if (action !== "rerun" && workflowCurrentInstance(run, analysis) !== nodeId) {
      throw invalid(`${nodeId} is not the current workflow node.`);
    }
  }
  if (workflowNeedsApprovedShell(run, nodeId, action)) {
    if (action === "start" && row.shellMarker === undefined) {
      row.shellMarker = approvedShellMarker ?? undefined;
    }
    if (!approvedShellMarker || approvedShellMarker !== row.shellMarker) throw interiorShellRequired();
  }
}

async function startStage(row: StoredWorkflowRun, node: WorkflowNodeState, { projectGeneration }: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = node;
  if (!workflowReadyToStart(node)) throw new WorkflowInputError(`${nodeId} is not ready to start.`, undefined,
    { reason: "stage_not_ready", nodeId });
  if (workflowRunConfig(run, nodeId, "build")) {
    const gate = workflowCandidateGate(run, nodeId, analysis);
    if (!gate || !run.nodes[gate].enabled) throw invalid(`${nodeId} requires a connected approval gate.`);
    node.engine = "scoped_v2";
  }
  if (workflowRunConfig(run, nodeId, "review")) requireCandidateBase(pendingCandidate(run, nodeId, analysis), projectGeneration, run.baseMarker);
  workflowRequireAttempt(run, node, analysis);
  node.attempt += 1;
  node.status = "running";
  node.inputHash = await inputDigest(row, nodeId, analysis);
  delete node.error;
}

async function submitStage(row: StoredWorkflowRun, node: WorkflowNodeState, command: WorkflowRunCommand, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = node;
  if (node.status !== "running") throw invalid(`${nodeId} has no running attempt.`);
  const artifact = await checkArtifact(row, nodeId, command.artifact, context.projectGeneration, context.projectSize, analysis);
  run.artifacts[nodeId] = artifact;
  if (workflowEffectiveGate(run, nodeId, nodeId, analysis).approval) {
    node.status = "awaiting_review";
  } else complete(node);
}

function requireLayoutApproval(artifact: WorkflowArtifact, context: WorkflowTransitionContext) {
  const { caller, sceneMarker, layoutApproval, projectSize, automaticApproval } = context;
  if (!workflowNeedsCheckedLayout(artifact)) {
    if (layoutApproval !== undefined) throw invalid("Layout expansion requires an approved layout draft.");
    return;
  }
  const authorized = automaticApproval?.basis === "layout" || caller === "user";
  if (!("macro" in artifact) || !authorized || sceneMarker === undefined || !layoutApproval || !projectSize ||
      !sameWorkflowValue(artifact.requiredBounds, layoutApproval.size) ||
      !sameWorkflowValue(planReplicationLayout(artifact.macro, projectSize).requiredBounds, layoutApproval.size) ||
      (!sameWorkflowValue(layoutApproval.size, projectSize) && !layoutApproval.confirmExpansion)) {
    throw invalid("Approval of the checked layout and any required expansion needs an atomic scene write.");
  }
}

function requireOrdinaryApproval(run: WorkflowRun, nodeId: WorkflowNodeId, command: WorkflowRunCommand,
  submitted: WorkflowArtifact | undefined, context: WorkflowTransitionContext, analysis?: WorkflowGraphAnalysis) {
  const { automaticApproval: decision, reconcileLayout, caller } = context;
  if (workflowHumanApproval(run)) {
    if (decision) throw invalid("This workflow requires its manual approval policy.");
    return;
  }
  if (reconcileLayout && caller === "user" && !decision && workflowCanReconcileLayout(run, nodeId, analysis)) return;
  if (!isWorkflowAutomaticApproval(decision, caller) || !decision || !submitted || command.artifact) {
    throw invalid("Automatic approval requires the service decision for the exact submitted artifact.");
  }
  if (decision.basis === "layout" ? !workflowNeedsCheckedLayout(submitted) :
    !("report" in submitted) || submitted.report.candidateId !== decision.candidateId || !decision.resourceFingerprint ||
      submitted.report.resourceFingerprint !== decision.resourceFingerprint) {
    throw invalid("Automatic approval no longer matches the submitted layout or candidate inspection.");
  }
}

function approveInspection(row: StoredWorkflowRun, artifact: Extract<WorkflowArtifact, { report: unknown }>, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = artifact, { projectGeneration, sceneMarker, replicationApproval } = context;
  const candidate = checkReport(run, artifact, projectGeneration, analysis);
  requireShellApproval(candidate, run);
  const verdict = runInspectionVerdict(run, artifact.report, { size: context.projectSize }, analysis);
  if (!verdict.eligible) throw invalid(`${nodeId} has blocking inspection findings: ${verdict.reasons.join(", ")}.`);
  if (sceneMarker === undefined) throw invalid(`${nodeId} approval requires an atomic candidate scene write.`);
  if (workflowRunConfig(run, nodeId, "review")?.lock === "shell") {
    if (run.preset === "replication") recordStrictShell(row, sceneMarker, candidate.candidateId, replicationApproval);
    row.shellMarker = sceneMarker;
  }
}

async function approveStage(row: StoredWorkflowRun, node: WorkflowNodeState, command: WorkflowRunCommand, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = node;
  const gate = workflowEffectiveGate(run, nodeId, nodeId, analysis);
  const { approval } = gate;
  if (!gate.awaitingReview || !approval) throw invalid(`${nodeId} is not awaiting review.`);
  const submitted = workflowArtifactForNode(run, nodeId);
  const strict = approval !== "approve";
  if (strict) requireReplicationApproval(run, approval, submitted, command, context);
  else requireOrdinaryApproval(run, nodeId, command, submitted, context, analysis);
  if (context.caller) assertWorkflowGateCommand(gate, approval, context.caller);
  if (command.artifact) {
    if (!workflowRunConfig(run, nodeId, "layout")) throw invalid("Approval uses the submitted inspection report.");
    if (!strict) {
      if (workflowNeedsCheckedLayout(submitted) && !workflowNeedsCheckedLayout(command.artifact)) {
        throw invalid("Approval must retain the checked layout draft and its required bounds.");
      }
      run.artifacts[nodeId] = await checkArtifact(row, nodeId, command.artifact, context.projectGeneration, context.projectSize, analysis);
    }
  }
  const artifact = workflowArtifactForNode(run, nodeId);
  if (!artifact) throw invalid(`${nodeId} has no artifact to approve.`);
  if (node.staleGuideIds) assertWorkflowPlanningRestart(row, nodeId, context.repairAuthority, analysis);
  if (!strict) requireLayoutApproval(artifact, context);
  if ("report" in artifact) approveInspection(row, artifact, context, analysis);
  complete(node);
}

function restartStage(row: StoredWorkflowRun, node: WorkflowNodeState, command: WorkflowRunCommand, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis) {
  const { run } = row, { nodeId } = node, { action } = command;
  const { repairAuthority, sceneMarker } = context;
  const rerun = action === "rerun";
  const review = workflowRunConfig(run, nodeId, "review", analysis);
  const strictExterior = run.preset === "replication" && !workflowIsInterior(run, nodeId, analysis);
  if (node.attempt === 0) throw invalid(`${nodeId} has no attempt to rerun or roll back.`);
  if (rerun) {
    const cursor = run.currentInstance;
    if (workflowRerunAffectsReview(run, nodeId, cursor, analysis)) {
      const stop = workflowOrdinaryReviewRepairStop(run, cursor, analysis);
      if (stop) throw new WorkflowInputError(stop.message, undefined, { reason: stop.code, nodeId });
    }
    workflowRequireAttempt(run, node, analysis);
    const target = strictExterior ? applyReplicationRerun(row, node, command, context, analysis) : undefined;
    if (target !== undefined) return target;
    if (run.preset !== "replication" && command.guideIds !== undefined) {
      return rerunInspectionReview(row, command, context, analysis);
    }
    assertWorkflowPlanningRestart(row, nodeId, repairAuthority, analysis);
  }
  let restartId = nodeId;
  if (rerun && review && command.partIds !== undefined) {
    const producer = workflowReviewFeedback(run, nodeId, analysis)?.build;
    const candidate = workflowArtifactWith(run, producer, "candidate")?.candidate;
    if (!producer || !candidate || command.partIds.some(id => !candidate.affectedPartIds.includes(id))) {
      throw invalid("Connect paired build feedback and select partIds from its current candidate.");
    }
    restartId = producer;
    workflowRequireAttempt(run, run.nodes[producer], analysis);
  } else if (review && node.status === "succeeded") {
    const producer = workflowCandidateSource(run, nodeId, analysis);
    if (rerun) throw invalid(`Restart ${producer} to regenerate the approved candidate.`);
    restartId = producer ?? nodeId;
  }
  const scope = scopeFor(run, restartId, command);
  if (!rerun) {
    const affected = workflowRollbackNodes(run, nodeId, analysis);
    const rolledBack = (row.sceneNodes ?? []).filter(id => affected.has(id));
    if (rolledBack.length && sceneMarker === undefined) throw invalid("Rollback of applied workflow output requires a scene snapshot.");
    if (!scope && row.sceneNodes) row.sceneNodes = row.sceneNodes.filter(id => !rolledBack.includes(id));
    delete run.artifacts[nodeId];
  }
  invalidateDownstream(row, restartId, scope, analysis);
  const restart = run.nodes[restartId];
  if (!strictExterior) mergeScope(restart, scope);
  if (!rerun) {
    const { restoredShellMarker } = context;
    if (restoredShellMarker !== undefined) {
      if (restoredShellMarker) row.shellMarker = restoredShellMarker;
      else delete row.shellMarker;
    }
    delete restart.staleGuideIds;
    if (strictExterior) delete restart.stalePartIds;
  }
  restart.status = "ready";
  delete restart.error;
  delete restart.inputHash;
  return rerun ? restartId : undefined;
}

export type WorkflowReductionEffects = { restartTarget?: WorkflowInstanceId };

/** Returns a new run row after validating one transition; throws without mutating the saved input on rejection. */
export async function reduceWorkflowRun(saved: StoredWorkflowRun, command: WorkflowRunCommand, context: WorkflowTransitionContext,
  analysis?: WorkflowGraphAnalysis, effects?: WorkflowReductionEffects): Promise<StoredWorkflowRun> {
  const { nodeId, action } = command;
  const { projectMode, sceneMarker } = context;
  let restartTarget: WorkflowInstanceId | undefined;
  // Editing a node must not copy the potentially large immutable candidate payloads.
  const row = { ...saved, run: { ...saved.run, nodes: structuredClone(saved.run.nodes), artifacts: { ...saved.run.artifacts } } };
  const { run } = row;
  if (!Object.hasOwn(run.nodes, nodeId)) throw invalid("Unknown workflow node.");
  if (command.expectedRunVersion !== run.runVersion) throw invalid("The workflow run version has changed.");
  const replication = run.preset === "replication";
  if (projectMode === "strict_replication" && !replication && command.operation !== "mode") {
    throw invalid("Switch the project to free mode before proceeding with a free workflow.");
  }
  analysis ??= analyzeWorkflowRunGraph(run);
  if (replication && command.operation !== "mode" && !(action === "configure" && command.graph)) requireReplicationRun(run, analysis);
  if (applyDomain(row, command, context, analysis)) {
    if ([sceneMarker, context.replicationApproval, context.layoutApproval, command.graph, command.config, command.artifact,
      command.guideIds, command.partIds, context.replicationRepairRule].some(value => value !== undefined)) {
      throw invalid("This workflow operation cannot write to scene history or change the graph.");
    }
  } else {
    const node = run.nodes[nodeId];
    validateStageTransition(row, node, command, context, analysis);
    switch (action) {
      case "configure": analysis = await configure(row, saved, nodeId, command, analysis); break;
      case "start": await startStage(row, node, context, analysis); break;
      case "submit": await submitStage(row, node, command, context, analysis); break;
      case "approve": await approveStage(row, node, command, context, analysis); break;
      case "rerun":
      case "rollback": restartTarget = restartStage(row, node, command, context, analysis); break;
      case "fail":
        if (node.status !== "running" && node.status !== "awaiting_review") throw invalid(`${nodeId} has no active attempt.`);
        node.status = "failed";
        node.error = command.error?.trim() || "Workflow attempt failed.";
        break;
      default: throw invalid("Unknown workflow command.");
    }
    if (sceneMarker !== undefined) {
      run.baseMarker = sceneMarker;
      if (action !== "rollback" && !row.sceneNodes?.includes(nodeId)) row.sceneNodes = [...row.sceneNodes ?? [], nodeId];
    }
    clearStaleShellDiffApproval(run, analysis);
  }
  run.runVersion = nextWorkflowVersion(run.runVersion);
  run.currentInstance = workflowCurrentInstance(run, analysis);
  if (effects) effects.restartTarget = restartTarget;
  return row;
}
