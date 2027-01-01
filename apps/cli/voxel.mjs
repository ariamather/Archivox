#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { choice } from "../../packages/core/src/workflowGeometry.ts";
import { inspectBuild, structureFingerprint } from "./pipeline.mjs";
import { boundedInteger, loadRecipe, loadResources, readDelivery, readInspection, readSeeds, readTargets } from "./recipe.mjs";
import { blueprintFormats, exportBuilds, openBuild, recoverBuild } from "./exports.mjs";
import { publishDirectory } from "./output.mjs";
import { searchMaterials } from "./resources.mjs";
import { readInspectionStage } from "./workflow-stages.mjs";

const usage = `voxel draw|build <recipe.json | stage.js ...> --out DIR [--size WxHxL] [--seed N | --seeds A..B,C] [--jobs N] [--render]
voxel inspect <seed-dir | file.voxelproj> [--targets targets.json] [--out report.json] [--mods DIR]
voxel materials [--query TEXT] [--view writable|resources] [--offset N] [--limit N] [--client-jar FILE] [--mods DIR]
voxel render <seed-dir | file.voxelproj> --out DIR [--clip-y Y,Y] [--client-jar FILE] [--mods DIR]
voxel export <schem | litematic | nbt | mcpack> <seed-dir | file.voxelproj> --out FILE [--box tight|declared] [--air skip|clear]
voxel export flat-world <file.voxelsite> --out PATH [--title NAME] [--seed N]
voxel export flat-world <seed-dir | file.voxelproj> ... --out PATH [--preset auto|raised63|classic|void]
voxel export voxelproj <seed-dir | file.voxelproj> --out FILE [--mode full|current]
voxel recover-project <seed-dir | file.voxelproj> --out FILE.voxelproj
Run any subcommand with --help or see README.md for usage and export options.`;
const json = data => JSON.stringify(data, null, 2) + "\n";
const strings = keys => Object.fromEntries(keys.map(key => [key, { type: "string" }]));
const help = { type: "boolean", short: "h" };

async function materials(args) {
  const { values } = parseArgs({ args, options: {
    ...strings(["query", "category", "tags", "tone", "since", "until", "offset", "limit", "view", "mods", "client-jar"]), help,
  } });
  if (values.help) return console.log(usage);
  const { view = "writable", mods, "client-jar": clientJar, offset = "0", limit = "24", tags, ...filters } = values;
  choice(view, "view", ["writable", "resources"]);
  const search = { ...filters, tags: tags?.split(","),
    offset: boundedInteger(offset, "offset", 0, Number.MAX_SAFE_INTEGER),
    limit: boundedInteger(limit, "limit", 1, 1024) };
  const result = await searchMaterials(search, view, mods, clientJar);
  console.log(json(result).trimEnd());
}

function renderLane(options) {
  let session;
  return {
    async render(scene, out) {
      const clipY = options["clip-y"] === undefined ? [] : options["clip-y"].split(",").map(value =>
        boundedInteger(value, "clip-y", 0, scene.size.height - 1));
      const views = ["iso-ne", "iso-se", "iso-sw", "iso-nw", "underside"];
      if (clipY.length) views.push("clip_y");
      await publishDirectory(out, async temp => {
        if (!session) {
          const { createRenderSession } = await import("./render.mjs");
          session = await createRenderSession({ clientJar: options["client-jar"], mods: options.mods });
        }
        await session.render(scene, { views, clipY,
          onImage: ({ name, png }) => writeFile(join(temp, name), png, { flag: "wx" }) });
      });
    },
    close: () => session?.close(),
  };
}

async function runSeed(data, signal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./seed-worker.mjs", import.meta.url), { workerData: data });
  const abort = () => worker.postMessage(null);
  return new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error("Seed worker exited before replying (" + code + ").")));
    signal.addEventListener("abort", abort, { once: true });
  }).finally(() => signal.removeEventListener("abort", abort));
}

async function draw(command, inputs, options) {
  const resources = await loadResources(options.mods, options["client-jar"]);
  const recipe = await loadRecipe(inputs, options, resources.blockCatalog);
  if (options.seed !== undefined && options.seeds !== undefined) throw new Error("Choose --seed or --seeds");
  const seeds = readSeeds(options.seeds ?? options.seed ?? recipe.seed);
  if (command === "build" && seeds.length !== 1) throw new Error("Use draw to build multiple seeds");
  const jobs = boundedInteger(options.jobs ?? 1, "jobs", 1, 32);
  const timeoutMs = boundedInteger(options["timeout-ms"] ?? 8000, "job timeout", 1, 8000);
  const batchTimeoutMs = boundedInteger(options["batch-timeout-ms"] ?? 90000, "batch timeout", 1, 2147483647);
  const out = resolve(options.out);
  await mkdir(dirname(out), { recursive: true });
  await mkdir(out);
  const results = new Array(seeds.length);
  let cursor = 0;
  async function next() {
    const renderer = renderLane(options);
    try {
      while (cursor < seeds.length) {
        options.signal.throwIfAborted();
        const index = cursor++;
        const seed = seeds[index];
        const name = "seed-" + seed;
        await publishDirectory(join(out, name), async directory => {
          try {
            const { scene, ...summary } = await runSeed({ recipe, seed, resources, limits: { timeoutMs, batchTimeoutMs },
              directory, render: options.render }, options.signal);
            if (scene) await renderer.render(scene, join(directory, "views"));
            options.signal.throwIfAborted();
            results[index] = { seed, path: name, ...summary };
          } catch (error) {
            options.signal.throwIfAborted();
            results[index] = { seed, path: name, status: "failed", error: error.message };
            await writeFile(join(directory, "error.json"), json(results[index]));
          }
        });
      }
    } finally { await renderer.close(); }
  }
  const lanes = await Promise.allSettled(Array.from({ length: Math.min(jobs, seeds.length) }, next));
  for (const lane of lanes) if (lane.status === "rejected") throw lane.reason;
  await writeFile(join(out, "batch.json"), json(results));
  console.log(json(results).trimEnd());
  if (results.some(row => row.status !== "passed")) process.exitCode = 1;
}

async function main(signal) {
  if (process.argv[2] === "materials") return materials(process.argv.slice(3));
  const { values, positionals: [command, ...inputs] } = parseArgs({ allowPositionals: true, options: {
    ...strings(["out", "seed", "seeds", "size", "jobs", "mods", "client-jar", "clip-y", "title", "preset", "timeout-ms", "batch-timeout-ms", "targets", "mode", "box", "air"]),
    render: { type: "boolean" }, help,
  } });
  if (values.help || !command) { console.log(usage); return; }
  if (values.targets !== undefined && command !== "inspect") throw new Error("--targets applies to inspect. Set delivery in a build recipe.");
  if (command !== "inspect" && !values.out) throw new Error("--out is required");
  if (values.mode !== undefined && (command !== "export" || inputs[0] !== "voxelproj")) throw new Error("--mode applies to voxelproj export");
  if (values.mode !== undefined) choice(values.mode, "mode", ["full", "current"]);
  if (values.preset !== undefined && (command !== "export" || inputs[0] !== "flat-world")) throw new Error("--preset applies to flat-world export");
  if ((values.box !== undefined || values.air !== undefined) && (command !== "export" || !blueprintFormats.includes(inputs[0]))) {
    throw new Error("--box and --air apply to blueprint export");
  }
  const options = { ...values, signal };
  if (command === "draw" || command === "build") return draw(command, inputs, options);
  if (command === "export") {
    const receipt = await exportBuilds(inputs[0], inputs.slice(1), values.out, options);
    if (values.mode === "current") console.error(json({ omitted: receipt.omissions }).trimEnd());
    if (blueprintFormats.includes(inputs[0])) {
      for (const warning of receipt.warnings) console.error(warning);
      if (receipt.command) console.error(receipt.command);
      if (inputs[0] === "nbt" && receipt.offset.some(Boolean)) console.error("Placement offset (X Y Z)", receipt.offset.join(" "));
    }
    return;
  }
  if (command === "recover-project" && inputs.length === 1) return recoverBuild(inputs[0], values.out, options);
  if (!["inspect", "render"].includes(command) || inputs.length !== 1) throw new Error(usage);
  const { project, blocks, scene, previous, candidateId, projectFileHash } = await openBuild(inputs[0], options);
  if (command === "render") {
    const renderer = renderLane(values);
    try { await renderer.render({ size: project.size, blocks }, values.out); }
    finally { await renderer.close(); }
    return;
  }
  const stage = readInspectionStage(previous);
  const interiorBasis = scene.interior ? "shell" : scene.interiorPlan && !scene.shellLock ? "imported" : null;
  const expectedBasis = stage.phase !== "interior" ? null : stage.template === "imported_fitout" ? "imported" : "shell";
  if (stage.nodeId && interiorBasis !== expectedBasis) {
    throw new Error("Inspection stage context does not match the project's interior baseline");
  }
  const candidate = { ownership: scene.ownership, candidateId: candidateId ?? structureFingerprint(blocks),
    nodeId: stage.nodeId, projectId: project.sourceProjectId };
  const delivery = values.targets === undefined ? readDelivery(previous?.delivery, project.size) : await readTargets(values.targets, project.size);
  const resources = await loadResources(values.mods, values["client-jar"]);
  const report = inspectBuild(project, blocks, scene, candidate, { ...resources, inspection: readInspection(previous?.inspection),
    palette: previous?.palette, delivery, source: "scene", stage });
  Object.assign(report, { projectFileHash, projectId: project.sourceProjectId, revision: project.sourceRevision, seed: previous?.seed });
  if (values.out) await writeFile(values.out, json(report), { flag: "wx" });
  else console.log(json(report).trimEnd());
  if (!report.verdict.eligible) process.exitCode = 1;
}

const controller = new AbortController();
const interrupt = () => controller.abort(new Error("Operation aborted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
main(controller.signal).catch(error => {
  const code = controller.signal.aborted ? "CANCELLED" : error.code;
  console.error(code && !error.message.startsWith(code) ? code + ": " + error.message : error.message);
  process.exitCode = 1;
}).finally(() => {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
});
