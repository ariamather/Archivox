import type { PartBox } from "../../../packages/core/src/parts.ts";
import { maxPlacedBlocks } from "../../../packages/agent-tools/src/build-limits.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import type { InteriorLayoutSpec, MacroSpatialSpec, RolePaletteBinding, WorkflowBuildNode, WorkflowGuide, WorkflowRun, WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import type { WorkflowGraphAnalysis } from "../../../packages/core/src/workflowGraphAnalysis.ts";
import { workflowShellSource, workflowShellSourceFor } from "../../../packages/core/src/workflowGraph.ts";
import { workflowScopeMatchesShell } from "../../../packages/core/src/workflowScene.ts";
import { workflowRunScope } from "../../../packages/core/src/workflowScope.ts";
import { workflowArtifactWith, workflowHistoricalReviewPair } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { compiledRunGraph, workflowCandidateGate, workflowHasInput, workflowIsInterior, workflowRunConfig } from "./workflowRunGraph.ts";
import { requireStrictShell } from "./workflowReplicationRunPolicy.ts";
import { importedLayoutMarker, interiorShellRequired, type StoredWorkflowRun } from "./workflowRunState.ts";
import { assertGuideBox, type BuildContext } from "./buildContext.ts";
import { isOccupiedShellBlock, lockedShellBounds, workflowBuildScope, type WorkflowBuildShell, type WorkflowBuildBounds } from "./workflowBuildScope.ts";

export function newShellSource(run: WorkflowRun, scene: WorkflowSceneState) {
  const source = workflowShellSource(run.graph);
  if (source !== undefined) return shellSourceForProducer(run, scene, source);
}

function shellSourceForProducer(run: WorkflowRun, scene: WorkflowSceneState, producer: string) {
  const imported = workflowRunConfig(run, producer, "base")?.source === "imported_shell";
  return run.preset !== "replication" && !scene.shellLock && imported ? "imported_shell" : "shell_lock";
}

/** The persisted scene uses the existing interiorPlan representation. Its shell view is local to interior construction and review. */
export function interiorExecutionScene(run: WorkflowRun, scene: WorkflowSceneState) {
  if (run.shellSource !== "imported_shell" || !scene.interiorPlan || scene.shellLock) return scene;
  const { interiorPlan, ...base } = scene;
  return { ...base, interior: interiorPlan, importedShellMarker: interiorPlan.baseMarker };
}

export function interiorShellReview(run: WorkflowRun, node: WorkflowBuildNode, scene: WorkflowSceneState, analysis?: WorkflowGraphAnalysis) {
  if (workflowRunConfig(run, node, "build", analysis)?.phase !== "interior") return;
  const gate = workflowCandidateGate(run, node, analysis);
  if (!gate || workflowRunConfig(run, gate, "review", analysis)?.shellDiff !== "review") return;
  scene = interiorExecutionScene(run, scene);
  const source: WorkflowBuildShell["source"] = scene.shellLock ? "shell_lock" : "imported_shell";
  const marker = source === "shell_lock" ? scene.shellLock?.baseMarker : scene.importedShellMarker;
  if (marker && scene.interior?.baseMarker === marker) return { gate, baseline: { source, marker } };
}

function unusedGuideId(base: string, guides: WorkflowGuide[]) {
  const ids = new Set(guides.map(guide => guide.guideId));
  let id = base;
  for (let n = 2; ids.has(id); n++) id = base + "-" + n;
  return id;
}

/** An imported building needs a spatial envelope for room validation, without claiming ownership of its voxels. */
export function importedPlanningScene(history: WorkflowShellGeometry & Pick<SceneHistory, "workflowState">, run: WorkflowRun): WorkflowSceneState {
  const scene = history.workflowState();
  return run.shellSource === "imported_shell" ? importedEnvelope(scene, history) : scene;
}

export type WorkflowShellGeometry = Pick<SceneHistory, "blockCount" | "forEachBlock"> & { readonly blockRevision?: number };
const boundsCache = new WeakMap<WorkflowShellGeometry, { revision?: number; bounds?: PartBox }>();

/** SceneHistory exposes a voxel revision. A render query handle belongs to one immutable revision. */
export function importedShellBounds(source: WorkflowShellGeometry): PartBox | undefined {
  if (!source.blockCount || source.blockCount > maxPlacedBlocks) return;
  const cached = boundsCache.get(source);
  if (cached && cached.revision === source.blockRevision) return cached.bounds;
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity };
  source.forEachBlock(block => {
    if (!isOccupiedShellBlock(block)) return;
    for (const axis of ["x", "y", "z"] as const) {
      min[axis] = Math.min(min[axis], block[axis]);
      max[axis] = Math.max(max[axis], block[axis]);
    }
  });
  const bounds = Number.isFinite(min.x) ? { min, max } : undefined;
  boundsCache.set(source, { revision: source.blockRevision, bounds });
  return bounds;
}

type ShellBinding = { marker?: string | null; generation?: number };

function verifyLockGeometry(scene: WorkflowSceneState) {
  const { shellLock, macro } = scene;
  const guides = new Set(macro?.guides.map(guide => guide.guideId));
  const parts = new Set(scene.ownership.filter(part => guides.has(part.guideId)).map(part => part.partId));
  if (!shellLock?.partIds.every(id => parts.has(id)) || !lockedShellBounds(scene)) throw interiorShellRequired();
  return shellLock.baseMarker;
}

function reviewShell(run: WorkflowRun, producer: string, scene: WorkflowSceneState, marker?: string): WorkflowBuildShell {
  const pair = workflowHistoricalReviewPair(run, producer);
  if (!pair?.report || !workflowHasInput(run, pair.candidate.nodeId) ||
      pair.report.candidateId !== pair.candidate.candidateId || workflowRunConfig(run, producer, "review")?.lock !== "shell") {
    throw interiorShellRequired();
  }
  const current = verifyLockGeometry(scene);
  const locked = new Set(scene.shellLock!.partIds);
  const affected = new Set(pair.candidate.affectedPartIds);
  if (!scene.ownership.some(part => part.historyMarker === current && locked.has(part.partId) && affected.has(part.partId)) ||
      marker !== undefined && marker !== current) throw interiorShellRequired();
  return { source: "shell_lock", marker: current };
}

/** Resolve the graph producer against the live scene. The service supplies the captured marker for settled attempts. */
export async function verifyWorkflowBuildShell(run: WorkflowRun, node: string, scene: WorkflowSceneState,
  geometry: WorkflowShellGeometry, { marker, generation }: ShellBinding = {}): Promise<WorkflowBuildShell | undefined> {
  const producer = workflowShellSourceFor(run.graph, node);
  if (!producer) return; // Macro-basis layout can run before the shell exists.
  if (marker === null || !workflowHasInput(run, producer)) throw interiorShellRequired();
  if (workflowRunConfig(run, producer, "review")) return reviewShell(run, producer, scene, marker);
  const artifact = workflowArtifactWith(run, producer, "base");
  if (!artifact || artifact.base.projectId !== run.projectId || !artifact.base.blockCount ||
      (generation !== undefined && artifact.base.baseGeneration > generation)) throw interiorShellRequired();
  if (scene.shellLock) {
    if (run.shellSource === "imported_shell") throw interiorShellRequired();
    const current = verifyLockGeometry(scene);
    if (marker !== undefined && marker !== current) throw interiorShellRequired();
    return { source: "shell_lock", marker: current };
  }
  const bounds = importedShellBounds(geometry);
  const expected = await importedLayoutMarker(run, node);
  if (!bounds || !expected || marker !== undefined && marker !== expected) throw interiorShellRequired();
  return { source: "imported_shell", marker: expected, bounds };
}

export async function workflowBuildScopeAt(run: WorkflowRun, node: WorkflowBuildNode, scene: WorkflowSceneState,
  context: WorkflowBuildBounds & Pick<BuildContext, "revision" | "projectId" | "writeMask">,
  geometry: WorkflowShellGeometry, marker?: string | null) {
  if (context.projectId !== run.projectId) throw new Error("Construction scope belongs to another project.");
  const shell = await verifyWorkflowBuildShell(run, node, scene, geometry, { marker, generation: context.revision });
  const scope = workflowBuildScope(run, node, scene, context, shell, compiledRunGraph(run).inputs[node] ?? {});
  verifyGeneratedGuideScope(scope, context);
  if (run.preset === "replication" && workflowIsInterior(run, node)) {
    if (!workflowScopeMatchesShell(scope.scene, workflowRunScope(run))) throw interiorShellRequired();
  }
  return { ...scope, shell };
}

function verifyGeneratedGuideScope(scope: ReturnType<typeof workflowBuildScope>,
  context: Parameters<typeof workflowBuildScopeAt>[3]) {
  if (scope.plot || !context.writeMask) return;
  const bounds = { projectBounds: context.projectBounds, writeRange: context.writeRange ?? null, writeMask: context.writeMask };
  for (const guide of scope.generatedGuides ?? []) for (const box of guide.boxes) assertGuideBox(bounds, box);
}

export function assertWorkflowBuildShellReceipt(row: StoredWorkflowRun, shell: WorkflowBuildShell | undefined) {
  if (row.run.preset === "replication" && shell) requireStrictShell(row, shell.marker);
}

export function importedEnvelope(scene: WorkflowSceneState, source: WorkflowShellGeometry): WorkflowSceneState {
  const bounds = importedShellBounds(source);
  if (!bounds || scene.shellLock) throw new Error("室内改造需要非空的导入建筑或已批准的外壳。");
  if (scene.macro?.guides.some(g => (g.kind === "mass" || g.kind === "shell") && g.boxes.length)) return scene;
  const guideId = unusedGuideId("imported-shell", scene.guides);
  const envelope: WorkflowGuide = { guideId, name: "导入建筑", kind: "mass", boxes: [structuredClone(bounds)] };
  const prior = scene.macro ?? { front: "+z", storeys: [], guides: [] };
  const macro: MacroSpatialSpec = { ...prior, guides: [...prior.guides, envelope] };
  return { ...scene, macro, guides: [...scene.guides, envelope] };
}

export function importedInterior(scene: WorkflowSceneState, baseMarker: string): InteriorLayoutSpec {
  const masses = scene.macro!.guides.filter(guide => guide.kind === "mass");
  const boxes = (masses.length ? masses : scene.macro!.guides.filter(guide => guide.kind === "shell")).flatMap(guide => guide.boxes);
  const box = boxes.reduce((front, box) => box.max.z > front.max.z ? box : front);
  const entry = { x: Math.floor((box.min.x + box.max.x) / 2), y: Math.min(box.min.y + 1, box.max.y), z: box.max.z };
  const guideId = unusedGuideId("imported-room", scene.macro!.guides);
  return { baseMarker, guides: [{ guideId, kind: "room", name: "室内", boxes: [box] }], entry,
    portals: [{ portalId: "entrance", from: guideId, to: "outside", position: entry, facing: "+z" }],
    clearances: [], mechanicalAxes: [], permits: [] };
}

/** A minimal furnishing recipe for the editable room starter in an imported shell. */
export function importedInteriorJobs(interior: InteriorLayoutSpec, palette: RolePaletteBinding) {
  const material = palette.roles.find(role => role.roleId === "@furniture" && role.writable) ?? palette.roles.find(role => role.writable);
  if (!material) return [];
  const rooms = interior.guides.filter(guide => guide.kind === "room");
  return rooms.map(({ guideId, boxes: [{ min, max }] }) => ({
    partId: guideId, guideId, roles: new Set([material.roleId]), cells: [{ position: {
      x: Math.min(min.x + 1, max.x), y: Math.min(min.y + 1, max.y), z: Math.min(min.z + 1, max.z),
    }, state: material.state }],
  }));
}
