import { EditOperationError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import type { ScenePart, Position, SceneQueryHandle, WorkflowSceneState } from "../../../packages/core/src/index.ts";
import type { BuildContext } from "./buildContext.ts";
import { strictReplicationWriteError, type ProjectSummaryFields } from "./projectPersistenceProtocol.ts";
import { projectDimensions, projectSizeAxes, projectSizeFits } from "./projectSize.ts";
import type { Size } from "./scene.ts";

type Category = "history" | "parts" | "recipes" | "source" | "spawn";
type Box = { from: Position; to: Position };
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

export function unreadableProjectResize(error: unknown) {
  return new ProjectResizeError("project_resize_invalid_data", "The retained history or its attachments could not be read. Reopen the project before resizing.",
    { reason: error instanceof Error ? error.message : String(error) });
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

export type ResizeLimits = { size: Size; positions: Partial<Record<keyof Size, number>> };
export function resizeLiveShrinkInvalid(reason: string) {
  return new ProjectResizeError("project_resize_invalid_data", reason, { reason });
}

function limits(): ResizeLimits { return { size: { width: 1, height: 1, length: 1 }, positions: {} }; }

export function includeResizePoint(limit: ResizeLimits, point: Position, position: number) {
  for (const dimension of projectDimensions) {
    const coordinate = point[projectSizeAxes[dimension]];
    if (!Number.isSafeInteger(coordinate) || coordinate < 0 || coordinate >= Number.MAX_SAFE_INTEGER) {
      throw resizeLiveShrinkInvalid(`Invalid geometry at history position ${position}. Reopen the project before retrying.`);
    }
    const maximum = coordinate + 1;
    if (maximum <= 1 || maximum < limit.size[dimension]) continue;
    const prior = limit.positions[dimension];
    limit.positions[dimension] = maximum > limit.size[dimension] || prior === undefined ? position : Math.min(prior, position);
    limit.size[dimension] = maximum;
  }
}

export function resizeBounds() {
  return { history: limits(), parts: limits(), recipes: limits(), source: limits(), spawn: limits() };
}

export function includeResizeParts(limits: ResizeLimits, parts: readonly ScenePart[], position: number) {
  for (const part of parts) {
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
    includeResizePoint(limits, max, position);
  }
}

function occupiedBounds(query: SceneQueryHandle) {
  const from = { x: Infinity, y: Infinity, z: Infinity }, to = { x: -1, y: -1, z: -1 };
  query.forEachBlock(block => {
    for (const axis of ["x", "y", "z"] as const) {
      from[axis] = Math.min(from[axis], block[axis]);
      to[axis] = Math.max(to[axis], block[axis]);
    }
  });
  return from.x === Infinity ? null : { from, to };
}

export function assertResizeFootprint(target: Size, bounds: Record<Category, ResizeLimits>, query: SceneQueryHandle) {
  const categories = Object.keys(bounds) as Category[];
  const blockedBy = categories.filter(name => !projectSizeFits(bounds[name].size, target));
  if (!blockedBy.length) return;
  const minimumSize = limits().size;
  for (const dimension of projectDimensions) minimumSize[dimension] = Math.max(...categories.map(name => bounds[name].size[dimension]));
  const category = blockedBy[0];
  const { size, positions } = bounds[category];
  const dimension = projectDimensions.find(axis => size[axis] > target[axis])!;
  const position = category === "source" ? undefined : positions[dimension];
  const where = position === undefined ? `The ${category} requires ${dimension} ${size[dimension]}.` :
    `${projectSizeAxes[dimension].toUpperCase()}=${size[dimension] - 1} occurs in ${category} at history position ${position}.`;
  const { width, height, length } = minimumSize;
  throw new ProjectResizeError("project_resize_would_clip", `The saved project needs at least ${width} × ${height} × ${length}. ${where}`,
    { requestedSize: target, minimumSize, occupiedBounds: occupiedBounds(query), blockedBy });
}
