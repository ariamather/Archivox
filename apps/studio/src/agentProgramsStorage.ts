import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { SceneOverlay, type SceneHistory, type PartChange, type SceneBlock, type ScenePart } from "../../../packages/core/src/index.ts";
import type { PortableRecipe } from "../../../packages/project-file/src/index.ts";
import { AIR } from "../../../packages/schematic/src/exchange-common.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { normalizeBuildBlockState } from "../../../packages/agent-tools/src/build-operations.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import type { StrictProgramSource } from "./standaloneProgram.ts";
import { workflowMaterials } from "@voxel/workflow-kernel/agentProgramsV2Model";
import type { BuildContext } from "./buildContext.ts";
import { buildAxes, buildPositionKey, containsBuildPosition } from "@voxel/workflow-kernel/buildInspection";
import { libraryStorage } from "./libraryStorage.ts";
import { readProjectProgramState, type PreparedAgentScene } from "./storage.ts";
import { programPreviewCapacity, type ProjectCapacity } from "./project/capacity.ts";
import type { ProjectHead } from "./projectPersistenceProtocol.ts";
import { confirmedProjectHistory, requireGeneration, type ProjectSceneBinding } from "./projectWriteSet.ts";
import { assertProgramWrite, includeProgramExtent, programLimits, programPartId, programSceneState, splitProgramPath, unionWireBox, validBuildPosition,
  type ProgramDelta, type ProgramRegion } from "@voxel/workflow-kernel/agentProgramsModel";

type ProgramRecipe = PortableRecipe["recipe"];

export interface ProgramSource {
  code: string;
  seed: number;
  label: string;
  delta: ProgramDelta;
  recipe?: Pick<Extract<ProgramRecipe, { source: "program" }>, "source" | "engine" | "options" | "catalogHash">;
  strict?: { source: StrictProgramSource; nodeId: string };
  sourceDigest?: string;
  onPrepared?: () => void;
}

export interface AgentProgramReceipt {
  projectId: string;
  revision: number;
  storageRevision: number;
  contextRevision: number;
  previewId: string;
  baseRevision: number;
  baseContextRevision: number;
  label: string;
  applied: boolean;
  previewOnly?: true;
  capacity?: ProjectCapacity;
  changes: { added: number; removed: number; replaced: number };
  writes: number;
  blockCount: number;
  size: { x: number; y: number; z: number };
  imported?: number;
  parts: ProgramRegion[];
  history: { cursor: number; length: number };
}

interface AppliedProgramRecord extends PortableRecipe {
  owner: string;
  receipt: Omit<AgentProgramReceipt, "parts">;
}

export type AgentProgramRecord = PortableRecipe | AppliedProgramRecord;

const sourceBudget = 8_000_000;
const recipeLimit = 1024;
function recordsByMarker(records: readonly AgentProgramRecord[]) {
  return new Map(records.map(record => [record.marker, record]));
}

function activeRecipe(history: SceneHistory, records: Map<string, AgentProgramRecord>, position = history.version) {
  if (!records.size) return null;
  for (let version = position; version > 0; version--) {
    const marker = history.entryMeta(version)?.marker;
    if (marker?.startsWith("program-")) return records.get(marker)?.recipe ?? null;
  }
  return null;
}

export async function readAgentRecipe(context: BuildContext & ProjectSceneBinding) {
  const head = requireGeneration(await libraryStorage().projectHead(context.projectId), context.revision);
  const records = await readProjectProgramState(head);
  const recipe = records.length ? activeRecipe(await confirmedProjectHistory(head, context.projectScene), recordsByMarker(records)) : null;
  return { projectId: context.projectId, revision: context.revision, recipe,
    note: recipe?.source === "program" ? "This scoped_v2 recipe records the source, options and catalog fingerprint used for construction. Regions are for inspection." :
      recipe?.source === "gmv1" ? "This record describes a GMV1 import." : "Unmarked recipes contain historical source text and regions." };
}

function combineRegions(previous: readonly ProgramRegion[], current: readonly ProgramRegion[]) {
  const regions = new Map(previous.map(part => [part.name, part]));
  for (const next of current) {
    const old = regions.get(next.name);
    if (!old) regions.set(next.name, next);
    else {
      const own = old.own && next.own ? unionWireBox(old.own, next.own) : old.own ?? next.own;
      regions.set(next.name, { name: next.name, bounds: unionWireBox(old.bounds, next.bounds), ...(own && { own }), writes: old.writes + next.writes });
    }
  }
  if (regions.size > programLimits.maxParts) throw new Error(`Use at most ${programLimits.maxParts} accumulated program parts.`);
  return [...regions.values()];
}

function prepareChanges(history: SceneHistory, context: BuildContext, delta: ProgramDelta, scoped: boolean) {
  const maxWrites = scoped ? programLimits.maxWrites : programLimits.maxUploadCells + programLimits.maxBlocks;
  if (!integerInRange(delta.writes, delta.changes.length, maxWrites) || delta.changes.length > programLimits.maxChanges) {
    throw new Error("Invalid construction change count.");
  }
  if (delta.parts.length > programLimits.maxParts) throw new Error("Too many named parts.");
  const knownPaths = new Set<string>();
  const extent = { x: context.size.width - 1, y: context.size.height - 1, z: context.size.length - 1 };
  if (delta.extent) {
    const { x, y, z } = delta.extent;
    if ([x, y, z].some(value => !integerInRange(value, 0, programLimits.maxPlotAxis - 1))) {
      throw new Error("Invalid program extent.");
    }
    if (!scoped) includeProgramExtent(extent, delta.extent);
  }
  for (const region of delta.parts) {
    const path = splitProgramPath(region.name).join("/");
    if (path !== region.name || knownPaths.has(path) || !integerInRange(region.writes, 1, delta.writes)) {
      throw new Error("Invalid named program region.");
    }
    knownPaths.add(path);
    for (const { from, to } of [region.bounds, ...(region.own ? [region.own] : [])]) {
      if (!validBuildPosition(from) || !validBuildPosition(to) || buildAxes.some(axis => from[axis] > to[axis]) ||
          !context.expandable && (!containsBuildPosition(context.projectBounds, from) || !containsBuildPosition(context.projectBounds, to))) {
        throw new Error("Invalid program region bounds.");
      }
      if (!scoped) includeProgramExtent(extent, to);
    }
  }

  const changes: SceneBlock[] = [];
  const materials = workflowMaterials(context.blockCatalog, undefined);
  const compare = scoped ? (block: SceneBlock | undefined) => materials.compare(block?.state) : programSceneState(context.blockCatalog);
  const touched = new Set<string>();
  const normalized = new Map<string, string>();
  const counts = { added: 0, removed: 0, replaced: 0 };
  for (const block of delta.changes) {
    const { x, y, z } = block;
    const key = buildPositionKey(block);
    if (touched.has(key)) throw new Error(`Duplicate candidate change at ${key}.`);
    touched.add(key);
    assertProgramWrite(context, block);
    let state = normalized.get(block.state);
    if (state === undefined) {
      state = scoped ? materials.normalize(block.state, false) : normalizeBuildBlockState(block.state, context.blockCatalog);
      normalized.set(block.state, state);
    }
    const old = history.blockAt(block);
    if (compare(old) === state && block.entity === undefined) continue;
    if (old?.entity !== undefined) throw new Error(`Position (${key}) contains a protected block entity.`);
    if (block.entity !== undefined && (!scoped || state === AIR)) throw new Error(`Unexpected candidate entity at (${key}).`);
    if (!scoped || state !== AIR) includeProgramExtent(extent, block);
    if (state === AIR) counts.removed++;
    else if (old) counts.replaced++;
    else counts.added++;
    changes.push({ x, y, z, state, ...(block.entity !== undefined && { entity: block.entity }) });
  }
  const blockCount = history.blockCount + counts.added - counts.removed;
  if (blockCount > programLimits.maxBlocks) throw new Error(`The local scene can contain up to ${programLimits.maxBlocks} blocks.`);
  const size = context.expandable ? { width: extent.x + 1, height: extent.y + 1, length: extent.z + 1 } : context.size;
  if (context.expandable && size.width * size.height * size.length > programLimits.maxPlotCells) {
    throw new RangeError(`The expanded plot would exceed ${programLimits.maxPlotCells} cells.`);
  }
  return { changes, counts, blockCount, size };
}

function affectedParts(history: SceneHistory, old: readonly ProgramRegion[], recipe: ProgramRecipe, delta: ProgramDelta) {
  const touched = new Set(delta.parts.map(region => region.name));
  const replacements = recipe.parts.filter(region => delta.cleared || touched.has(region.name)).map((region): ScenePart => {
    const id = programPartId(region.name);
    const current = history.partAt(id);
    return { id, name: current?.name ?? region.name.split("/").at(-1)!, min: region.bounds.from, max: region.bounds.to };
  });
  if (!delta.cleared) return replacements;
  const remaining = new Set(replacements.map(part => part.id));
  const removals: PartChange[] = old.map(region => programPartId(region.name)).filter(id => !remaining.has(id) && history.partAt(id))
    .map(id => ({ id, removed: true }));
  return [...replacements, ...removals];
}

function programStateAfter(history: SceneHistory, records: Map<string, AgentProgramRecord>, entry: AppliedProgramRecord) {
  const discarded = new Set<string>();
  for (let pos = history.version + 1; pos <= history.latestVersion; pos++) {
    const marker = history.entryMeta(pos)?.marker;
    if (marker) discarded.add(marker);
  }
  const next = [...records.values()].filter(record => !discarded.has(record.marker));
  next.push(entry);
  const sourceCharacters = next.reduce((length, { recipe }) => length + recipe.code.length + (recipe.source === "program" ?
    JSON.stringify({ source: recipe.source, engine: recipe.engine, options: recipe.options, catalogHash: recipe.catalogHash }).length : 0), 0);
  if (next.length > recipeLimit || sourceCharacters > sourceBudget) {
    throw new Error("This project's stored construction recipes exceed the local budget.");
  }
  return next;
}

export async function prepareProgramScene(head: ProjectHead, history: SceneHistory, context: BuildContext,
  previewId: string, owner: string, source: ProgramSource, overlayOnly = false) {
  const { code, seed, label, delta } = source;
  const records = recordsByMarker(await readProjectProgramState(head));
  const { size: previousSize, expandable } = head.summary;
  const bound = { ...context, size: previousSize, expandable, projectBounds: buildProjectBounds(previousSize) };
  const { changes, counts, blockCount, size } = prepareChanges(history, bound, delta, !!source.recipe || !!source.strict);
  const previous = activeRecipe(history, records)?.parts ?? [];
  const origin = source.recipe ?? (delta.cells !== undefined ? { source: "gmv1" as const } : {});
  const recipe: ProgramRecipe = { code, seed, parts: combineRegions(delta.cleared ? [] : previous, delta.parts), ...origin };
  const partChanges = affectedParts(history, previous, recipe, delta);
  const meta = { label, author: "agent" as const, time: Date.now() };
  const overlay = new SceneOverlay(history);
  const sizeChanged = size.width !== previousSize.width || size.height !== previousSize.height || size.length !== previousSize.length;
  const partsChanged = partChanges.some(part => !sameWorkflowValue(history.partAt(part.id), "removed" in part ? undefined : part));
  const patch = overlay.stageEdit({ blocks: changes, partChanges,
    meta: changes.length || partsChanged || sizeChanged ? { ...meta, marker: previewId } : meta });
  const info: AgentProgramReceipt = {
    projectId: head.id, previewId, label, baseRevision: head.generation, revision: head.generation,
    storageRevision: head.generation, applied: false, previewOnly: true, baseContextRevision: context.contextRevision,
    contextRevision: context.contextRevision, changes: counts, writes: delta.writes, blockCount,
    size: { x: size.width, y: size.height, z: size.length }, history: { cursor: history.version, length: history.latestVersion },
    parts: recipe.parts, ...(delta.cells !== undefined && { imported: delta.cells }),
  };
  const revision = head.generation + Number(!!patch);
  const { previewOnly, parts, ...saved } = info;
  const committed: AgentProgramReceipt = { ...saved, parts, revision, storageRevision: revision, applied: true,
    history: { cursor: overlay.version, length: overlay.latestVersion } };
  const programState = patch && !overlayOnly ? programStateAfter(history, records, { owner, marker: previewId, recipe, receipt: committed }) : undefined;
  info.capacity = programPreviewCapacity(head, history, patch, size, previewId, records, programState);
  const diff: PreparedAgentScene["diff"] = { kind: "build", operationId: previewId, range: buildProjectBounds(size),
    changed: changes.length, erased: counts.removed, placed: counts.added, replaced: counts.replaced,
    unchanged: delta.writes - changes.length, examples: [] };
  return { overlay, info, committed, prepared: { patch, size, diff, label, programState } satisfies PreparedAgentScene };
}
