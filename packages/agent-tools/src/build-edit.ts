import { planGrowth } from "./planGrowth.ts";
import { axes, isWorkflowObject as isRecord } from "../../core/src/workflowGeometry.ts";
import { coordinateKey } from "../../core/src/sceneOverlay.ts";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { parseBlockState } from "../../mod-resources/src/blockstates.ts";
import { AIR, blockState, stateParts } from "@voxel-studio/schematic/nbt";
import { checkScope, checkWriteMask, contains, inEditMask, readEditBinding, readEditList, readEditRecord, readPosition,
  requireConstructionScene, type BlockRange, type EditBinding, type ScopedEditContext } from "./index.ts";

export const maxBuildEdits = 128;
export const maxStateLength = 512;
const maxExamples = 8;

interface BuildCell {
  position: Position;
  state: string | null;
}

export interface BuildEditRequest extends EditBinding {
  kind: "build";
  operationId: string;
  range: BlockRange;
  edits: BuildCell[];
}

interface BuildExample {
  position: Position;
  before: string | null;
  after: string | null;
  beforeTruncated?: boolean;
}

export interface BuildEditDiff {
  kind: "build";
  operationId: string;
  range: BlockRange;
  changed: number;
  placed: number;
  replaced: number;
  erased: number;
  unchanged: number;
  examples: BuildExample[];
}

export class BuildEditError extends Error {
  readonly code: "position_outside_project" | "position_outside_selection" | "block_entity_protected";

  constructor(code: BuildEditError["code"], message: string) {
    super(message);
    this.code = code;
    this.name = "BuildEditError";
  }
}

function readState(value: unknown): string | null {
  if (value === null || value === AIR) return null;
  if (typeof value !== "string" || value.length > maxStateLength || !value.split("[", 1)[0].includes(":")) {
    throw new TypeError(`Use a namespaced block state of at most ${maxStateLength} characters, or null to erase.`);
  }
  const { name, properties } = stateParts(value);
  if (name === AIR) throw new TypeError("Air does not support state properties.");
  return blockState(name, properties);
}

export function recordBuildChange(diff: BuildEditDiff, position: Position, before: string | null, after: string | null, placed: boolean) {
  diff.changed++;
  if (after === null) diff.erased++;
  else if (placed) diff.placed++;
  else diff.replaced++;
  if (diff.examples.length >= maxExamples) return;
  diff.examples.push(before !== null && before.length > maxStateLength
    ? { position, before: before.slice(0, maxStateLength - 1) + "…", after, beforeTruncated: true }
    : { position, before, after });
}

export function buildProjectBounds({ width, height, length }: { width: number; height: number; length: number }): BlockRange {
  return { min: { x: 0, y: 0, z: 0 }, max: { x: width - 1, y: height - 1, z: length - 1 } };
}

function readEdits(value: unknown) {
  const entries = readEditList(value, maxBuildEdits, `Provide between 1 and ${maxBuildEdits} explicit edits.`);
  const positions = new Set<string>();
  const edits: BuildCell[] = entries.map((item, index) => {
    if (!isRecord(item) || Object.keys(item).length !== 2 || !Object.hasOwn(item, "position") || !Object.hasOwn(item, "state")) {
      throw new TypeError(`Edit ${index + 1} requires a position and a state.`);
    }
    const position = readPosition(item.position, `edits[${index}].position`);
    const key = coordinateKey(position);
    if (positions.has(key)) throw new TypeError(`Position (${key}) appears more than once.`);
    positions.add(key);
    return { position, state: readState(item.state) };
  });
  edits.sort(({ position: a }, { position: b }) => a.x - b.x || a.y - b.y || a.z - b.z);
  return edits;
}

function editRange(edits: BuildCell[]): BlockRange {
  const min = { ...edits[0].position };
  const max = { ...min };
  for (const { position } of edits) {
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], position[axis]);
      max[axis] = Math.max(max[axis], position[axis]);
    }
  }
  return { min, max };
}

export function parseBuildEditRequest(value: unknown): BuildEditRequest {
  const request = readEditRecord(value, "Expected a construction request object.");
  const binding = readEditBinding(request);
  const edits = readEdits(request.edits);
  return { kind: "build", ...binding, range: editRange(edits), edits };
}

function matchesState(old: SceneBlock | undefined, state: string | null) {
  if (!old) return state === null;
  if (old.state === state) return true;
  if (state === null) return false;
  const parsed = parseBlockState(old.state);
  return parsed !== null && blockState(parsed.id, parsed.properties) === state;
}

export function buildGrowth({ projectBounds: { max }, expandable }: ScopedEditContext & { projectBounds: BlockRange }, changes: SceneBlock[]) {
  const result = planGrowth({ width: max.x + 1, height: max.y + 1, length: max.z + 1 }, expandable === true, changes);
  if (!result.ok) throw new BuildEditError("position_outside_project",
    `Position (${coordinateKey(result.at)}) is outside the project bounds. Expand the selection or resize the project first.`);
  return result.plan;
}

export function planBuildEdit(context: ScopedEditContext, value: unknown) {
  const request = parseBuildEditRequest(value);
  const { operationId, range, edits } = request;
  checkScope(context, request);
  requireConstructionScene(context);
  const diff: BuildEditDiff = { kind: "build", operationId, range, changed: 0, placed: 0, replaced: 0, erased: 0, unchanged: 0, examples: [] };
  const changes: SceneBlock[] = [];
  for (const { position, state } of edits) {
    const key = coordinateKey(position);
    if (!context.expandable && !contains(context.projectBounds, position)) {
      throw new BuildEditError("position_outside_project", `Position (${key}) is outside the project bounds.`);
    }
    if (!inEditMask(context.selectionMask, key)) {
      throw new BuildEditError("position_outside_selection", `Position (${key}) is outside the active selection mask.`);
    }
    checkWriteMask(context, position);
    const old = context.scene.blockAt(position);
    if (matchesState(old, state)) {
      diff.unchanged++;
      continue;
    }
    if (old?.entity !== undefined) {
      throw new BuildEditError("block_entity_protected", `Position (${key}) contains a block entity. Construction cannot erase or replace it.`);
    }
    recordBuildChange(diff, position, old?.state ?? null, state, !old);
    changes.push({ ...position, state: state ?? AIR });
  }
  return { changes, diff, growth: buildGrowth(context, changes) };
}
