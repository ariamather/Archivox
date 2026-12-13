import { axes, boxSpan, mapPosition } from "../../core/src/workflowGeometry.ts";
import { coordinateKey } from "../../core/src/sceneOverlay.ts";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { acceptsBlockProperty, ownValue, parseBlockState } from "../../mod-resources/src/blockstates.ts";
import type { BlockRotationCatalogEntry } from "../../mod-resources/src/state-rotation.ts";
import catalogData from "../../schematic/src/data/genmc-java.json" with { type: "json" };
import { AIR, blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import { BuildEditError, buildProjectBounds, maxStateLength, recordBuildChange, type BuildEditDiff } from "./build-edit.ts";
import { checkEditBinding, contains, containsCorners, editInteger, inEditMask, invertedCorners, readEditBinding, readEditList,
  readEditRecord, readEditText, readPosition, requireConstructionScene, type BlockRange, type EditBinding, type ScopedEditContext } from "./index.ts";

import { maxPlacedBlocks, maxPlotAxis, maxPlotCells } from "./build-limits.ts";

export const maxBuildOperations = 1_024;
export const maxVisitedBuildCells = 2_097_152;
export const maxBuildOperationTargets = maxVisitedBuildCells;
export const maxPlacedBuildBlocks = maxPlacedBlocks;

const catalog = catalogData as Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
const legacyNames = new Map([["chain", "iron_chain"], ["grass", "short_grass"], ["grass_path", "dirt_path"]]);
const airNames = new Set(["air", "cave_air", "void_air"]);

/** Registry entries supplied by the active resource catalog, keyed by full mod block ID. */
export type BuildBlockCatalog = Readonly<Record<string, BlockRotationCatalogEntry & {
  defaults?: Readonly<Record<string, string>>;
  nameEn?: string;
  nameZh?: string;
  tone?: string;
  topTone?: string;
  materialClass?: string;
  tags?: readonly string[];
  family?: string;
  form?: string;
}>>;

type Operation =
  | { type: "set"; from: Position; block: string }
  | { type: "fill" | "shell"; from: Position; to: Position; block: string }
  | { type: "replace"; from: Position; to: Position; block: string; match: string };

interface BuildOperationsArguments {
  expectedProjectId: string;
  expectedRevision: number;
  expectedContextRevision: number;
  label: string;
  operations: Operation[];
}

export interface BuildOperationsRequest extends EditBinding, BuildOperationsArguments {
  kind: "build-operations";
  operationId: string;
}

type OperationBinding = Pick<BuildOperationsRequest, "windowSessionId" | "operationId">;

function record(value: unknown, field: string): Record<string, unknown> {
  return readEditRecord(value, `Expected an object for ${field}.`);
}

function boundedText(value: unknown, field: string, maxLength: number): string {
  return readEditText(value, maxLength, `${field} must have 1–${maxLength} characters.`);
}

function shortVanillaName(name: string) {
  const short = name.slice("minecraft:".length);
  return legacyNames.get(short) ?? short;
}

function vanillaState(id: string, properties: Record<string, string>) {
  return airNames.has(id) ? AIR : blockState(`minecraft:${id}`, properties);
}

export function buildStateDomains(id: string, blockCatalog?: BuildBlockCatalog) {
  if (id.startsWith("minecraft:")) {
    const name = shortVanillaName(id);
    return ownValue(catalog, name);
  }
  return ownValue(blockCatalog, id)?.states;
}

function readState(input: unknown, field: string, blockCatalog?: BuildBlockCatalog): string {
  const value = boundedText(input, field, maxStateLength);
  const { name, properties } = stateParts(value);
  const vanilla = name.startsWith("minecraft:");
  const id = vanilla ? shortVanillaName(name) : name;
  const states = buildStateDomains(name, blockCatalog);
  if (!states) throw new TypeError(`Unknown Minecraft block ${value}. Search materials.search for a writable ID in the active catalog.`);
  for (const [key, setting] of Object.entries(properties)) {
    if (!acceptsBlockProperty(states, key, setting)) {
      throw new TypeError(`Invalid block state property ${key}=${setting} for ${id}.`);
    }
  }
  if (vanilla) return vanillaState(id, properties);
  return blockState(name, { ...ownValue(blockCatalog, name)?.defaults, ...properties });
}

export function normalizeBuildBlockState(input: unknown, blockCatalog?: BuildBlockCatalog): string {
  return readState(input, "block state", blockCatalog);
}

function readOperation(value: unknown, index: number, blockCatalog?: BuildBlockCatalog): Operation {
  const field = `operations[${index}]`;
  const input = record(value, field);
  const { type } = input;
  if (type !== "set" && type !== "fill" && type !== "shell" && type !== "replace") {
    throw new TypeError(`${field}.type must be set, fill, shell or replace.`);
  }
  const from = readPosition(input.from, `${field}.from`);
  if (Math.min(from.x, from.y, from.z) < 0) throw new RangeError(`${field}.from cannot be negative.`);
  const block = readState(input.block, `${field}.block`, blockCatalog);
  if (type === "set") return { type, from, block };

  const to = readPosition(input.to, `${field}.to`);
  if (invertedCorners(from, to)) throw new RangeError(`${field} corners must have from <= to on every axis.`);
  if (type === "replace") return { type, from, to, block, match: readState(input.match, `${field}.match`, blockCatalog) };
  return { type, from, to, block };
}

function operationEnd(operation: Operation): Position {
  return operation.type === "set" ? operation.from : operation.to;
}

function rangeVolume(range: BlockRange) {
  return axes.reduce((volume, axis) => volume * boxSpan(range, axis), 1);
}

function readArguments(input: Record<string, unknown>, blockCatalog?: BuildBlockCatalog): BuildOperationsArguments {
  const entries = readEditList(input.operations, maxBuildOperations, `Provide 1–${maxBuildOperations} operations.`);
  const operations = entries.map((operation, index) => readOperation(operation, index, blockCatalog));
  let visits = 0;
  for (const operation of operations) {
    visits += rangeVolume({ min: operation.from, max: operationEnd(operation) });
    if (visits > maxVisitedBuildCells) throw new RangeError(`Batch visits more than ${maxVisitedBuildCells} cells.`);
  }
  return {
    expectedProjectId: boundedText(input.expectedProjectId, "expectedProjectId", 80),
    expectedRevision: editInteger(input.expectedRevision, "Invalid expectedRevision.", 0),
    expectedContextRevision: editInteger(input.expectedContextRevision, "Invalid expectedContextRevision.", 0),
    label: boundedText(input.label, "label", 100),
    operations,
  };
}

export async function buildOperationsId(value: unknown, owner: string, blockCatalog?: BuildBlockCatalog): Promise<string> {
  const request = readArguments(record(value, "build operations request"), blockCatalog);
  const bytes = new TextEncoder().encode(JSON.stringify([owner, request]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  return `build-${hex}`;
}

export function parseBuildOperationsRequest(value: unknown, binding?: OperationBinding, blockCatalog?: BuildBlockCatalog): BuildOperationsRequest {
  const input = record(value, "build operations request");
  const request = readArguments(input, blockCatalog);
  const local = readEditBinding({
    windowSessionId: binding?.windowSessionId ?? input.windowSessionId,
    operationId: binding?.operationId ?? input.operationId,
    projectId: request.expectedProjectId,
    generation: request.expectedRevision,
    selectionRevision: request.expectedContextRevision,
  });
  return { kind: "build-operations", ...local, ...request };
}

export function comparableBuildState(block: SceneBlock | undefined, blockCatalog?: BuildBlockCatalog) {
  if (!block) return AIR;
  const parsed = parseBlockState(block.state);
  if (!parsed) return block.state;
  if (!parsed.id.startsWith("minecraft:")) {
    const entry = ownValue(blockCatalog, parsed.id);
    return entry ? blockState(parsed.id, { ...entry.defaults, ...parsed.properties }) : block.state;
  }
  return vanillaState(shortVanillaName(parsed.id), parsed.properties);
}

function cover(range: BlockRange, from: Position, to: Position) {
  for (const axis of axes) {
    range.min[axis] = Math.min(range.min[axis], from[axis]);
    range.max[axis] = Math.max(range.max[axis], to[axis]);
  }
}

/** Evaluates the batch in request order and returns a single edit without changing the scene. */
export function planBuildOperations(context: ScopedEditContext, value: unknown): { changes: SceneBlock[]; diff: BuildEditDiff } {
  const request = parseBuildOperationsRequest(value, undefined, context.blockCatalog);
  checkEditBinding(context, request);
  const selection = context.writeRange ?? context.selection;
  const mask = context.writeRange ? context.writeMask : context.selectionMask;
  requireConstructionScene(context);

  const plot = context.expandable ? buildProjectBounds({ width: maxPlotAxis, height: maxPlotAxis, length: maxPlotAxis }) : context.projectBounds;
  const extent = { ...context.projectBounds.max };
  const first = request.operations[0].from;
  const range = { min: { ...first }, max: { ...first } };
  const cells = new Map<string, { position: Position; before?: SceneBlock; initial: string; current: string }>();
  for (const operation of request.operations) {
    const { from, block } = operation;
    const to = operationEnd(operation);
    if (!containsCorners(plot, from, to)) {
      throw new BuildEditError("position_outside_project", "Construction corners must stay inside the local project bounds.");
    }
    cover(range, from, to);
    const interior = operation.type === "shell"
      ? { min: mapPosition(axis => from[axis] + 1), max: mapPosition(axis => to[axis] - 1) }
      : undefined;
    for (let y = from.y; y <= to.y; y++) {
      for (let z = from.z; z <= to.z; z++) {
        for (let x = from.x; x <= to.x; x++) {
          const position = { x, y, z };
          if (interior && contains(interior, position)) continue;
          const key = coordinateKey(position);
          const cell = cells.get(key);
          const before = cell ? cell.before : context.scene.blockAt(position);
          const current = cell?.current ?? comparableBuildState(before, context.blockCatalog);
          if (operation.type === "replace" && current !== operation.match) continue;
          if (selection && !contains(selection, position) || !inEditMask(mask, key)) {
            throw new BuildEditError("position_outside_selection", `Position (${key}) is outside the active write selection.`);
          }
          if (before?.entity !== undefined && (current !== block || block === AIR)) {
            throw new BuildEditError("block_entity_protected", `Position (${key}) contains a protected block entity.`);
          }
          if (cell) cell.current = block;
          else {
            if (cells.size === maxBuildOperationTargets) {
              throw new RangeError(`A local batch can target at most ${maxBuildOperationTargets} distinct cells.`);
            }
            cells.set(key, { position, before, initial: current, current: block });
          }
        }
      }
    }
  }

  const diff: BuildEditDiff = { kind: "build", operationId: request.operationId, range, changed: 0, placed: 0, replaced: 0, erased: 0, unchanged: 0, examples: [] };
  const changes: SceneBlock[] = [];
  for (const { position, before, initial, current } of cells.values()) {
    if (initial === current && (current !== AIR || !before)) {
      diff.unchanged++;
      continue;
    }
    recordBuildChange(diff, position, before?.state ?? null, current === AIR ? null : current, initial === AIR);
    changes.push({ ...position, state: current });
    if (context.expandable && current !== AIR) {
      extent.x = Math.max(extent.x, position.x);
      extent.y = Math.max(extent.y, position.y);
      extent.z = Math.max(extent.z, position.z);
    }
  }
  if ((context.scene.blockCount ?? context.scene.blocks().length) + diff.placed - diff.erased > maxPlacedBuildBlocks) {
    throw new RangeError("The build exceeds 10,000,000 placed blocks.");
  }
  if (context.expandable && rangeVolume({ min: plot.min, max: extent }) > maxPlotCells) {
    throw new RangeError(`The expanded plot would exceed ${maxPlotCells} cells.`);
  }
  return { changes, diff };
}
