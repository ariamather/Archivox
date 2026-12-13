import type { ShellLock, WorkflowSceneState, WorkflowSize } from "./workflow.ts";
import { workflowRootScope } from "./workflowScope.ts";
import { definedFields, invalid, object, optionalFields, readOptional, sameWorkflowValue, workflowExtents } from "./workflowGeometry.ts";
import { validatePartOwnership } from "./workflowOwnership.ts";
import { indexWorkflowGuides, readGuides, readInterior, readShellLock, readWorkflowScopeLock, validateMacroSpatialSpec } from "./workflowPlanning.ts";
import type { LoftProfileBudget } from "./workflowGuideProfiles.ts";

export { sameWorkflowValue };

function sameShellLock(first: ShellLock, second: ShellLock,
  equalParts: (first: readonly string[], second: readonly string[]) => boolean = sameWorkflowValue) {
  return first.baseMarker === second.baseMarker && equalParts(first.partIds, second.partIds);
}

function sameLockPartSet(shell: readonly string[], scope: readonly string[]) {
  return sameWorkflowValue([...shell].sort(), [...scope].sort());
}

export function workflowScopeMatchesShell(scene: WorkflowSceneState, scopeId: string) {
  const { shellLock, scopeLock } = scene;
  return !!shellLock?.partIds.length && scopeLock?.scopeId === scopeId && sameShellLock(scopeLock, shellLock);
}

/** Returns an independent validated scene state, including all attached plans and sparse ownership. */
export function validateWorkflowSceneState(input: unknown, size?: WorkflowSize, reserveHistory?: LoftProfileBudget): WorkflowSceneState {
  const value = object(input, "workflow", ["guides", "ownership", "macro", "interiorPlan", "interior", "shellLock", "scopeLock"]);
  const extents = workflowExtents(size);
  const guides = readGuides(value.guides, "workflow.guides", extents, reserveHistory);
  const byId = indexWorkflowGuides(guides);
  const ownership = validatePartOwnership(value.ownership, size);
  for (const part of ownership) {
    if (!byId.has(part.guideId)) invalid("workflow.ownership", `unknown guide ${part.guideId} for ${part.partId}`);
  }
  const { macro, scopeLock, shellLock: storedShell } = optionalFields(value, "workflow", {
    macro: raw => validateMacroSpatialSpec(raw, size, reserveHistory), scopeLock: readWorkflowScopeLock, shellLock: readShellLock,
  });
  let shellLock = storedShell;
  if (scopeLock?.scopeId === workflowRootScope) {
    const { baseMarker, partIds } = scopeLock;
    if (shellLock && !sameShellLock(shellLock, scopeLock, sameLockPartSet)) {
      invalid("workflow.scopeLock", "root lock disagrees with the accepted shell");
    }
    shellLock ??= { baseMarker, partIds: [...partIds] };
  }
  const parts = new Set(ownership.map(part => part.partId));
  for (const [name, lock] of [["shellLock", shellLock], ["scopeLock", scopeLock]] as const) {
    if (lock?.partIds.some(id => !parts.has(id))) invalid(`workflow.${name}`, "unknown locked part");
  }

  const interiorPlan = readOptional(value.interiorPlan, "workflow.interiorPlan", (raw, path) => {
    if (!macro) invalid(path, "requires macro guides");
    const marker = (raw as { baseMarker?: string } | null)?.baseMarker;
    return readInterior(raw, macro, undefined, [], extents, marker, reserveHistory);
  });
  const interior = readOptional(value.interior, "workflow.interior", (raw, path) => {
    if (!macro || !shellLock) invalid(path, "requires a macro plan and an accepted shell");
    return readInterior(raw, macro, shellLock, ownership, extents, undefined, reserveHistory);
  });
  const plans = { macro, interiorPlan, interior };
  for (const guide of Object.values(plans).flatMap(plan => plan?.guides ?? [])) {
    if (!sameWorkflowValue(guide, byId.get(guide.guideId))) invalid("workflow.guides", `registry disagrees with planned guide ${guide.guideId}`);
  }
  return { guides, ownership, ...definedFields({ ...plans, shellLock, scopeLock }) };
}
