import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { projectUnitWriteScope, sameUnitContract, sameUnitVersion, unitApertureCandidates,
  unitVersion } from "../../../packages/agent-tools/src/unit-binding.ts";
import type { PartBox } from "../../../packages/core/src/parts.ts";
import type { SiteFrame, UnitBinding, XYZ } from "../../../packages/masterplan/src/index.ts";
import type { BuildScope } from "./buildContext.ts";
import { activeSite } from "./site/session.ts";

type FocusedUnit = { binding: UnitBinding; origin: XYZ; sourceRevision: number };
let lastFocus: { frame: SiteFrame; projectId: string; focus: string; unit?: FocusedUnit } | undefined;

export function focusedUnit(projectId: string): FocusedUnit | undefined {
  const site = activeSite();
  if (!site?.focus) {
    lastFocus = undefined;
    return;
  }
  const frame = site.store.frame;
  if (lastFocus?.frame === frame && lastFocus.projectId === projectId && lastFocus.focus === site.focus) return lastFocus.unit;
  const { plan, heads } = frame;
  const unit = plan.units.find(({ id }) => id === site.focus);
  const manifest = unit && heads[unit.id].project.manifest;
  const result = unit && manifest && (unit.projectId === projectId || manifest.sourceProjectId === projectId)
    ? { binding: site.store.binding(unit.id), origin: unit.origin, sourceRevision: manifest.sourceRevision } : undefined;
  lastFocus = { frame, projectId, focus: site.focus, unit: result };
  return result;
}

export function verifyFocusedUnit(projectId: string, expected: BuildScope["unitScope"]) {
  const current = focusedUnit(projectId);
  if ((!current && activeSite()?.focus) || !sameUnitVersion(expected, current?.binding)) {
    throw editError("stale_guards", "The focused Unit revision or contract changed. Read the current scene before editing.");
  }
}

export function refreshUnitScope(current: BuildScope, scope: BuildScope, before: FocusedUnit | undefined, after: FocusedUnit | undefined,
  { projectBounds, revision }: { projectBounds: PartBox; revision: number }, refit: boolean) {
  if (refit || !sameUnitContract(before?.binding, after?.binding) ||
      JSON.stringify(before?.binding.inputs) !== JSON.stringify(after?.binding.inputs)) {
    return applyUnitScope({ ...scope, contextRevision: current.contextRevision + 1 }, after, projectBounds);
  }
  if (!current.unitScope || !before || !after || sameUnitVersion(before.binding, after.binding)) return current;
  // The project generation already invalidates guards from before a mirrored local edit.
  const mirrored = before.sourceRevision !== after.sourceRevision && after.sourceRevision === revision;
  return { ...current, contextRevision: current.contextRevision + (mirrored ? 0 : 1),
    unitScope: { ...current.unitScope, ...unitVersion(after.binding) } };
}

export function applyUnitScope(scope: BuildScope, unit: ReturnType<typeof focusedUnit>, projectBounds: PartBox): BuildScope {
  if (!unit) return scope;
  const { binding, origin } = unit;
  const { maskLimited, ...write } = projectUnitWriteScope(binding, origin, projectBounds, scope);
  return { ...scope, ...write, unitScope: { ...unitVersion(binding), inputs:binding.inputs, origin, halo: binding.halo, maskLimited,
    apertureCandidates: unitApertureCandidates(binding) } };
}
