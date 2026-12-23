import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { SceneOverlay, type SceneHistory, type PartChange, type SceneBlock, type ScenePart } from "../../../packages/core/src/index.ts";
import type { PortableRecipe } from "../../../packages/project-file/src/index.ts";
import { readV6ProjectAssets } from "../../../packages/project-file/src/v6ProjectAssets.ts";
import type { V6ProjectManifest } from "../../../packages/project-file/src/v6Manifest.ts";
import { AIR } from "../../../packages/schematic/src/exchange-common.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import { normalizeBuildBlockState } from "../../../packages/agent-tools/src/build-operations.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { freezeHistoryValue } from "../../../packages/core/src/historySteps.ts";
import type { StrictProgramSource } from "./standaloneProgram.ts";
import { workflowMaterials } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { withBuildContext, type BuildContext } from "./buildContext.ts";
import { buildAxes, buildPositionKey } from "@voxel/workflow-kernel/buildInspection";
import { readProjectAssetProgramState, stageProjectProgramState, readPinnedAttachments } from "./projectStore/assets.ts";
import type { PreparedAgentScene } from "./projectStore/agentWrites.ts";
import type { ProjectLiveReader } from "./projectStore/session.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import { getProjectStorageOperations } from "./projectStore/binding.ts";
import { projectSceneCapacity, type ProjectCapacity } from "./project/capacity.ts";
import { isProjectProgramMarker, type Commit, type ProjectHead } from "./projectStore/records.ts";
import { planProjectGrowth } from "./projectGrowth.ts";
import type { Size } from "./scene.ts";
import { matchesSavedHead, requireGeneration } from "./projectWriteSet.ts";
import { assertProgramWrite, programLimits, programPartId, programSceneState, programWriteLimit, splitProgramPath, unionWireBox, validBuildPosition,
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
const pendingPrograms = new WeakMap<PreparedAgentScene, Readonly<{ head: ProjectHead; size: Size; entry: AppliedProgramRecord }>>();
function recordsByMarker(records: readonly AgentProgramRecord[]) {
  return new Map(records.map(record => [record.marker, record]));
}

export async function readAgentRecipe(context: BuildContext, head: ProjectHead, scope: ProjectLiveScope) {
  const ops = await getProjectStorageOperations();
  const saved = requireGeneration(await ops.readHead(context.projectId, scope) ?? undefined, context.revision);
  if (!matchesSavedHead(saved, head)) throw new Error("The saved program scene changed.");
  const reader = await ops.openReader(head, scope);
  let recipe;
  try {
    recipe = (await reader.readCurrentRecipe(head.cursor, scope.signal))?.recipe ?? null;
    checkProjectLiveScope(scope);
  } finally { await reader.release(); }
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

function validateRegions(delta: ProgramDelta, size: Size) {
  if (delta.parts.length > programLimits.maxParts) throw new Error("Too many named parts.");
  const knownPaths = new Set<string>();
  const { max } = buildProjectBounds(size);
  for (const region of delta.parts) {
    const path = splitProgramPath(region.name).join("/");
    if (path !== region.name || knownPaths.has(path) || !integerInRange(region.writes, 1, delta.writes)) {
      throw new Error("Invalid named program region.");
    }
    knownPaths.add(path);
    for (const { from, to } of [region.bounds, ...(region.own ? [region.own] : [])]) {
      if (!validBuildPosition(from, max) || !validBuildPosition(to, max) || buildAxes.some(axis => from[axis] > to[axis])) {
        throw new Error("Invalid program region bounds.");
      }
    }
  }
}

function prepareChanges(history: SceneHistory, context: BuildContext, delta: ProgramDelta, scoped: boolean) {
  const maxWrites = scoped ? programLimits.maxWrites : programLimits.maxUploadCells + programLimits.maxBlocks;
  if (!integerInRange(delta.writes, delta.changes.length, maxWrites) || delta.changes.length > programLimits.maxChanges) {
    throw new Error("Invalid construction change count.");
  }

  const limit = programWriteLimit(context);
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
    assertProgramWrite(context, block, limit);
    let state = normalized.get(block.state);
    if (state === undefined) {
      state = scoped ? materials.normalize(block.state, false) : normalizeBuildBlockState(block.state, context.blockCatalog);
      normalized.set(block.state, state);
    }
    const old = history.blockAt(block);
    if (compare(old) === state && block.entity === undefined) continue;
    if (old?.entity !== undefined) throw new Error(`Position (${key}) contains a protected block entity.`);
    if (block.entity !== undefined && (!scoped || state === AIR)) throw new Error(`Unexpected candidate entity at (${key}).`);
    if (state === AIR) counts.removed++;
    else if (old) counts.replaced++;
    else counts.added++;
    changes.push({ x, y, z, state, ...(block.entity !== undefined && { entity: block.entity }) });
  }
  const blockCount = history.blockCount + counts.added - counts.removed;
  if (blockCount > programLimits.maxBlocks) throw new Error(`The local scene can contain up to ${programLimits.maxBlocks} blocks.`);
  return { changes, counts, blockCount };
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

async function programStateAfter(reader: ProjectLiveReader, records: Map<string, AgentProgramRecord>, entry: AppliedProgramRecord,
  signal: AbortSignal) {
  const { head } = reader;
  const next: AgentProgramRecord[] = [];
  const retained = new Set([entry.marker]);
  const unresolved = new Set<string>();
  for (const record of records.values()) {
    const marker = record.marker;
    const position = isProjectProgramMarker(marker) ? await reader.lookupRetainedMarker(marker, head.latestVersion, signal) : null;
    if (position !== null && position > head.cursor) continue;
    next.push(record);
    if (position !== null) retained.add(marker);
    else if (isProjectProgramMarker(marker)) unresolved.add(marker);
  }
  if (unresolved.size) await retainBaseRecipes(reader, unresolved, retained, signal);
  next.push(entry);
  const sourceCharacters = next.reduce((length, { recipe }) => length + recipe.code.length + (recipe.source === "program" ?
    JSON.stringify({ source: recipe.source, engine: recipe.engine, options: recipe.options, catalogHash: recipe.catalogHash }).length : 0), 0);
  if (next.length > recipeLimit || sourceCharacters > sourceBudget) {
    throw new Error("This project's stored construction recipes exceed the local budget.");
  }
  return { next, retained };
}

async function retainBaseRecipes(reader: ProjectLiveReader, unresolved: ReadonlySet<string>, retained: Set<string>, signal: AbortSignal) {
  const { head } = reader;
  const recipes = (await readPinnedAttachments(reader, signal))?.descriptor.roles.recipes;
  if (!recipes) return;
  const manifest = { mode: "current", size: head.summary.size, recipes } as V6ProjectManifest;
  const candidates: { marker: string; recipe: import("./projectStore/records.ts").ProjectRecordRef<10> }[] = [];
  const assets = await readV6ProjectAssets(manifest, ref => reader.readRecord(ref, signal), {
    signal, visitRecipeItem({ marker, recipe }) {
      if (unresolved.has(marker)) candidates.push({ marker, recipe });
    },
  });
  for await (const _ of assets.recipes ?? []) signal.throwIfAborted();
  for (const { marker, recipe } of candidates) {
    if (await reader.lookupBaseRecipe({ baseId: head.baseId, base: head.refs.base, baseMetadata: head.refs.baseMetadata,
      marker, recipe }, signal)) retained.add(marker);
  }
}

/** Bind the attachment producer to the selected predecessor before a native preview or held commit. */
export async function prepareAgentProgramAttachments(prepared: PreparedAgentScene, scope: ProjectLiveScope): Promise<PreparedAgentScene> {
  const pending = pendingPrograms.get(prepared);
  if (!pending) return prepared;
  const { head, size, entry } = pending;
  const { signal } = scope;
  const reader = await (await getProjectStorageOperations()).openReader(head, scope);
  try {
    const records = recordsByMarker(await readProjectAssetProgramState(reader, signal));
    const state = await programStateAfter(reader, records, entry, signal);
    const programState = freezeHistoryValue(structuredClone(state.next));
    checkProjectLiveScope(scope);
    return Object.freeze({ ...prepared, programState, stageAttachments(session, signal) {
      if (!matchesSavedHead(session.head, head)) throw new Error("The pinned program predecessor changed.");
      return stageProjectProgramState(session, programState, { signal,
        context: { mode: "full", size, sourceFormat: head.summary.sourceFormat }, hasRecipeMarker: marker => state.retained.has(marker) });
    } } satisfies PreparedAgentScene);
  } finally { await reader.release(); }
}

export async function prepareProgramScene(head: ProjectHead, history: SceneHistory, context: BuildContext,
  previewId: string, owner: string, source: ProgramSource, scope: ProjectLiveScope, overlayOnly = false, expectedWorkflow?: Commit["guard"]) {
  const reader = await (await getProjectStorageOperations()).openReader(head, scope);
  try {
    return await planProgramScene(reader, history, context, previewId, owner, source, scope, overlayOnly, expectedWorkflow);
  } finally { await reader.release(); }
}

async function planProgramScene(reader: ProjectLiveReader, history: SceneHistory, context: BuildContext,
  previewId: string, owner: string, source: ProgramSource, scope: ProjectLiveScope, overlayOnly: boolean, expectedWorkflow?: Commit["guard"]) {
  const { head } = reader, { signal } = scope;
  const { code, seed, label, delta } = source;
  const { size: previousSize, expandable } = head.summary;
  const bound = withBuildContext(context, { size: previousSize, expandable, projectBounds: buildProjectBounds(previousSize) });
  const { changes, counts, blockCount } = prepareChanges(history, bound, delta, !!source.recipe || !!source.strict);
  const growth = planProjectGrowth({ summary: head.summary, scene: history.workflowState(),
    activeRun: expectedWorkflow != null, scope: bound, netWrites: changes });
  if (!growth.ok) throw new RangeError("The construction changes no longer fit the project's build bounds.");
  const { size, axes } = growth.plan;
  validateRegions(delta, size);
  const previous = (await reader.readCurrentRecipe(head.cursor, signal))?.recipe.parts ?? [];
  const origin = source.recipe ?? (delta.cells !== undefined ? { source: "gmv1" as const } : {});
  const recipe: ProgramRecipe = { code, seed, parts: combineRegions(delta.cleared ? [] : previous, delta.parts), ...origin };
  const partChanges = affectedParts(history, previous, recipe, delta);
  const meta = { label, author: "agent" as const, time: Date.now() };
  const overlay = new SceneOverlay(history);
  const partsChanged = partChanges.some(part => !sameWorkflowValue(history.partAt(part.id), "removed" in part ? undefined : part));
  const patch = overlay.stageEdit({ blocks: changes, partChanges,
    meta: changes.length || partsChanged || axes.length ? { ...meta, marker: previewId } : meta });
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
  info.capacity = projectSceneCapacity(history, patch, { size, overlay }).report;
  const diff: PreparedAgentScene["diff"] = { kind: "build", operationId: previewId, range: buildProjectBounds(size),
    changed: changes.length, erased: counts.removed, placed: counts.added, replaced: counts.replaced,
    unchanged: delta.writes - changes.length, examples: [] };
  checkProjectLiveScope(scope);
  const prepared = Object.freeze({ patch, overlay, size, diff, label, expectedWorkflow }) satisfies PreparedAgentScene;
  if (patch && !overlayOnly) pendingPrograms.set(prepared, freezeHistoryValue({ head, size,
    entry: structuredClone({ owner, marker: previewId, recipe, receipt: committed }) }));
  return { overlay, info, committed, prepared };
}
