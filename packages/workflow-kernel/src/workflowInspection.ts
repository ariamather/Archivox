import { boundedSnapshotSize, snapshotSize, snapshotLimit } from "./workflowInspectionSize.ts";
import { integerInRange } from "./workflowNumbers.ts";
import { isWorkflowModuleInstanceId } from "../../core/src/workflowModules/shared.ts";
import type { PartBox } from "../../core/src/parts.ts";
import type { SceneBlock } from "../../core/src/index.ts";
import {
  inspectionRules, resolveInspectionSettings, validateWorkflowDelivery, type WorkflowDelivery, type WorkflowAssessment, type InspectionRule, type InteriorLayoutSpec, type MacroSpatialSpec, type RolePaletteBinding,
  type WorkflowCandidate, type WorkflowInspectionReport, type WorkflowInspectionSettings, type WorkflowIssue, type WorkflowSize,
} from "../../core/src/workflow.ts";
import type { BlockPreviewResource } from "../../mod-resources/src/models.ts";
import { WorkflowGeometry, WorkflowGeometryBudget, WorkflowGeometryLimit, maxInspectionFloodCells } from "./workflowGeometry.ts";
import { inspectCirculation, inspectEnclosure } from "./workflowInspectionPaths.ts";
import {
  inspectDoors, inspectFacade, inspectFloating, inspectStairs, inspectionGuides, inspectionSpatialIndex, type WorkflowInspectionExemptions, type WorkflowInspectionRepairIds, type WorkflowRuleContext,
} from "./workflowInspectionRules.ts";
import { emitWorkflowViews } from "./workflowViews.ts";
import { InspectionRegions, type InspectionCache } from "./workflowInspectionCache.ts";
import { wholeBuild } from "./buildInspection.ts";
import type { WorkflowBuildPhase } from "./agentProgramsV2Model.ts";
import { workflowViewLimit } from "./workflowViewLimit.ts";

/** Inspect one leg of a Site route using the same movement rules as workflow review. */
export function inspectSiteCirculation(blocks: SceneBlock[], size: WorkflowSize, entry: [number,number,number], goal: [number,number,number]) {
  const { assessment } = inspectWorkflowCandidate({
    candidate: { candidateId: "site", ownership: [] }, nodeId: "review", phase: "whole", repair: { build: "build" },
    inspection: { rules: { floating_clusters: "off", door_clearance: "off", stair_headroom: "off",
      enclosure_seal: "off", facade_symmetry: "off", circulation_reachability: "error" } },
    blocks, size, delivery: { kind: "walkable", entry, targets: [{ id: "exit", name: "出口", feet: goal }] },
  });
  return assessment?.targets[0]?.status === "reached";
}

export type { WorkflowInspectionExemptions } from "./workflowInspectionRules.ts";

export interface WorkflowInspectionInput<ReviewId extends string = string, RepairId extends string = string> {
  candidate: Pick<WorkflowCandidate<string>, "candidateId" | "ownership"> & Partial<Pick<WorkflowCandidate<string>, "projectId">>;
  nodeId: ReviewId;
  phase: WorkflowBuildPhase;
  repair: WorkflowInspectionRepairIds<RepairId>;
  size: WorkflowSize;
  delivery?: WorkflowDelivery;
  source?: "scene" | "candidate";
  resourceFingerprint?: string;
  snapshot?: { source: "candidate"; candidateId: string; baseMarker: string; baseGeneration: number }
    | { source: "scene"; projectId: string; revision: number; marker: string };
  templateDataVersion?: number;
  /** Fully materialized candidate voxels, or base voxels when changes are supplied. */
  blocks: readonly SceneBlock[];
  /** Final-state overlay, including explicit air removals, applied in order. */
  changes?: readonly SceneBlock[];
  macro?: MacroSpatialSpec;
  interior?: InteriorLayoutSpec;
  reservedOpenings?: readonly PartBox[];
  palette?: RolePaletteBinding;
  exemptions?: WorkflowInspectionExemptions;
  inspection?: WorkflowInspectionSettings;
  /** The same loaded, structured-cloneable resource models used by Studio preview geometry. */
  previews?: ReadonlyMap<string, BlockPreviewResource>;
  /** Override the scene-derived work budget for indexing, enabled rules and view placement. */
  maxVisits?: number;
}

// Bound the live voxel index and Worker transfer independently from the number of probes.
export { maxSnapshotRows, maxOwnershipSpans } from "./workflowInspectionSize.ts";
export { maxInspectionFloodCells as maxFloodCells };
const issueLimit = 512;
const inspectors: Record<InspectionRule, (context: WorkflowRuleContext) => void> = {
  floating_clusters: inspectFloating,
  door_clearance: inspectDoors,
  stair_headroom: inspectStairs,
  enclosure_seal: inspectEnclosure,
  facade_symmetry: inspectFacade,
  circulation_reachability: inspectCirculation,
};

function checkedVisitLimit(requested: number): number {
  if (!integerInRange(requested, 0)) throw new RangeError("Workflow maxVisits must be a nonnegative integer.");
  return requested;
}

export function workflowVisitLimit(input: WorkflowInspectionInput): number {
  return inspectionVisitLimit(input);
}

function inspectionVisitLimit(input: WorkflowInspectionInput, snapshot = snapshotSize(input),
  settings?: ReturnType<typeof resolveInspectionSettings>): number {
  const { maxVisits, size, macro, interior } = input;
  if (maxVisits !== undefined) return checkedVisitLimit(maxVisits);
  const { rows, countSpans } = snapshot;
  const { rules } = settings ?? resolveInspectionSettings(input.inspection);
  const guides = inspectionGuides(input);
  const rooms = interior?.guides.filter(guide => guide.kind === "room").length ?? 0;
  const levels = Math.max(1, macro?.storeys.length ?? 0, Math.ceil(size.height / 4));
  const walkCells = (interior || input.delivery?.kind === "walkable") && rules.circulation_reachability !== "off"
    ? Math.min(size.width * size.length * levels, Math.max(256, 2 * rows)) : 0;
  const sealCells = rules.enclosure_seal !== "off"
    ? Math.min(maxInspectionFloodCells, (size.width + 2) * (size.height + 2) * (size.length + 2)) : 0;
  return 8_192 + 12 * rows + 2 * countSpans() + 128 * guides.length + 50_000 * rooms +
    64 * walkCells + 8 * sealCells;
}

export function workflowSnapshotLimit(input: WorkflowInspectionInput, budget?: number, baseRows?: number): string | undefined {
  const snapshot = boundedSnapshotSize(input, baseRows);
  return snapshotLimit(snapshot, budget === undefined ? inspectionVisitLimit(input, snapshot) : budget);
}

function retainEvidence<T>(report: { coverage: { complete: boolean } }, items: T[], item: T, limit: number): void {
  if (items.length < limit) items.push(item);
  else report.coverage.complete = false;
}

function ruleRecord<T>(make: (rule: InspectionRule) => T) {
  return Object.fromEntries(inspectionRules.map(rule => [rule, make(rule)])) as Record<InspectionRule, T>;
}

function reportFor<ReviewId extends string, RepairId extends string>(input: WorkflowInspectionInput<ReviewId, RepairId>,
  delivery: WorkflowDelivery, settings: ReturnType<typeof resolveInspectionSettings>):
  WorkflowInspectionReport<ReviewId, RepairId> & { assessment: WorkflowAssessment } {
  const targets: WorkflowAssessment["targets"] = delivery.kind === "walkable"
    ? delivery.targets.map(target => ({ ...target, status: "unknown" })) : [];
  if (input.snapshot && input.source && input.snapshot.source !== input.source) {
    throw new TypeError("Inspection source differs from its snapshot.");
  }
  const assessment: WorkflowAssessment = { source: input.snapshot?.source ?? input.source ?? "candidate", model: "grounded_static_v1",
    delivery: delivery.kind, ...(delivery.kind === "walkable" && { entry: delivery.entry }), rules: ruleRecord(rule => ({ status: settings.rules[rule] === "off" ? "off" : "not_applicable",
      tested: 0, eligible: 0 })), targets, reached: 0, total: targets.length };
  assessment.rules.circulation_reachability.eligible = targets.length;
  return { candidateId: input.candidate.candidateId, nodeId: input.nodeId,
    issues: [], views: [], assessment, coverage: { visited: 0, complete: true },
    counts: ruleRecord(() => 0) };
}

function limitReached<RepairId extends string>(input: WorkflowInspectionInput<string, RepairId>,
  report: ReturnType<typeof reportFor<string, RepairId>>, rules: readonly InspectionRule[],
  message: string): void {
  report.coverage.complete = false;
  const bounds = wholeBuild(input.size);
  const repairNode = input.repair.build;
  for (const rule of rules) {
    Object.assign(report.assessment.rules[rule], { status: "unknown", reason: message});
    report.counts[rule]++;
    retainEvidence(report, report.issues, { rule, bounds, severity: "unknown", repairNode, message }, issueLimit);
  }
}

/** Returns deterministic candidate evidence. Counts include all emitted issues. Budget or output truncation makes coverage incomplete. */
export function inspectWorkflowCandidate<ReviewId extends string, RepairId extends string>(
  input: WorkflowInspectionInput<ReviewId, RepairId>, options: {
  signal?: AbortSignal; baseRows?: number; previous?: InspectionCache; saveCache?: (cache: InspectionCache) => void;
} = {}): WorkflowInspectionReport<ReviewId, RepairId> {
  options.signal?.throwIfAborted();
  if (!["whole", "exterior", "interior"].includes(input.phase) || !isWorkflowModuleInstanceId(input.nodeId) ||
      !input.repair || !isWorkflowModuleInstanceId(input.repair.build) ||
      Object.values(input.repair).some(id => !isWorkflowModuleInstanceId(id))) {
    throw new TypeError("Inspection requires a build phase and valid review and repair instance IDs.");
  }
  if (![input.size.width, input.size.height, input.size.length].every(value => integerInRange(value, 1, 2 ** 30 - 1))) {
    throw new RangeError("Workflow scene size must have finite positive integer dimensions.");
  }
  const settings = resolveInspectionSettings(input.inspection);
  const delivery = validateWorkflowDelivery(input.delivery ?? { kind: "structure" }, input.size);
  const report = reportFor(input, delivery, settings);
  const enabled = inspectionRules.filter(rule => settings.rules[rule] !== "off");
  const snapshot = boundedSnapshotSize(input, options.baseRows);
  const budget = new WorkflowGeometryBudget(inspectionVisitLimit(input, snapshot, settings), options.signal);
  const limit = snapshotLimit(snapshot, budget.limit);
  if (limit) {
    limitReached(input, report, enabled, limit);
    return report;
  }
  let index = 0;
  try {
    const geometry = new WorkflowGeometry(input.size, input.blocks, input.changes, input.candidate.ownership, budget, input.previews, input.templateDataVersion);
    if (!geometry.voxels.length) report.emptyBuild = true;
    const regions = options.saveCache && new InspectionRegions(JSON.stringify([input.size, report.nodeId, input.phase, input.repair,
      input.candidate.projectId, input.snapshot, report.assessment.source, delivery, settings,
      input.templateDataVersion, input.resourceFingerprint, input.macro, input.interior, input.palette,
      input.exemptions, input.reservedOpenings, geometry.hasTallShapes]), input.candidate.candidateId,
      input.previews?.size && !input.resourceFingerprint ? undefined : options.previous);
    const spatial = inspectionSpatialIndex(input);
    const context = { geometry, spatial, delivery, assessment: report.assessment, phase: input.phase, repair: input.repair, macro: input.macro, interior: input.interior,
      reservedOpenings: input.reservedOpenings, palette: input.palette, exemptions: input.exemptions, doorLevel: settings.rules.door_clearance, doorSweep: settings.doorSweep, emit: (issue: WorkflowIssue<string>) => {
        report.counts[issue.rule]++;
        retainEvidence(report, report.issues, issue as WorkflowIssue<RepairId>, issueLimit);
      } };
    for (; index < enabled.length; index++) {
      const rule = enabled[index];
      const level = settings.rules[rule];
      const emit = (issue: WorkflowIssue<string>) => context.emit(issue.severity === "unknown" || rule === "door_clearance" ? issue
        : { ...issue, severity: level as Exclude<typeof level, "off"> });
      const progress = report.assessment.rules[rule];
      const ruleContext = { ...context, emit, progress };
      if (rule === "facade_symmetry" && regions) {
        const [cached] = regions.run("facade", geometry, () => {
          const issues: WorkflowIssue<string>[] = [];
          inspectFacade({ ...ruleContext, emit: issue => issues.push(issue) });
          return [{ progress: { ...progress }, issues }];
        });
        Object.assign(progress, cached.progress);
        cached.issues.forEach(emit);
      } else inspectors[rule](ruleContext);
      if (progress.status === "not_applicable" && progress.tested > 0) progress.status = "checked";
    }
    emitWorkflowViews(geometry, { ...input, candidateId: report.candidateId, nodeId: report.nodeId, regions }, view => {
      retainEvidence(report, report.views, view, workflowViewLimit);
    }, spatial);
    if (report.coverage.complete && regions?.next.regions.length) options.saveCache?.(regions.next);
  } catch (error) {
    if (!(error instanceof WorkflowGeometryLimit)) throw error;
    limitReached(input, report, enabled.slice(index), error.message);
  }
  report.coverage.visited = budget.visited;
  return report;
}
