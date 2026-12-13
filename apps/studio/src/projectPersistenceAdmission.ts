import { addRecipeBudget, inheritOpenRecipes, openedRecipes, recipeProjection, rememberOpenRecipes } from "./project/recipeCapacity.ts";
export { admitSceneSave } from "./projectSaveAdmission.ts";
import { SceneOverlay, type SceneHistory, type ScenePatch, type SceneHistorySnapshot } from "../../../packages/core/src/index.ts";
import { sceneHistoryAccess, exportEdit } from "../../../packages/core/src/sceneOverlay.ts";
import { readInspection } from "../../../packages/project-file/src/inspection.ts";
import { measureProjectedManifest, type PortableProject, type PortableRecipe } from "../../../packages/project-file/src/index.ts";
import type { ProjectCommit, ProjectHead } from "./projectPersistenceProtocol.ts";
import { previewMeasurement, sceneProjection, projectCapacity, measureProjectedPortability, evaluatePortabilityAdmission, verifyProjectedPortability,
  type Verification, type PayloadBudget, type PortabilityAdmission, type ProjectionIdentity } from "./project/capacity.ts";
import { preflightProject } from "./projectFiles.ts";
import { stageProjectPatch } from "./projectWriteSet.ts";
import { projectedPortableBundle, readProjectProgramState, type PreparedAgentScene, type ProjectRecord, type ProjectSave, type Asset } from "./storage.ts";
import { sameProjectScene } from "./projectWriteSet.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { portableProgramState } from "./agentProgramsModel.ts";
import type { PortableAsset } from "../../../packages/project-file/src/index.ts";
import type { ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";

type Mode = "full" | "current";
type Metadata = Pick<PortableProject, "title" | "size" | "inspection" | "sourceFormat" | "workflowMode"> & { programState?: readonly PortableRecipe[] };
export type ProjectAdmissionOptions = Partial<Omit<Metadata, "inspection">> & {
  inspection?: PortableProject["inspection"] | null;
  overlay?: SceneOverlay;
  generation?: number;
  previousPatch?: ScenePatch;
  previousOverlay?: SceneOverlay;
  previousTitle?: string;
  previousInspection?: PortableProject["inspection"];
};

export class PortabilityAdmissionError extends Error {
  constructor(readonly admission: PortabilityAdmission) {
    super(admission.reason);
    this.name = "PortabilityAdmissionError";
  }
}

function requirePortable(admission: PortabilityAdmission) {
  if (admission.decision === "allow" || admission.decision === "allow_recovery") return admission;
  throw new PortabilityAdmissionError(admission);
}

// Only measurements of validated immutable attachment entries can cross a scene change.
const measured = new WeakMap<ProjectHead, Map<string, number>>();
const workflowSizes = new WeakMap<ProjectHead, Partial<Record<Mode, number>>>();

function preservesWorkflow(head: ProjectHead, patch: ScenePatch | undefined, size: PortableProject["size"]) {
  if (!sameWorkflowValue(size, head.summary.size)) return false;
  return !patch || (patch.from.revision === head.revision && patch.kind === "append" && !patch.edit.workflow &&
    patch.from.cursor === patch.from.latestVersion);
}

type Entry = keyof ProjectionIdentity["entries"];
const attachments = (head: ProjectHead, sourceFormat = head.summary.sourceFormat) => ({
  "assets.json": head.assetsId, "references.json": head.referenceAssetsId, "inspection.json": head.inspectionId,
  [`source.${sourceFormat ?? "schem"}`]: head.sourceId,
});
function inspectionBytes(value: NonNullable<PortableProject["inspection"]>) {
  // The v5 normalizer bounds the number of nested cameras, points and tour stops.
  return previewMeasurement(() => new TextEncoder().encode(JSON.stringify(readInspection(value))).byteLength);
}

export function rememberOpenPayloadSizes(head: ProjectHead, project: Pick<ProjectRecord, "source" | "inspection" | "programState">) {
  rememberOpenRecipes(head, project.programState);
  const sizes = new Map<string, number>();
  if (project.source && head.sourceId) sizes.set(head.sourceId, project.source.byteLength);
  const bytes = project.inspection && inspectionBytes(project.inspection);
  if (head.inspectionId && bytes !== undefined) sizes.set(head.inspectionId, bytes);
  measured.set(head, sizes);
}

function manifestProjection(summary: ProjectHead["summary"] | Omit<ProjectRecord, "snapshot">, options: ProjectAdmissionOptions) {
  return { title: options.title ?? summary.title, size: options.size ?? summary.size,
    sourceFormat: options.sourceFormat ?? summary.sourceFormat, workflowMode: options.workflowMode ?? summary.workflowMode };
}

function budget(head: ProjectHead, options: ProjectAdmissionOptions, mode: Mode, workflow: number, cache: Map<string, number>, workflowBytes?: number) {
  const generation = options.generation ?? head.generation;
  const manifest = { ...manifestProjection(head.summary, options), sourceProjectId: head.id, sourceRevision: generation };
  const identity: ProjectionIdentity = { head: JSON.stringify([head.id, head.generation, head.baseId, head.latestEditId, head.headEditId]),
    history: crypto.randomUUID(), entries: { "manifest.json": JSON.stringify(manifest), "assets.json": "[]" } };
  const entryBytes: PayloadBudget["entryBytes"] = { "manifest.json": previewMeasurement(() => measureProjectedManifest(manifest, !!head.sourceId)), "assets.json": 2 };
  for (const [name, id] of Object.entries(attachments(head, manifest.sourceFormat))) {
    if (!id) continue;
    identity.entries[name as Entry] = id;
    entryBytes[name as Entry] = cache.get(id);
  }
  if (options.inspection !== undefined) {
    delete identity.entries["inspection.json"];
    if (options.inspection) {
      identity.entries["inspection.json"] = identity.history;
      entryBytes["inspection.json"] = inspectionBytes(options.inspection);
    }
  }
  if (workflow) {
    identity.entries["workflow.json"] = mode + identity.history;
    entryBytes["workflow.json"] = workflowBytes;
  }
  return { identity, entryBytes };
}

function projectRecipeEntries(head: ProjectHead, options: ProjectAdmissionOptions, mode: Mode, payload: PayloadBudget,
  selection?: ReturnType<typeof recipeProjection>) {
  if (selection) addRecipeBudget(payload, selection.sizes[mode], mode + selection.identity);
  else if (head.programStateId || options.programState?.length) payload.identity.entries["recipes.json"] = payload.identity.history;
}

function measuredScene(head: ProjectHead, history: SceneHistory, patch: ScenePatch | undefined, options: ProjectAdmissionOptions) {
  const recipes = options.programState ? undefined : openedRecipes(head);
  const scene = sceneProjection(history, patch, { size: options.size ?? head.summary.size, overlay: options.overlay, recipes: recipes?.saved });
  return { ...scene, selection: recipes && recipeProjection(head, history, recipes, scene) };
}

function projection(head: ProjectHead, history: SceneHistory, patch: ScenePatch | undefined, options: ProjectAdmissionOptions) {
  const cache = measured.get(head) ?? new Map<string, number>();
  measured.set(head, cache);
  const { input, workflowBytes, selection } = measuredScene(head, history, patch, options);
  const sharedWorkflow = preservesWorkflow(head, patch, input.size);
  const sizes = workflowSizes.get(head) ?? {};
  workflowSizes.set(head, sizes);
  for (const mode of ["full", "current"] as const) {
    const payload = budget(head, options, mode, workflowBytes[mode], cache, sharedWorkflow ? sizes[mode] : undefined);
    input[mode].payload = payload;
    projectRecipeEntries(head, options, mode, payload, selection);
  }
  return { input, report: projectCapacity(input), cache, immutable: attachments(head, options.sourceFormat), workflow: sharedWorkflow ? sizes : undefined };
}

// Full and flattened v5 archives can select different recipe and workflow entries.
function exactIdentity(project: PortableProject, mode: Mode, identity: ProjectionIdentity): ProjectionIdentity {
  const { snapshot, recipes } = project;
  const entries = { ...identity.entries };
  delete entries["recipes.json"];
  delete entries["workflow.json"];
  const beforeCursor = (entry: { at: number }) => entry.at < snapshot.cursor;
  const marker = snapshot.entryMeta?.filter(beforeCursor).map(({ meta }) => meta.marker).filter(m => m?.startsWith("program-")).at(-1);
  if (mode === "full" ? recipes?.length : recipes?.some(r => r.marker === marker)) entries["recipes.json"] = identity.history;
  if (snapshot.baseWorkflow || (mode === "full" ? snapshot.workflowEdits?.length : snapshot.workflowEdits?.some(beforeCursor))) {
    entries["workflow.json"] = identity.history;
  }
  return { ...identity, entries };
}

function applyVerification(projected: ReturnType<typeof projection>, mode: Mode, identity: ProjectionIdentity, verification: Verification) {
  const usage = projected.input[mode];
  const payload = usage.payload!;
  payload.identity = identity;
  Object.assign(payload, { certificate: { identity, verification, mode } });
  if (verification.fits) {
    if (projected.workflow) projected.workflow[mode] = verification.measurement.entryBytes["workflow.json"];
    for (const [name, id] of Object.entries(projected.immutable)) {
      const bytes = verification.measurement.entryBytes[name as Entry];
      if (id && id === identity.entries[name as Entry] && bytes !== undefined) projected.cache.set(id, bytes);
    }
  }
  return projectCapacity(projected.input);
}

async function certify(project: PortableProject, mode: Mode, projected: ReturnType<typeof projection>) {
  const identity = exactIdentity(project, mode, projected.input[mode].payload!.identity);
  const { verification } = await verifyProjectedPortability(project, mode, identity, preflightProject);
  return applyVerification(projected, mode, identity, verification);
}

function localProject(head: ProjectHead, snapshot: SceneHistorySnapshot, options: ProjectAdmissionOptions): PortableProject {
  return { ...manifestProjection(head.summary, options),
    sourceProjectId: head.id, sourceRevision: options.generation!, snapshot, assets: [], inspection: options.inspection ?? undefined };
}

function localReport(project: PortableProject, projected: ReturnType<typeof projection>) {
  const check = (mode: Mode) => applyVerification(projected, mode, exactIdentity(project, mode, projected.input[mode].payload!.identity),
    measureProjectedPortability(project, mode));
  const full = check("full");
  return full.portableFull.status === "ok" ? full : check("current");
}

function restoredCurrent(next: ReturnType<typeof projectCapacity>, previous: ReturnType<typeof projectCapacity>) {
  return next.portableCurrent.status === "ok" && previous.portableCurrent.status === "exceeded" && previous.portableFull.status === "exceeded";
}

function retainedHistoryOverage(previous: ReturnType<typeof projectCapacity>, actionKind?: ScenePatch["kind"]) {
  return actionKind === "move" && previous.portableFull.status === "exceeded";
}

function checkedDecision(next: ReturnType<typeof projectCapacity>, previous: ReturnType<typeof projectCapacity>,
  actionKind?: ScenePatch["kind"], admission = evaluatePortabilityAdmission(next, previous)) {
  // Checkout retains the existing timeline. A verified current-only scene remains usable
  // when full export was already unavailable before moving the cursor.
  if (admission.decision === "warn_current_only" && retainedHistoryOverage(previous, actionKind)) return admission;
  if (restoredCurrent(next, previous)) {
    return { decision: "allow_recovery" as const, reason: "Current-only export is available again. " + next.portableFull.reason };
  }
  return requirePortable(admission);
}

function snapshotFor(history: SceneHistory, patch?: ScenePatch) {
  if (!patch) return history.exportSnapshot();
  const preview = new SceneOverlay(history);
  stageProjectPatch(preview, patch);
  return preview.exportSnapshot();
}

function needsExact(admission: PortabilityAdmission, previous: ReturnType<typeof projectCapacity>) {
  return admission.decision === "verify_required" || admission.decision === "warn_current_only" && previous.portableCurrent.status !== "ok";
}

export function admitProjectEdit(head: ProjectHead, history: SceneHistory, patch: ScenePatch | undefined,
  options: ProjectAdmissionOptions = {}): PortabilityAdmission | Promise<PortabilityAdmission> {
  if (head.programStateId && !openedRecipes(head)) {
    return readProjectProgramState(head).then(records => {
      rememberOpenRecipes(head, records);
      return admitProjectEdit(head, history, patch, options);
    });
  }
  const generation = options.generation ?? head.generation + 1;
  // Metadata edits see the scene left by the preceding queued edit.
  const projectedPatch = patch ?? options.previousPatch;
  const actionKind = patch?.kind;
  const previousOptions = { title: options.previousTitle, inspection: options.previousInspection, overlay: options.previousOverlay,
    generation: generation - 1 };
  const previous = projection(head, history, options.previousPatch, previousOptions);
  const nextOptions = { ...options, generation };
  const next = projection(head, history, projectedPatch, nextOptions);
  const admission = evaluatePortabilityAdmission(next.report, previous.report);
  if (!needsExact(admission, previous.report)) return checkedDecision(next.report, previous.report, actionKind, admission);
  // Capture the pending projection before crossing any async boundary.
  const snapshot = options.overlay?.exportSnapshot() ?? snapshotFor(history, projectedPatch);
  const previousScene = options.previousOverlay ?? history;
  const previousRevision = previousScene.revision;
  const previousSnapshot = () => {
    if (previousScene.revision !== previousRevision) throw new Error("The project changed during portability verification. Retry this edit.");
    return previousScene.exportSnapshot();
  };
  if (typeof Worker === "undefined" && !head.programStateId && !options.programState &&
      !Object.values(attachments(head)).some(Boolean)) {
    const report = localReport(localProject(head, snapshot, nextOptions), next);
    if (report.portableFull.status === "ok" || previous.report.portableFull.status === "ok") return checkedDecision(report, previous.report, actionKind);
    return checkedDecision(report, localReport(localProject(head, previousSnapshot(), previousOptions), previous), actionKind);
  }
  return verify();

  async function verify() {
    const project = await projectedPortableBundle(head, snapshot, nextOptions);
    let report = await certify(project, "full", next);
    if (report.portableFull.status === "ok") return evaluatePortabilityAdmission(report);
    report = await certify(project, "current", next);
    if (previous.report.portableFull.status === "ok") return checkedDecision(report, previous.report, actionKind);
    const prior = await projectedPortableBundle(head, previousSnapshot(), previousOptions);
    await certify(prior, "full", previous);
    return checkedDecision(report, await certify(prior, "current", previous), actionKind);
  }
}

export async function admitImportedProject(project: PortableProject) {
  const full = await preflightProject(project, "full");
  if (full.fits) return;
  const current = await preflightProject(project, "current");
  throw new PortabilityAdmissionError(current.fits
    ? { decision: "warn_current_only", reason: full.reason + " Import a current-only export to continue." }
    : { decision: "block_unportable", reason: current.reason });
}

export function portableAssetVersions(asset: Asset) {
  return asset.versions.map((version): PortableAsset => ({
    id: `${asset.id}@${version.version}`,
    lineageId: asset.id,
    version: version.version,
    title: asset.title,
    ...version.size,
    blocks: version.blocks,
    created: version.created,
    sourceId: version.source?.assetId,
    sourceProjectId: version.source?.projectId,
    sourceProjectTitle: version.source?.projectTitle,
    sourceVersion: version.source?.version,
  }));
}

export function portableBundle(row: ProjectRecord, assets: Asset[], referenceAssets?: ReferenceAsset[]): PortableProject {
  return {
    sourceProjectId: row.id,
    sourceRevision: row.generation,
    sourceFormat: row.sourceFormat, inspection: row.inspection,
    workflowMode: row.workflowMode, referenceAssets,
    title: row.title,
    size: row.size,
    snapshot: row.snapshot as SceneHistorySnapshot,
    recipes: portableProgramState(row.snapshot as SceneHistorySnapshot, row.programState),
    source: row.source,
    assets: assets.flatMap(portableAssetVersions),
  };
}

export function applyPortableProjection(record: Omit<ProjectRecord, "snapshot">, snapshot: SceneHistorySnapshot, options: ProjectAdmissionOptions,
  assets: Asset[], references?: ReferenceAsset[]) {
  const project = portableBundle({ ...record, snapshot, ...manifestProjection(record, options),
    generation: options.generation ?? record.generation, inspection: options.inspection === undefined ? record.inspection : options.inspection ?? undefined }, assets, references);
  if (options.programState) project.recipes = portableProgramState(snapshot, options.programState);
  return project;
}

type OpenScene = { history: SceneHistory; confirmed?: () => boolean };
const openedScenes = new WeakMap<ProjectHead, OpenScene>();

function inheritOpenedHistory(source: ProjectHead, head: ProjectHead, patch?: ScenePatch) {
  const opened = openedScenes.get(source);
  if (!opened) return;
  if (!patch) {
    if (sameProjectScene(source, head) && source.latestEditId === head.latestEditId) openedScenes.set(head, opened);
    return;
  }
  const history = cachedHistory(source);
  if (!history) return;
  // Direct callers may confirm their overlay after the write resolves. Match that transition
  // before reusing the history, including the retained redo tip for a cursor move.
  const { editAt } = history[sceneHistoryAccess]();
  const oldTip = editAt(history.latestVersion);
  const confirmed = patch.kind === "append" ? () => sameWorkflowValue(exportEdit(editAt(head.cursor)), patch.edit)
    : () => editAt(history.latestVersion) === oldTip;
  openedScenes.set(head, { history, confirmed });
}

export function attachOpenedScene(head: ProjectHead, source: SceneHistory | ProjectHead, patch?: ScenePatch) {
  if ("blockCount" in source) {
    openedScenes.set(head, { history: source });
    return;
  }
  inheritOpenedHistory(source, head, patch);
  inheritOpenRecipes(source, head);
  const previous = measured.get(source);
  if (!previous || head.id !== source.id || head.baseId !== source.baseId || head.generation - source.generation > 1) return;
  const knownWorkflow = workflowSizes.get(source);
  if (knownWorkflow && (patch || head.revision === source.revision && head.latestEditId === source.latestEditId) &&
      preservesWorkflow(source, patch, head.summary.size)) workflowSizes.set(head, { ...knownWorkflow });
  const retained = new Map<string, number>();
  for (const id of Object.values(attachments(head))) {
    const bytes = id ? previous.get(id) : undefined;
    if (id && bytes !== undefined) retained.set(id, bytes);
  }
  measured.set(head, retained);
}

export async function admitAgentScene(head: ProjectHead, readHistory: () => SceneHistory | Promise<SceneHistory>, { patch, size, programState }: PreparedAgentScene) {
  if (patch) return admitProjectEdit(head, await readHistory(), patch, { size, programState, title: patch.kind === "append" ? patch.edit.meta?.title?.after : undefined });
}

export function needsWorkerEncoding({ patch, inspection, agentOperation }: ProjectSave) {
  if (inspection || agentOperation || patch?.workflow) return true;
  if (!patch || patch.kind === "move") return false;
  return patch.cells.length > 64 || patch.parts.length > 0 ||
    patch.edit.blocks.some(row => row.state.length > 128 || (row.entity?.length ?? 0) > 64);
}

export function savedEditIdentity(mutation: ProjectCommit["mutation"], head: ProjectHead, patch?: ScenePatch) {
  if (mutation.kind === "append") return mutation.edit.nodeId;
  if (!patch) return head.headEditId;
  if (patch.to.cursor === 0) return null;
  return patch.to.cursor === patch.to.latestVersion ? head.latestEditId : undefined;
}

export function cachedHistory(head: ProjectHead) {
  const opened = openedScenes.get(head);
  if (!opened) return;
  const { history, confirmed } = opened;
  if (history.revision !== head.revision || history.version !== head.cursor || history.blockRevision !== head.blockRevision) return;
  if (confirmed && !confirmed()) return;
  opened.confirmed = undefined;
  return history;
}
