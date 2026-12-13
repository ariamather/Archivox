import { EditOperationError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import type { Position, SceneQueryHandle, WorkflowSceneState } from "../../../packages/core/src/index.ts";
import { validateWorkflowSceneState } from "../../../packages/core/src/workflowScene.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import type { BuildContext } from "./buildContext.ts";
import { strictReplicationWriteError, type ProjectBase, type ProjectEdit, type ProjectJson,
  type ProjectSummaryFields } from "./projectPersistenceProtocol.ts";
import { projectDimensions, projectSizeAxes, projectSizeFits } from "./projectSize.ts";
import type { Size } from "./scene.ts";

type Category = "history" | "parts" | "recipes" | "source" | "spawn";
type Dimension = typeof projectDimensions[number];
type Box = { from: Position; to: Position };
type Witness = { position: number; coordinate: number };
type Limits = { size: Size; witnesses: Partial<Record<Dimension, Witness>> };
type ResizeErrorCode = "project_resize_would_clip" | "project_resize_workflow" | "project_resize_navigation" |
  "project_resize_scope" | "project_resize_invalid_data";
type ResizeErrorDetails = {
  requestedSize?: Size;
  minimumSize?: Size;
  occupiedBounds?: Box | null;
  blockedBy?: Category[];
  historyPosition?: number;
  reason?: string;
};

export class ProjectResizeError extends EditOperationError {
  readonly details: ResizeErrorDetails;

  constructor(code: ResizeErrorCode, message: string, details: ResizeErrorDetails = {}) {
    super(code, message);
    this.details = details;
  }
}

export type ProjectResizeScope = Pick<BuildContext, "writeRange" | "writeMask">;

export function validateProjectResizeEligibility(summary: ProjectSummaryFields, scene: WorkflowSceneState, activeRun: boolean) {
  let reason;
  if (summary.workflowMode === "strict_replication") reason = strictReplicationWriteError;
  else if (activeRun) reason = "An unarchived workflow run occupies this project. Archive the run before resizing.";
  else if (scene.shellLock) reason = "This project has a protected shell.";
  else if (scene.scopeLock) reason = "This project has a workflow scope lock.";
  else if (scene.ownership.length) reason = "This project has workflow-managed ownership.";
  else if (scene.importedShellMarker) reason = "This project has a protected imported shell.";
  else if (scene.interior?.permits.length) reason = "This project has active interior permits.";
  if (reason) throw new ProjectResizeError("project_resize_workflow", reason, { reason });
}

function validCoordinate(coordinate: unknown): coordinate is number {
  return typeof coordinate === "number" && Number.isSafeInteger(coordinate) && coordinate >= 0;
}

function validPoint(point: Position) {
  return !!point && projectDimensions.every(dimension => validCoordinate(point[projectSizeAxes[dimension]]));
}

function validBox(from: Position, to: Position) {
  return validPoint(from) && validPoint(to) &&
    projectDimensions.every(dimension => from[projectSizeAxes[dimension]] <= to[projectSizeAxes[dimension]]);
}

function containsPoint(from: Position, to: Position, point: Position) {
  return projectDimensions.every(dimension => {
    const axis = projectSizeAxes[dimension];
    return from[axis] <= point[axis] && point[axis] <= to[axis];
  });
}

export function validateProjectResizeScope(target: Size, { writeRange, writeMask }: ProjectResizeScope) {
  if (writeRange && validBox(writeRange.min, writeRange.max) &&
      projectDimensions.every(dimension => writeRange.max[projectSizeAxes[dimension]] < target[dimension])) return;
  if (!writeRange && !writeMask) return;
  const reason = "The write lock must fit inside the new dimensions. Change or clear the write lock before resizing.";
  throw new ProjectResizeError("project_resize_scope", reason, { requestedSize: target, reason });
}

function invalidFootprint(category: Category, position: number) {
  const reason = `Invalid ${category} geometry at history position ${position}. Reopen the project before retrying.`;
  return new ProjectResizeError("project_resize_invalid_data", reason, { historyPosition: position, reason });
}

function newLimits(): Limits {
  return { size: { width: 1, height: 1, length: 1 }, witnesses: {} };
}

function includePoint(limits: Limits, point: Position, category: Category, position: number) {
  if (!validPoint(point)) throw invalidFootprint(category, position);
  for (const dimension of projectDimensions) {
    const coordinate = point[projectSizeAxes[dimension]];
    if (coordinate + 1 <= limits.size[dimension]) continue;
    limits.size[dimension] = coordinate + 1;
    limits.witnesses[dimension] = { position, coordinate };
  }
}

function includeParts(limits: Limits, parts: ProjectEdit["partChanges"], position: number) {
  for (const part of parts) {
    if ("removed" in part) continue;
    const { min, max } = part;
    if (!validBox(min, max)) throw invalidFootprint("parts", position);
    for (const box of part.boxes ?? []) {
      if (!validBox(box.min, box.max) || !containsPoint(min, max, box.min) || !containsPoint(min, max, box.max)) {
        throw invalidFootprint("parts", position);
      }
    }
    for (const cell of part.cells ?? []) {
      if (!validPoint(cell) || !containsPoint(min, max, cell)) throw invalidFootprint("parts", position);
    }
    includePoint(limits, max, "parts", position);
  }
}

function jsonRecord(value: ProjectJson | undefined): { [key: string]: ProjectJson } | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function recipePoint(value: ProjectJson | undefined, position: number): Position {
  const { x, y, z } = jsonRecord(value) ?? {};
  if (!validCoordinate(x) || !validCoordinate(y) || !validCoordinate(z)) throw invalidFootprint("recipes", position);
  return { x, y, z };
}

function includeRecipeBox(limits: Limits, value: ProjectJson | undefined, position: number) {
  const box = jsonRecord(value);
  const from = recipePoint(box?.from, position);
  const to = recipePoint(box?.to, position);
  if (!validBox(from, to)) throw invalidFootprint("recipes", position);
  includePoint(limits, to, "recipes", position);
}

function includeRecipes(limits: Limits, records: readonly ProjectJson[], markers: ReadonlyMap<string, number>) {
  for (const record of records) {
    const entry = jsonRecord(record);
    if (typeof entry?.marker !== "string") throw invalidFootprint("recipes", 0);
    const position = markers.get(entry.marker);
    if (position === undefined) continue;
    const parts = jsonRecord(entry.recipe)?.parts;
    if (!Array.isArray(parts)) throw invalidFootprint("recipes", position);
    for (const value of parts) {
      const part = jsonRecord(value);
      includeRecipeBox(limits, part?.bounds, position);
      if (part?.own !== undefined) includeRecipeBox(limits, part.own, position);
    }
  }
}

function validateWorkflow(state: WorkflowSceneState, target: Size, position: number) {
  try {
    validateWorkflowSceneState(state, target);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ProjectResizeError("project_resize_workflow",
      `Workflow geometry at history position ${position} does not fit. ${reason}`, { historyPosition: position, reason });
  }
}

type Navigation = Pick<typeof import("./agentNavigation.ts"), "resolveAgentSpawn" | "agentTourPlan">;

function navigationFailure(what: string, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  return new ProjectResizeError("project_resize_navigation", `${reason} Clear or reset the saved ${what} before shrinking.`, { reason });
}

function includeSpawn(limits: Limits, query: SceneQueryHandle, previous: Size, target: Size,
  spawn: NonNullable<InspectionSettings["spawn"]>, resolve: Navigation["resolveAgentSpawn"]) {
  try {
    const { feet } = resolve({ query, size: previous }, spawn);
    includePoint(limits, spawn, "spawn", 0);
    const standingHeight = Math.ceil(feet.y + 1.8);
    if (standingHeight > limits.size.height) {
      limits.size.height = standingHeight;
      delete limits.witnesses.height;
    }
    if (!projectSizeFits(limits.size, target)) return;
    const next = resolve({ query, size: target }, spawn).feet;
    if (next.x !== feet.x || next.y !== feet.y || next.z !== feet.z) throw new Error("The saved spawn would move.");
  } catch (error) {
    throw navigationFailure("spawn", error);
  }
}

function validateRoute(route: NonNullable<InspectionSettings["route"]>, target: Size, plan: Navigation["agentTourPlan"]) {
  try {
    plan(route, target);
  } catch (error) {
    throw navigationFailure("tour", error);
  }
}

function occupiedBounds(query: SceneQueryHandle) {
  let bounds: Box | null = null;
  query.forEachBlock(({ x, y, z }) => {
    if (!bounds) {
      bounds = { from: { x, y, z }, to: { x, y, z } };
      return;
    }
    bounds.from.x = Math.min(bounds.from.x, x);
    bounds.from.y = Math.min(bounds.from.y, y);
    bounds.from.z = Math.min(bounds.from.z, z);
    bounds.to.x = Math.max(bounds.to.x, x);
    bounds.to.y = Math.max(bounds.to.y, y);
    bounds.to.z = Math.max(bounds.to.z, z);
  });
  return bounds;
}

function assertFootprintFits(target: Size, limits: Record<Category, Limits>, query: SceneQueryHandle) {
  const categories = Object.entries(limits) as [Category, Limits][];
  const blocked = categories.filter(([, limit]) => !projectSizeFits(limit.size, target));
  if (!blocked.length) return;
  const minimumSize = newLimits().size;
  for (const dimension of projectDimensions) {
    minimumSize[dimension] = Math.max(...categories.map(([, limit]) => limit.size[dimension]));
  }
  const [category, limit] = blocked[0]!;
  const dimension = projectDimensions.find(axis => limit.size[axis] > target[axis])!;
  const witness = category === "source" ? undefined : limit.witnesses[dimension];
  const where = witness
    ? ` ${projectSizeAxes[dimension].toUpperCase()}=${witness.coordinate} occurs in ${category} at history position ${witness.position}.`
    : ` The ${category} requires ${dimension} ${limit.size[dimension]}.`;
  const message = `The saved project needs at least ${minimumSize.width} × ${minimumSize.height} × ${minimumSize.length}.${where}`;
  throw new ProjectResizeError("project_resize_would_clip", message, { requestedSize: target, minimumSize,
    occupiedBounds: occupiedBounds(query), blockedBy: blocked.map(([name]) => name) });
}

export function validateProjectShrink({ target, previous, base, path, query, sourceSize, recipes = [], inspection, navigation }: {
  target: Size;
  previous: Size;
  base: ProjectBase;
  path: readonly ProjectEdit[];
  query: SceneQueryHandle;
  sourceSize?: Size;
  recipes?: readonly ProjectJson[];
  inspection?: InspectionSettings;
  navigation?: Navigation;
}) {
  const limits = { history: newLimits(), parts: newLimits(), recipes: newLimits(), source: newLimits(), spawn: newLimits() };
  const markers = new Map<string, number>();
  for (const block of base.blocks) includePoint(limits.history, block, "history", 0);
  includeParts(limits.parts, base.parts, 0);
  validateWorkflow(base.workflow, target, 0);
  for (const { position, blocks, partChanges, meta, workflow } of path) {
    for (const block of blocks) includePoint(limits.history, block, "history", position);
    includeParts(limits.parts, partChanges, position);
    if (meta?.marker) markers.set(meta.marker, position);
    if (workflow) validateWorkflow(workflow, target, position);
  }
  includeRecipes(limits.recipes, recipes, markers);
  if (sourceSize) {
    const { width, height, length } = sourceSize;
    includePoint(limits.source, { x: width - 1, y: height - 1, z: length - 1 }, "source", 0);
  }
  if (inspection?.spawn || inspection?.route) {
    if (!navigation) throw new Error("Saved navigation requires the resize navigation validators.");
    if (inspection.spawn) includeSpawn(limits.spawn, query, previous, target, inspection.spawn, navigation.resolveAgentSpawn);
    if (inspection.route) validateRoute(inspection.route, target, navigation.agentTourPlan);
  }
  assertFootprintFits(target, limits, query);
}
