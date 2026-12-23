import { EditOperationError, editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { sameUnitVersion } from "../../../../packages/agent-tools/src/unit-binding.ts";
import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import { binding, envelope, stale, type Proposal, type SiteManifest, type SiteStore, type UnitEntry } from "../../../../packages/masterplan/src/index.ts";
import type { PinnedProject } from "../../../../packages/project-file/src/v6Project.ts";
import { isIdentifier, type ProjectHead } from "../projectStore/records.ts";
import { refreshProjectDocumentVisibility, type ProjectLiveScope } from "../projectStore/scope.ts";
import { readProjectHead } from "../projectStore/session.ts";
import { readWorkflowRun } from "../workflowStorage.ts";
import { blankUnit } from "./exchange.ts";
import { requireSavedUnitPin, type UnitLink } from "./unitTransition.ts";
import { unitRun } from "./workflow.ts";

function addedUnits(store: SiteStore, candidate: Proposal) {
  const projects = new Set(store.frame.plan.units.map(unit => unit.projectId));
  return candidate.plan.units.filter(unit => !projects.has(unit.projectId));
}

export async function applySiteProposal(copy: SiteStore, candidate: Proposal, check: () => void,
  createBlank = blankUnit) {
  validateLayoutUnitNames(candidate.plan);
  const additions: Record<string, PinnedProject> = Object.create(null);
  try {
    for (const unit of addedUnits(copy, candidate)) {
      check();
      additions[unit.projectId] = await createBlank(unit);
    }
    check();
    await copy.approve(candidate, additions);
    check();
  } finally {
    const released = await Promise.allSettled(Object.values(additions).map(async pin => pin.release()));
    const failure = released.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }
}

export const layoutFields = (candidate: Proposal) => [...new Set(candidate.diff.map(({ field }) => field))].sort();
const invalid = (detail: string) => editError("invalid_arguments", detail);
const unlink = () => editError("unit_link_mismatch", "Save and synchronize the associated Unit, then call site.unfocus_unit before changing its binding.");

export function validateLayoutUnitNames(plan: SiteManifest) {
  for (const { name } of plan.units) {
    if (typeof name !== "string" || !name.length || name.length > 256 || /[\x00-\x1f\x7f-\x9f]/u.test(name)) {
      throw invalid("Each Unit must have a name of 1–256 UTF-16 code units without control characters.");
    }
  }
}

function validateNewUnit(unit: UnitEntry, reserved: Set<string>) {
  const { max } = envelope(unit.territory);
  if (!isIdentifier(unit.id, 256) || !isIdentifier(unit.projectId) || reserved.has(unit.projectId) ||
      max.some((value, axis) => value < unit.origin[axis] || value - unit.origin[axis] >= 768)) {
    throw invalid("A new Unit requires a unique unused project ID, a focusable Unit ID, and dimensions from 1 to 768.");
  }
}

function validateLayout(base: SiteStore, candidate: Proposal) {
  const { plan } = candidate;
  const previous = base.frame.plan;
  if (!candidate.diff.length) throw invalid("The layout has no changes.");
  if (!sameWorkflowValue(previous.terrain.base, plan.terrain.base) || !sameWorkflowValue(previous.instances, plan.instances) ||
      previous.style.palette !== plan.style.palette) throw invalid("Use Studio to change Site assets.");
  if (plan.links.some(link => stale(plan, link))) throw invalid("Rebind stale Site connections before saving the layout.");
  const oldUnits = new Map(previous.units.map(unit => [unit.id, unit]));
  const reserved = new Set<string>();
  for (const [projectId, head] of base.layoutHistory().projects) {
    reserved.add(projectId);
    reserved.add(head.project.manifest.sourceProjectId);
  }
  for (const unit of previous.units) {
    reserved.add(unit.projectId);
    reserved.add(base.frame.heads[unit.id].project.manifest.sourceProjectId);
  }
  for (const frame of base.snapshots().values()) {
    for (const unit of frame.plan.units) {
      reserved.add(unit.projectId);
      reserved.add(frame.heads[unit.id].project.manifest.sourceProjectId);
    }
  }
  for (const unit of plan.units) {
    const old = oldUnits.get(unit.id);
    if (!old) validateNewUnit(unit, reserved);
    else if (unit.projectId !== old.projectId) throw invalid("An existing Unit must retain its project ID.");
  }
}

function changedRows<T extends { id: string }>(previous: T[], next: T[]) {
  const before = new Map(previous.map(row => [row.id, row]));
  const after = new Map(next.map(row => [row.id, row]));
  return [...previous.filter(row => !sameWorkflowValue(row, after.get(row.id))),
    ...next.filter(row => !sameWorkflowValue(row, before.get(row.id)))];
}

function affectedUnits(before: SiteManifest, after: SiteManifest, fields: string[]) {
  if (fields.some(field => ["style", "terrain", "parcels", "kits", "keepouts"].includes(field))) {
    return new Set([...before.units, ...after.units].map(unit => unit.id));
  }
  const affected = changedRows(before.units, after.units).map(unit => unit.id);
  affected.push(...changedRows(before.ports, after.ports).map(port => port.unitId));
  const links = changedRows(before.links, after.links);
  if (fields.includes("route")) {
    links.push(...before.links.filter(link => link.id === before.route?.linkId), ...after.links.filter(link => link.id === after.route?.linkId));
  }
  for (const { a, b, via } of links) affected.push(a.unitId, b.unitId, ...(via ? [via] : []));
  if (fields.includes("checklist")) {
    const refs = [...before.checklist ?? [], ...after.checklist ?? []];
    affected.push(...refs.map(ref => ref.unitId));
  }
  return new Set(affected);
}

async function inactiveLayoutProjects(base: SiteStore, candidate: Proposal, source: ProjectHead, scope: ProjectLiveScope) {
  const affected = affectedUnits(base.frame.plan, candidate.plan, layoutFields(candidate));
  const projects = new Set([source.id]);
  for (const id of affected) {
    const pin = base.frame.heads[id]?.project;
    if (!pin) continue;
    projects.add(pin.manifest.sourceProjectId);
    if (await unitRun(pin, scope.signal) || pin.manifest.workflowRun) {
      throw editError("workflow_active", "Archive the affected Unit workflow before changing the Site layout.");
    }
  }
  for (const unit of addedUnits(base, candidate)) {
    if (await refreshProjectDocumentVisibility(scope, unit.projectId) || await readProjectHead(unit.projectId, scope)) {
      throw invalid("A new Unit cannot refer to an existing local project.");
    }
    projects.add(unit.projectId);
  }
  for (const project of projects) {
    if (await readWorkflowRun(project, scope)) throw editError("workflow_active", "Archive the affected workflow before changing the Site layout.");
  }
  return [...projects];
}

async function verifyLink(base: SiteStore, candidate: Proposal, link: UnitLink | undefined, head: ProjectHead, scope: ProjectLiveScope) {
  if (!link) return;
  const { unitId, projectId, checkout } = link;
  const old = base.frame.plan.units.find(unit => unit.id === unitId);
  const unit = candidate.plan.units.find(unit => unit.id === unitId);
  if (checkout || projectId !== head.id || !old || unit?.projectId !== old.projectId) throw unlink();
  await requireSavedUnitPin(base, unitId, head, scope);
  const before = base.binding(unitId), after = binding({ ...base.frame, plan: candidate.plan }, unitId);
  if (!sameUnitVersion(before, after) || !sameWorkflowValue(before.inputs, after.inputs)) throw unlink();
}

export async function prepareLayoutCopy(base: SiteStore, candidate: Proposal, link: UnitLink | undefined,
  head: ProjectHead, scope: ProjectLiveScope) {
  await verifyLink(base, candidate, link, head, scope);
  validateLayout(base, candidate);
  const inactive = await inactiveLayoutProjects(base, candidate, head, scope);
  const next = base.copy();
  try { await applySiteProposal(next, candidate, scope.verifyCurrent); }
  catch (error) {
    scope.verifyCurrent();
    if (error instanceof EditOperationError) throw error;
    throw invalid(error instanceof Error ? error.message : "The layout cannot be applied to the saved Unit contents.");
  }
  if (link && base.frame.heads[link.unitId] !== next.frame.heads[link.unitId]) throw unlink();
  scope.verifyCurrent();
  return { next, inactive, additions: addedUnits(base, candidate).map(unit => unit.projectId) };
}
