import { axes, mapPosition, sameWorkflowValue } from "../../../packages/core/src/workflowGeometry.ts";
import { workflowConnectedSource, workflowUsesPlot, type WorkflowGraph } from "../../../packages/core/src/workflowGraph.ts";
import { createWorkflowPlot, interiorMatchesShell } from "../../../packages/core/src/workflowPlanning.ts";
import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import type { PartBox } from "../../../packages/core/src/parts.ts";
import type { WorkflowBuildNode, WorkflowGuide, WorkflowRun, WorkflowSceneState, WorkflowSize } from "../../../packages/core/src/workflow.ts";

export type WorkflowBuildShell = { marker: string } & ({ source: "shell_lock" } | { source: "imported_shell"; bounds: PartBox });
export type WorkflowBuildBounds = { size: WorkflowSize; projectBounds: PartBox; writeRange?: PartBox | null };

export const isOccupiedShellBlock = ({ state }: { state: string }) =>
  !/^(?:minecraft:)?(?:air|cave_air|void_air)(?:\[|$)/u.test(state);

export function workflowBuildPlot(graph: WorkflowGraph, nodeId: WorkflowBuildNode,
  macro = workflowConnectedSource(graph.edges, nodeId, "MACRO_GUIDES")) {
  const build = graph.instances.find(instance => instance.id === nodeId);
  if (build?.typeId !== "build" || build.config.phase === "interior") return false;
  if (macro === undefined) return true;
  const layout = graph.instances.find(instance => instance.id === macro);
  return layout?.typeId === "layout" && layout.config.guides === "plot";
}

/** Creation and write protection include an implicit plot. Board editing policy still uses explicit plot layouts. */
export function workflowUsesFreePlot(graph: WorkflowGraph) {
  return workflowUsesPlot(graph) || graph.instances.some(instance => instance.typeId === "build" && workflowBuildPlot(graph, instance.id));
}

function approvedPlan<K extends "macro" | "interior">(run: WorkflowRun, build: WorkflowBuildNode, source: string, key: K,
  live: unknown) {
  const artifact = workflowArtifactWith(run, source, key);
  if (run.nodes[source]?.enabled && run.nodes[source].status === "succeeded" && artifact &&
      sameWorkflowValue((artifact as Record<K, unknown>)[key], live)) return artifact;
  throw new Error(`${build} requires the current, approved ${source} guides.`);
}

export function lockedShellBounds({ shellLock, ownership }: WorkflowSceneState): PartBox | undefined {
  if (!shellLock?.partIds.length) return;
  const locked = new Set(shellLock.partIds);
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const { partId, spans } of ownership) for (const { start, length, state, under } of spans) {
    if (!(locked.has(partId) && isOccupiedShellBlock({ state })) &&
        !under.some(layer => layer.partId && locked.has(layer.partId) && isOccupiedShellBlock(layer))) continue;
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], start[axis]);
      max[axis] = Math.max(max[axis], start[axis] + (axis === "x" ? length - 1 : 0));
    }
  }
  if (Number.isFinite(min.x)) return { min, max };
}

function clippedRoom(shell: PartBox | undefined, { projectBounds, writeRange = projectBounds }: WorkflowBuildBounds) {
  if (!shell) throw new Error("Interior construction requires nonempty shell geometry.");
  const active = writeRange ?? projectBounds;
  const min = mapPosition(axis => Math.max(shell.min[axis], projectBounds.min[axis], active.min[axis]));
  const max = mapPosition(axis => Math.min(shell.max[axis], projectBounds.max[axis], active.max[axis]));
  if (axes.some(axis => min[axis] > max[axis])) throw new Error("The shell does not intersect the active building range.");
  return { min, max };
}

function defaultRoom(scene: WorkflowSceneState, bounds: PartBox) {
  const registered = new Map(scene.guides.map(guide => [guide.guideId, guide]));
  const planned = new Set([...scene.interior?.guides ?? [], ...scene.interiorPlan?.guides ?? []].map(guide => guide.guideId));
  for (let n = 1; n <= registered.size + 1; n++) {
    const guide: WorkflowGuide = { guideId: n === 1 ? "room" : "room-" + n, kind: "room", name: "施工范围", boxes: [bounds] };
    const prior = registered.get(guide.guideId);
    if (!prior || sameWorkflowValue(prior, guide) && !planned.has(guide.guideId)) return guide;
  }
  throw new Error("No free interior scope guide ID.");
}

function registerGuides(existing: readonly WorkflowGuide[], guides: readonly WorkflowGuide[]) {
  const registered = new Map(existing.map(guide => [guide.guideId, guide]));
  for (const guide of guides) {
    const prior = registered.get(guide.guideId);
    if (prior && !sameWorkflowValue(prior, guide)) throw new Error(`Guide ${guide.guideId} conflicts with a registered guide.`);
    registered.set(guide.guideId, guide);
  }
  return [...registered.values()];
}

function requireRegisteredGuides(scene: WorkflowSceneState, guides: readonly WorkflowGuide[]) {
  const registered = new Map(scene.guides.map(guide => [guide.guideId, guide]));
  for (const guide of guides) {
    if (!sameWorkflowValue(registered.get(guide.guideId), guide)) {
      throw new Error(`The active guide registry differs from the approved guide ${guide.guideId}.`);
    }
  }
}

function approvedMacroPlan(run: WorkflowRun, build: WorkflowBuildNode, source: string, scene: WorkflowSceneState, size: WorkflowSize) {
  const artifact = workflowArtifactWith(run, source, "macro");
  const live = scene.macro;
  if (!live || !artifact || artifact.macro.guides.some(guide => guide.guideId === "plot")) {
    return approvedPlan(run, build, source, "macro", live);
  }
  const [plot] = createWorkflowPlot(size).guides;
  const guides = live.guides.filter(guide => !sameWorkflowValue(guide, plot));
  return approvedPlan(run, build, source, "macro", { ...live, guides });
}

function exteriorScope(run: WorkflowRun, build: WorkflowBuildNode, scene: WorkflowSceneState, { size }: WorkflowBuildBounds,
  macroId: string | undefined, interiorId: string | undefined) {
  const approved = macroId === undefined ? undefined : approvedMacroPlan(run, build, macroId, scene, size);
  const planned = interiorId === undefined ? undefined : approvedPlan(run, build, interiorId, "interior", scene.interiorPlan);
  requireRegisteredGuides(scene, [...approved?.macro.guides ?? [], ...planned?.interior.guides ?? []]);
  const macro = approved?.macro ?? createWorkflowPlot(size);
  const guides = macro.guides;
  const implicitMacro = approved ? undefined : macro;
  const plot = workflowBuildPlot(run.graph, build, macroId);
  return { plot, guides, implicitMacro, approvedMacro: approved?.macro, preplannedInterior: planned?.interior,
    defaultGuideId: plot ? "plot" : undefined, implicit: !approved, generatedGuides: implicitMacro?.guides,
    scene: { ...scene, guides: registerGuides(scene.guides, guides), macro, interiorPlan: planned?.interior } };
}

function interiorScope(run: WorkflowRun, build: WorkflowBuildNode, scene: WorkflowSceneState, bounds: WorkflowBuildBounds,
  shell: WorkflowBuildShell | undefined, layoutId?: string) {
  if (!shell) throw new Error(`${build} requires a verified shell baseline.`);
  const { marker, source } = shell;
  const imported = source === "imported_shell";
  const live = imported ? scene.interiorPlan : scene.interior;
  let approvedInterior;
  if (layoutId !== undefined) {
    const planned = approvedPlan(run, build, layoutId, "interior", scene.interiorPlan ?? live).interior;
    if (!interiorMatchesShell(live, marker, scene.shellLock?.partIds) || !sameWorkflowValue({ ...planned, baseMarker: marker }, live)) {
      throw new Error(`${build} requires the approved ${layoutId} guides bound to its shell lock.`);
    }
    requireRegisteredGuides(scene, live!.guides);
    approvedInterior = live;
  }
  const generated = approvedInterior ? undefined : defaultRoom(scene, clippedRoom(imported ? shell.bounds : lockedShellBounds(scene), bounds));
  const interior = approvedInterior ?? { baseMarker: marker, guides: [generated!], entry: generated!.boxes[0].min,
    portals: [], clearances: [], mechanicalAxes: [], permits: [] };
  return { plot: false, guides: interior.guides, approvedInterior, defaultGuideId: generated?.guideId,
    implicit: !!generated, generatedGuides: generated ? [generated] : undefined,
    scene: { ...scene, guides: registerGuides(scene.guides, interior.guides), interior,
      ...(imported && { interiorPlan: undefined, importedShellMarker: marker }) } };
}

type Scope = ReturnType<typeof exteriorScope> | ReturnType<typeof interiorScope>;

/** Resolve a build's live guides from its wired artifacts or generate its unwired write domain. */
export function workflowBuildScope(run: WorkflowRun, build: WorkflowBuildNode, scene: WorkflowSceneState, bounds: WorkflowBuildBounds,
  shell?: WorkflowBuildShell, inputs?: Partial<Record<"MACRO_GUIDES" | "INTERIOR_GUIDES", string>>) {
  const instance = run.graph.instances.find(instance => instance.id === build);
  if (instance?.typeId !== "build") throw new Error(`${build} is not a construction instance.`);
  const layout = inputs ? inputs.INTERIOR_GUIDES : workflowConnectedSource(run.graph.edges, build, "INTERIOR_GUIDES");
  const macro = inputs ? inputs.MACRO_GUIDES : workflowConnectedSource(run.graph.edges, build, "MACRO_GUIDES");
  const scope: Scope = instance.config.phase === "interior"
    ? interiorScope(run, build, scene, bounds, shell, layout) : exteriorScope(run, build, scene, bounds, macro, layout);
  const selected = instance.config.guideSelector;
  const guides = scope.guides.filter(guide => !selected || selected.includes(guide.guideId));
  if (selected && selected.some(id => !guides.some(guide => guide.guideId === id))) {
    throw new Error(`${build} guideSelector refers to a guide outside its construction scope.`);
  }
  return { ...scope, guides, defaultGuideId: guides.some(guide => guide.guideId === scope.defaultGuideId) ? scope.defaultGuideId : undefined };
}

/** Persist the exterior plot and the generated room guides actually used by candidate ownership. */
export function mergeWorkflowBuildGuides(scene: WorkflowSceneState, scope: ReturnType<typeof workflowBuildScope>,
  ownership: WorkflowSceneState["ownership"]): WorkflowSceneState {
  const used = new Set(ownership.map(part => part.guideId));
  const plot = "implicitMacro" in scope ? scope.implicitMacro : undefined;
  const added = plot?.guides ?? scope.generatedGuides?.filter(guide => used.has(guide.guideId)) ?? [];
  const macro = plot && scene.macro ? { ...scene.macro, guides: registerGuides(scene.macro.guides, plot.guides) } : plot;
  return { ...scene, ...(macro && { macro }), guides: registerGuides(scene.guides, added), ownership };
}
