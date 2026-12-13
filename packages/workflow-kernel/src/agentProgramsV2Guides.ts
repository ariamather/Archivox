import type { PartBox, Position } from "../../core/src/parts.ts";
import type { WorkflowGuide } from "../../core/src/workflow.ts";
import { containsBox, covers, isNonBlankText, workflowExtents } from "../../core/src/workflowGeometry.ts";
import { evaluateLoftSlice, loftPointAt } from "../../core/src/workflowGuideProfiles.ts";
import { readGuides, requiredMacroBounds } from "../../core/src/workflowPlanning.ts";
import { buildPositionKey } from "./buildInspection.ts";
import { forEachBoxCell } from "./workflowBoxCells.ts";
import type { CompileWorkflowCandidateRequest, workflowBudget } from "./agentProgramsV2Model.ts";
import { digestWorkflowJson } from "./workflowDigest.ts";
import { guideQueryLimits } from "./workflowGuideLimits.ts";

type Budget = ReturnType<typeof workflowBudget>;
type ProfiledGuide = WorkflowGuide & { loftProfile: NonNullable<WorkflowGuide["loftProfile"]> };
type ReadScope = { boxes: readonly PartBox[]; accepts?: (position: Position) => boolean };

function charge(budget: Budget, visits: number) {
  for (let i = 0; i < visits; i++) budget.visit();
}

export function guideBoxesCover(boxes: readonly PartBox[], box: PartBox, budget: Budget): boolean {
  charge(budget, boxes.length);
  if (boxes.some(source => containsBox(source, box))) return true;
  // The exact union sweep can traverse up to two face events per box on both Y and Z.
  charge(budget, 4 * boxes.length ** 3);
  return covers(box, boxes);
}

function compareBoxes(a: PartBox, b: PartBox) {
  return a.min.y - b.min.y || a.min.z - b.min.z || a.min.x - b.min.x ||
    a.max.y - b.max.y || a.max.z - b.max.z || a.max.x - b.max.x;
}

function assertScopeCoverage(scope: ReadScope, box: PartBox, budget: Budget) {
  const outside = () => new RangeError("Loft guide is outside the active voxel scope.");
  if (!guideBoxesCover(scope.boxes, box, budget)) throw outside();
  const { accepts } = scope;
  if (accepts) forEachBoxCell(box, (x, y, z) => {
    budget.visit();
    if (!accepts({ x, y, z })) throw outside();
  });
}

/** Tracks only authorized analytic guide reads. The map belongs to one construction job. */
export function workflowGuideReads(request: CompileWorkflowCandidateRequest, guides: ReadonlyMap<string, WorkflowGuide>,
  budget: Budget, activeScopes: () => readonly ReadScope[]) {
  const snapshots = new Map<string, ProfiledGuide>();
  let snapshotBytes = 0;
  let resultBytes = 0;
  let calls = 0;
  const { expandable, projectBounds, writeRange, writeMask, size } = request.scope;
  const macroSize = expandable && request.scene.macro ? requiredMacroBounds(request.scene.macro, size) : undefined;
  const bounds = macroSize ? { min: projectBounds.min,
    max: { x: macroSize.width - 1, y: macroSize.height - 1, z: macroSize.length - 1 } } : projectBounds;
  const target = request.shellBaseline ? request.scene.interior?.guides.find(g => g.guideId === request.guideId)
    : guides.get(request.guideId);

  function assertReadBounds(boxes: readonly PartBox[]) {
    for (const box of boxes) {
      budget.visit();
      if (!target || !containsBox(bounds, box) || writeRange && !containsBox(writeRange, box) ||
          !guideBoxesCover(target.boxes, box, budget)) {
        throw new RangeError("Loft guide is outside the job's read bounds.");
      }
      if (writeMask) forEachBoxCell(box, (x, y, z) => {
        budget.visit();
        if (!writeMask.has(buildPositionKey({ x, y, z }))) throw new RangeError("Loft guide is outside the exact selection.");
      });
      activeScopes().forEach(scope => assertScopeCoverage(scope, box, budget));
    }
  }

  function read(id: unknown): ProfiledGuide {
    budget.check();
    budget.visit();
    if (++calls > guideQueryLimits.calls) throw new RangeError("Loft guide calls exceed the job budget.");
    if (!isNonBlankText(id, 256) || id.includes("\0")) throw new TypeError("Expected a loft guide ID.");
    const previous = snapshots.get(id);
    if (previous) {
      assertReadBounds(previous.boxes);
      return previous;
    }
    const guide = guides.get(id);
    if (!guide?.loftProfile) throw new Error("No readable loft profile for this guide ID. Supply a validated profile or use inline loft slices.");
    if (snapshots.size >= guideQueryLimits.guides) throw new RangeError("Too many loft guides read by one job.");
    const [canonical] = readGuides([guide], "loft guide", workflowExtents(macroSize ?? size), (slices, work) => charge(budget, slices + work));
    canonical.boxes.sort(compareBoxes);
    assertReadBounds(canonical.boxes);
    const profile = canonical.loftProfile!;
    // Charge both the scalar data and conservative backing storage for each box and slice.
    snapshotBytes += JSON.stringify(canonical).length * 2 + canonical.boxes.length * 256 + profile.slices.length * 192 + 1024;
    if (snapshotBytes > guideQueryLimits.hostSnapshotBytes) throw new RangeError("Loft guide snapshots exceed the host byte budget.");
    profile.slices.forEach(Object.freeze);
    Object.freeze(profile.slices);
    Object.freeze(profile);
    canonical.boxes.forEach(box => { Object.freeze(box.min); Object.freeze(box.max); Object.freeze(box); });
    Object.freeze(canonical.boxes);
    const snapshot = Object.freeze(canonical as ProfiledGuide);
    snapshots.set(id, snapshot);
    return snapshot;
  }

  function query(id: unknown, kind: "sample" | "pointAt", y: unknown, angle?: unknown): string {
    const { loftProfile } = read(id);
    if (typeof y !== "number" || !Number.isFinite(y) ||
        kind === "pointAt" && (typeof angle !== "number" || !Number.isFinite(angle))) {
      throw new TypeError("Loft guide height and angle must be finite numbers.");
    }
    charge(budget, loftProfile.slices.length);
    const sample = evaluateLoftSlice(loftProfile, y);
    const result = JSON.stringify(kind === "sample" ? sample : loftPointAt(sample, angle as number));
    // The wire records contain only ASCII property names and numeric data.
    resultBytes += result.length;
    if (result.length > guideQueryLimits.resultBytes || resultBytes > guideQueryLimits.totalResultBytes) {
      throw new RangeError("Loft guide results exceed the Guest byte budget.");
    }
    return result;
  }

  return {
    read, query,
    async dependency() {
      if (!snapshots.size) return null;
      budget.check();
      const ordered = [...snapshots.entries()].sort(([a], [b]) => a < b ? -1 : 1).map(([, guide]) => guide);
      return ["loft-guides-v1", await digestWorkflowJson(ordered)] as const;
    },
    dispose() { snapshots.clear(); },
  };
}
