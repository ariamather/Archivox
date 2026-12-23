import { axes, containsPoint, isWorkflowObject as isRecord } from "../../core/src/workflowGeometry.ts";
import { integerInRange } from "../../core/src/workflowNumbers.ts";
import { coordinateKey } from "../../core/src/sceneOverlay.ts";
import { isNamespacedBlockId } from "../../mod-resources/src/resource-values.ts";
import { prepareMaterialPair } from "./material-state.ts";
import type { BuildBlockCatalog } from "./build-operations.ts";
import type { Position, SceneBlock, SceneHistory } from "../../core/src/index.ts";

/** Both corners are inclusive, in scene coordinates. */
export interface BlockRange {
  min: Position;
  max: Position;
}

export interface EditBinding {
  windowSessionId: string;
  projectId: string;
  generation: number;
  selectionRevision: number;
}

/** Supplied by the caller that owns the active window, project and selection. */
export interface ScopedEditContext extends EditBinding {
  selection: BlockRange | null;
  selectionMask?: ReadonlySet<string>;
  /** Independent user authorization. The ordinary selection may change without moving this lock. */
  writeRange?: BlockRange | null;
  writeMask?: ReadonlySet<string>;
  projectBounds?: BlockRange;
  expandable?: boolean;
  templateDataVersion?: number;
  blockCatalog?: BuildBlockCatalog;
  scene: Pick<SceneHistory, "blocks"> & Partial<Pick<SceneHistory, "blockAt" | "blockCount">> & {
    readBlocks?(range: BlockRange): readonly SceneBlock[];
  };
}

export interface MaterialReplacementRequest extends EditBinding {
  operationId: string;
  range: BlockRange;
  fromBlockId: string;
  toBlockId: string;
}

export type MaterialReplacementSkipReason = "blockEntity" | "unsupportedMaterial" | "unsupportedState" | "sameMaterial";

interface ChangedBlock {
  position: Position;
  before: string;
  after: string;
}

interface SkippedBlock {
  position: Position;
  before: string;
  reason: MaterialReplacementSkipReason;
}

export interface MaterialReplacementDiff {
  operationId: string;
  range: BlockRange;
  fromBlockId: string;
  toBlockId: string;
  /** Number of occupied cells inside the requested range. */
  inRange: number;
  matched: number;
  changed: number;
  skipped: { total: number } & Record<MaterialReplacementSkipReason, number>;
  examples: { changed: ChangedBlock[]; skipped: SkippedBlock[] };
}

export interface MaterialReplacementPlan {
  diff: MaterialReplacementDiff;
  changes: SceneBlock[];
}

const scopeErrors = {
  "stale-window": "The edit belongs to a different window session",
  "stale-project": "The edit belongs to a different project",
  "stale-generation": "The project changed since the edit was requested",
  "stale-selection": "The selection changed since the edit was requested",
  "no-selection": "The window has no active selection",
  "range-outside-selection": "The edit range extends outside the active selection. Expand the selection or resize explicitly",
  "range-outside-write-scope": "The edit extends outside the user's locked write range",
};

export class ScopedEditError extends Error {
  readonly code: keyof typeof scopeErrors;

  constructor(code: keyof typeof scopeErrors) {
    super(scopeErrors[code]);
    this.name = "ScopedEditError";
    this.code = code;
  }
}

const exampleLimit = 8;
const exampleStateLimit = 160;

export function readEditRecord(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError(message);
  return value;
}

export function readEditText(value: unknown, maxLength: number, message: string): string {
  if (typeof value !== "string" || !value.length || value.length > maxLength) throw new TypeError(message);
  return value;
}

export function readEditList(value: unknown, maxLength: number, message: string): unknown[] {
  if (!Array.isArray(value) || !value.length || value.length > maxLength) throw new RangeError(message);
  return value;
}

function identifier(value: unknown, field: string): string {
  const message = `Invalid ${field}`;
  const id = readEditText(value, 256, message);
  if (id.trim() !== id) throw new TypeError(message);
  return id;
}

export function editInteger(value: unknown, message: string, minimum = Number.MIN_SAFE_INTEGER): number {
  if (!integerInRange(value, minimum)) throw new RangeError(message);
  return value + 0;
}

function readBlockId(value: unknown, field: string): string {
  const id = identifier(value, field);
  if (!isNamespacedBlockId(id)) throw new TypeError(`Expected a namespaced block ID for ${field}`);
  return id;
}

export function readPosition(value: unknown, field: string): Position {
  const { x, y, z } = readEditRecord(value, `Expected an object for ${field}`);
  return { x: editInteger(x, `Invalid ${field}.x`), y: editInteger(y, `Invalid ${field}.y`), z: editInteger(z, `Invalid ${field}.z`) };
}

function readRange(value: unknown, field: string): BlockRange {
  const input = readEditRecord(value, `Expected an object for ${field}`);
  const min = readPosition(input.min, `${field}.min`);
  const max = readPosition(input.max, `${field}.max`);
  if (invertedCorners(min, max)) throw new RangeError(`Inverted ${field} bounds`);
  return { min, max };
}

export function parseMaterialReplacementRequest(value: unknown): MaterialReplacementRequest {
  const request = readEditRecord(value, "Expected an object for material replacement request");
  return {
    ...readEditBinding(request),
    range: readRange(request.range, "range"),
    fromBlockId: readBlockId(request.fromBlockId, "fromBlockId"),
    toBlockId: readBlockId(request.toBlockId, "toBlockId"),
  };
}

export function readEditBinding(request: Record<string, unknown>): EditBinding & { operationId: string } {
  return {
    windowSessionId: identifier(request.windowSessionId, "windowSessionId"),
    projectId: identifier(request.projectId, "projectId"),
    generation: editInteger(request.generation, "Invalid generation", 0),
    selectionRevision: editInteger(request.selectionRevision, "Invalid selectionRevision", 0),
    operationId: identifier(request.operationId, "operationId"),
  };
}

export { containsPoint as contains };

export function invertedCorners(min: Position, max: Position): boolean {
  return axes.some(axis => min[axis] > max[axis]);
}

export function containsCorners(range: BlockRange, min: Position, max: Position): boolean {
  return containsPoint(range, min) && containsPoint(range, max);
}

export function checkEditBinding(context: EditBinding, request: EditBinding): void {
  if (request.windowSessionId !== context.windowSessionId) throw new ScopedEditError("stale-window");
  if (request.projectId !== context.projectId) throw new ScopedEditError("stale-project");
  if (request.generation !== context.generation) throw new ScopedEditError("stale-generation");
  if (request.selectionRevision !== context.selectionRevision) throw new ScopedEditError("stale-selection");
}

export function requireSelection(context: ScopedEditContext): BlockRange {
  if (!context.selection) throw new ScopedEditError("no-selection");
  return context.selection;
}

export function checkScope(context: ScopedEditContext, request: EditBinding & { range: BlockRange }): void {
  checkEditBinding(context, request);
  const selection = readRange(requireSelection(context), "selection");
  const { min, max } = request.range;
  if (!containsCorners(selection, min, max)) {
    throw new ScopedEditError("range-outside-selection");
  }
  if (context.writeRange &&
      !containsCorners(context.writeRange, min, max)) {
    throw new ScopedEditError("range-outside-write-scope");
  }
}

export function inEditMask(mask: ReadonlySet<string> | undefined, key: string): boolean {
  return !mask || mask.has(key);
}

export function inWriteMask(context: ScopedEditContext, position: Position): boolean {
  return inEditMask(context.writeMask, coordinateKey(position));
}

export function checkWriteMask(context: ScopedEditContext, position: Position): void {
  if (!inWriteMask(context, position)) throw new ScopedEditError("range-outside-write-scope");
}

export function requireConstructionScene(context: ScopedEditContext): asserts context is ScopedEditContext & {
  projectBounds: BlockRange;
  scene: { blockAt: SceneHistory["blockAt"] };
} {
  if (!context.projectBounds || !context.scene.blockAt) throw new Error("Exact project bounds and block lookup are required.");
}

function skipReason(block: SceneBlock, acceptsState: ReturnType<typeof prepareMaterialPair>, sameMaterial: boolean): MaterialReplacementSkipReason | undefined {
  if (block.entity !== undefined) return "blockEntity";
  if (!acceptsState) return "unsupportedMaterial";
  if (!acceptsState(block.state)) return "unsupportedState";
  if (sameMaterial) return "sameMaterial";
}

function exampleState(state: string): string {
  if (state.length <= exampleStateLimit) return state;
  return `${state.slice(0, exampleStateLimit - 1)}…`;
}

function scan(context: ScopedEditContext, value: unknown, changes?: SceneBlock[]): MaterialReplacementDiff {
  const request = parseMaterialReplacementRequest(value);
  checkScope(context, request);

  const { operationId, range, fromBlockId, toBlockId } = request;
  const acceptsState = prepareMaterialPair(fromBlockId, toBlockId, context.blockCatalog);
  const diff: MaterialReplacementDiff = {
    operationId, range, fromBlockId, toBlockId, inRange: 0, matched: 0, changed: 0,
    skipped: { total: 0, blockEntity: 0, unsupportedMaterial: 0, unsupportedState: 0, sameMaterial: 0 },
    examples: { changed: [], skipped: [] },
  };
  const sameMaterial = fromBlockId === toBlockId;

  for (const block of context.scene.readBlocks?.(range) ?? context.scene.blocks()) {
    if (!containsPoint(range, block) || !inEditMask(context.selectionMask, coordinateKey(block)) || !inWriteMask(context, block)) continue;
    diff.inRange++;

    const id = block.state.split("[", 1)[0];
    if (id !== fromBlockId) continue;
    diff.matched++;

    const reason = skipReason(block, acceptsState, sameMaterial);
    const { x, y, z } = block;
    if (reason) {
      diff.skipped[reason]++;
      diff.skipped.total++;
      if (diff.examples.skipped.length < exampleLimit) {
        diff.examples.skipped.push({ position: { x, y, z }, before: exampleState(block.state), reason });
      }
      continue;
    }

    const state = toBlockId + block.state.slice(fromBlockId.length);
    diff.changed++;
    changes?.push({ x, y, z, state });
    if (diff.examples.changed.length < exampleLimit) {
      diff.examples.changed.push({ position: { x, y, z }, before: block.state, after: state });
    }
  }
  return diff;
}

export function previewMaterialReplacement(context: ScopedEditContext, request: unknown): MaterialReplacementDiff {
  return scan(context, request);
}

/** Recompute with the live window context inside the caller's explicit apply path. */
export function planMaterialReplacement(context: ScopedEditContext, request: unknown): MaterialReplacementPlan {
  const changes: SceneBlock[] = [];
  const diff = scan(context, request, changes);
  return { diff, changes };
}
