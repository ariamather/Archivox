import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { maxPlotAxis, maxPlotCells } from "../../packages/agent-tools/src/build-limits.ts";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { exportWorkflowState } from "../../packages/core/src/historySteps.ts";
import { createWorkflowPlot, validateMacroSpatialSpec } from "../../packages/core/src/workflowPlanning.ts";
import { inspectionLevels, inspectionRules, validateWorkflowDelivery } from "../../packages/core/src/workflow.ts";
import { choice, integer, list, object } from "../../packages/core/src/workflowGeometry.ts";
import { bindWorkflowPalette } from "@voxel/workflow-kernel/workflowPalette";
import { projectDetails, requireWritableProject, withNodeProject } from "./project-v6.mjs";
import { readWorkflowStage } from "./workflow-stages.mjs";
export { loadResources } from "./resources.mjs";
export { buildProjectBounds as plotBounds } from "../../packages/agent-tools/src/build-edit.ts";

export function boundedInteger(input, label, min, max) {
  if (typeof input === "string" && !/^\d+$/u.test(input)) throw new Error("Invalid " + label + ": " + input);
  return integer(Number(input), label, min, max);
}

export function readSize(input) {
  const axes = typeof input === "string" ? input.split(/[x,]/u) : Array.isArray(input) ? input :
    [input?.width, input?.height, input?.length];
  const [width, height, length] = list(axes, "--size WIDTHxHEIGHTxLENGTH", 3, 3)
    .map(v => boundedInteger(v, "plot dimension", 1, maxPlotAxis));
  if (width * height * length > maxPlotCells) throw new RangeError("Plot exceeds the supported volume");
  return { width, height, length };
}

export function readSeeds(input) {
  const seeds = new Set();
  for (const part of String(input).split(",")) {
    const [start, end = start] = list(part.split(".."), "seed range", 2, 1);
    const first = boundedInteger(start, "seed", 0, 0xffffffff);
    const last = boundedInteger(end, "seed", first, Math.min(0xffffffff, first + 4095));
    for (let seed = first; seed <= last; seed++) seeds.add(seed);
    if (seeds.size > 4096) throw new RangeError("Too many seeds (maximum 4096)");
  }
  return [...seeds];
}

export const readJson = async path => JSON.parse(await readFile(path, "utf8"));

export function readDelivery(value = { kind: "structure" }, size) {
  return validateWorkflowDelivery(value, size);
}

export async function readTargets(path, size) {
  const { kind = "walkable", ...points } = object(await readJson(path), "targets file", ["kind", "entry", "targets"]);
  return validateWorkflowDelivery({ kind, ...points }, size);
}

function optionalBoolean(value, name, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new TypeError(name + " must be boolean");
  return value;
}

export function readInspection(value) {
  if (value === undefined) return;
  const settings = object(value, "inspection", ["rules", "doorSweep"]);
  const rules = object(settings.rules ?? {}, "inspection.rules", inspectionRules);
  for (const [key, level] of Object.entries(rules)) choice(level, key, inspectionLevels);
  if (settings.doorSweep !== undefined) choice(settings.doorSweep, "inspection.doorSweep", inspectionLevels);
  return settings;
}

/** Resolve source paths in the recipe's own directory. Free-form stages share one owner for sequential edits. */
export async function loadRecipe(inputs, options, catalog) {
  if (!inputs.length) throw new Error("Supply recipe.json or one or more scoped_v2 .js files");
  let base = process.cwd(), raw;
  if (inputs.length === 1 && inputs[0].endsWith(".json")) {
    base = dirname(resolve(inputs[0]));
    raw = await readJson(inputs[0]);
  } else {
    raw = { stages: inputs.map(source => ({ jobs: [{ source }] })) };
  }
  const { engine = "scoped_v2" } = raw;
  choice(engine, "engine", ["scoped_v2"]);
  let imported;
  if (raw.template === "imported_fitout") {
    if (typeof raw.baseProject !== "string" || !raw.baseProject) {
      throw new Error("imported_fitout requires a baseProject .voxelproj file");
    }
    const path = resolve(base, raw.baseProject);
    imported = await withNodeProject(path, { signal: options.signal }, (opened, _, receipt) => {
      requireWritableProject(opened);
      const { size } = projectDetails(opened);
      const sourceScene = opened.version === 6 ? exportWorkflowState(opened.history.current.workflow)
        : SceneHistory.fromSnapshot(opened.project.snapshot).workflowState();
      return { path, size, macro: sourceScene.macro, marker: "macro:" + receipt.sha256 };
    });
  } else if (raw.baseProject !== undefined) {
    throw new Error("baseProject requires recipe.template imported_fitout");
  }
  const size = readSize(options.size ?? raw.size ?? raw.plot ?? imported?.size);
  if (imported && Object.keys(size).some(axis => size[axis] !== imported.size[axis])) {
    throw new Error("Recipe size must match the imported project");
  }
  const delivery = readDelivery(raw.delivery, size);
  const macroInput = raw.macro === undefined ? imported?.macro : raw.macro;
  const macro = macroInput?.guides !== undefined ? validateMacroSpatialSpec(macroInput, size)
    : createWorkflowPlot(size, macroInput ?? undefined);
  const autoConnect = optionalBoolean(raw.autoConnect, "autoConnect", false);
  const stages = [];
  for (const stage of list(raw.stages, "stages", Infinity, 1)) {
    const workflow = readWorkflowStage(stage.nodeId ?? stage.node, raw.template);
    const jobs = [];
    for (const job of list(stage.jobs, "stage jobs", Infinity, 1)) {
      const replacePart = optionalBoolean(job.replacePart, "replacePart");
      if ((typeof job.code === "string") === (typeof job.source === "string")) throw new Error("Supply exactly one of job.code and job.source");
      const code = job.code ?? await readFile(resolve(base, job.source), "utf8");
      jobs.push({ code, partId: job.partId ?? "build", guideId: job.guideId ?? "plot", replacePart });
    }
    stages.push({ ...workflow, jobs, autoConnect: optionalBoolean(stage.autoConnect, "autoConnect", autoConnect) });
  }
  const palette = raw.materials ? await bindWorkflowPalette({ roles: Object.keys(raw.materials) }, raw.materials, catalog) : raw.palette;
  return { projectId: raw.projectId ?? "voxel-draw", title: raw.title ?? "Voxel draw", size, macro, stages, template: raw.template, imported,
    seed: raw.seed ?? 0, palette, interior: raw.interior, inspection: readInspection(raw.inspection), delivery };
}
