import type { Position } from "../../../packages/core/src/parts.ts";
import type { InspectionRule, MacroSpatialSpec, OwnedSpan, WorkflowCandidate, WorkflowInspectionReport,
  WorkflowIssue } from "../../../packages/core/src/workflow.ts";
import { containsPoint, guideLimit } from "../../../packages/core/src/workflowGeometry.ts";
import { parseBlockState } from "../../../packages/mod-resources/src/blockstates.ts";
import { add, directions, horizontalDirections, key } from "@voxel/workflow-kernel/workflowGeometry";
import { facingVector } from "@voxel/workflow-kernel/workflowGeometryShapes";
import { malformedDoorMessage, missingStairLandingMessage } from "@voxel/workflow-kernel/workflowInspectionRules";

const air = /^minecraft:(?:air|cave_air|void_air)$/u;
const rowKey = ({ y, z }: Position) => `${y},${z}`;
type Owner = { partId: string; span: OwnedSpan };

function nearbyTreads(position: Position): Position[] {
  return [position, ...horizontalDirections.flatMap(direction => {
    const adjacent = add(position, direction);
    return [adjacent, { ...adjacent, y: adjacent.y - 1 }];
  })];
}

function repairCells(issue: WorkflowIssue): Position[] {
  const positions = issue.positions ?? [];
  switch (issue.rule) {
    case "stair_headroom":
      return issue.message === missingStairLandingMessage ? positions.flatMap(nearbyTreads) : positions;
    case "door_clearance":
      return issue.message === malformedDoorMessage ? positions.slice(0, 1) : positions;
    case "floating_clusters":
      return issue.observed === positions.length ? positions : [];
    case "enclosure_seal":
      if (!positions.length || issue.repairPositions?.length === 0) return [];
      return positions.slice(0, 1).concat(issue.repairPositions ?? []);
    case "facade_symmetry":
      // A legacy report with a full sample buffer may have omitted mismatches.
      return issue.repairPositions || positions.length < 128 ? positions : [];
    case "circulation_reachability":
      // Interior review measures circulation. A failed goal alone cannot identify an exterior obstruction.
      return [];
  }
}

function matchesLanding(owner: Owner, tread: Position, landing: Position) {
  const state = parseBlockState(owner.span.state);
  if (!state?.id.endsWith("_stairs") || state.properties.half === "top") return false;
  const facing = facingVector(state.properties.facing);
  return [tread, add(tread, facing, -1), { ...add(tread, facing), y: tread.y + 1 }]
    .some(position => key(position) === key(landing));
}

/** Reads the complete stored report. A diagnostic owner must match visible candidate ownership at the implicated cells. */
export function replicationInspectionRepair(candidate: WorkflowCandidate, report: WorkflowInspectionReport,
  macro: MacroSpatialSpec, rule: InspectionRule) {
  const issues = report.issues.filter(issue => issue.rule === rule && issue.severity === "error");
  if (!issues.length) return;
  const unresolved = { issues, partIds: undefined };
  if (!report.coverage.complete || report.candidateId !== candidate.candidateId) return unresolved;

  const evidence = issues.map(issue => ({ issue, cells: repairCells(issue) }));
  const rows = new Map<string, Owner[]>();
  for (const { cells } of evidence) for (const cell of cells) {
    const id = rowKey(cell);
    if (!rows.has(id)) rows.set(id, []);
  }
  for (const { partId, spans } of candidate.ownership) for (const span of spans) {
    if (!air.test(span.state)) rows.get(rowKey(span.start))?.push({ partId, span });
  }
  const guides = new Map(macro.guides.map(guide => [guide.guideId, guide.boxes]));
  const affected = new Set(candidate.affectedPartIds);
  const editable = new Map(candidate.ownership.filter(part => affected.has(part.partId))
    .map(part => [part.partId, guides.get(part.guideId)]));
  const at = (cell: Position) => rows.get(rowKey(cell))!.filter(({ span }) =>
    cell.x >= span.start.x && cell.x < span.start.x + span.length);
  const editableOwner = (cell: Position) => {
    const [owner, another] = at(cell);
    if (!another && editable.get(owner?.partId)?.some(box => containsPoint(box, cell))) return owner.partId;
  };
  const partIds = new Set<string>();
  for (const { issue, cells } of evidence) {
    const { partId, repairNode } = issue;
    if (repairNode !== candidate.nodeId || !partId || !cells.length) return unresolved;
    const boxes = editable.get(partId);
    if (!boxes?.length) return unresolved;
    const inGuide = (cell: Position) => boxes.some(box => containsPoint(box, cell));
    if (rule === "stair_headroom" && issue.message === missingStairLandingMessage) {
      // The empty landing itself has no owner. Verify the named traffic tread against its facing and the landing.
      const landing = issue.positions?.[0];
      if (!landing || issue.positions?.length !== 1) return unresolved;
      const treads = cells.flatMap(cell => at(cell).filter(owner => matchesLanding(owner, cell, landing))
        .map(owner => ({ cell, partId: owner.partId })));
      if (treads.some(tread => tread.partId !== partId) || !treads.some(tread => inGuide(tread.cell))) return unresolved;
    } else if (rule === "enclosure_seal") {
      const [leak, target = leak] = cells;
      if (cells.length > 2 || key(leak) !== key(issue.bounds.min) || key(leak) !== key(issue.bounds.max) ||
          !boxes.some(box => containsPoint(box, leak) && containsPoint(box, target)) || editableOwner(target) !== partId) return unresolved;
      if (key(target) !== key(leak) && (at(leak).length > 0 ||
          !directions.some(direction => key(add(leak, direction)) === key(target)))) return unresolved;
    } else if (rule === "facade_symmetry") {
      if (issue.expected !== 1 || issue.observed === undefined || !Number.isFinite(issue.observed) ||
          issue.observed >= 1 || issue.observed < 0) return unresolved;
      const occupied = new Set((issue.repairPositions ?? cells).map(key));
      const samples = new Set(cells.map(key));
      if (!occupied.size || [...occupied].some(cell => !samples.has(cell)) || !cells.every(cell => inGuide(cell) &&
          containsPoint(issue.bounds, cell) && (occupied.has(key(cell)) ? editableOwner(cell) === partId : at(cell).length === 0))) {
        return unresolved;
      }
    } else if (rule === "door_clearance" && issue.message !== malformedDoorMessage) {
      // The report lists actual lane blockers. They can be owned by several distinct editable parts.
      const owners = cells.map(editableOwner);
      if (owners[0] !== partId || owners.some(owner => owner === undefined)) return unresolved;
      for (const owner of owners) if (owner !== undefined) partIds.add(owner);
    } else if (!cells.every(cell => editableOwner(cell) === partId)) return unresolved;
    partIds.add(partId);
  }
  if (partIds.size > guideLimit) return unresolved;
  return { issues, partIds: [...partIds].sort() };
}

/** Candidate identity, report ordering and warnings do not change the fingerprint of a hard issue. */
export function inspectionRepairFingerprint(issues: readonly WorkflowIssue[]) {
  return [...new Set(issues.map(issue => JSON.stringify([issue.rule, issue.partId, issue.message,
    key(issue.bounds.min), key(issue.bounds.max),
    // The flood path may take a different route through the interior while the ingress pixel is unchanged.
    [...new Set((issue.rule === "enclosure_seal" ? issue.positions?.slice(0, 1) : issue.positions)?.map(key))].sort(),
    issue.observed, issue.expected])))].sort();
}
