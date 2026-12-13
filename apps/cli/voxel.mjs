#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Worker } from "node:worker_threads";
import { choice } from "../../packages/core/src/workflowGeometry.ts";
import { inspectBuild, structureFingerprint } from "./pipeline.mjs";
import { boundedInteger, loadRecipe, loadResources, readDelivery, readInspection, readSeeds, readTargets } from "./recipe.mjs";
import { exportBuilds, openBuild } from "./exports.mjs";
import { publishDirectory } from "./output.mjs";
import { searchMaterials } from "./resources.mjs";
import { readInspectionStage } from "./workflow-stages.mjs";

const usage = `voxel draw|build <recipe.json | stage.js ...> --out DIR [--size WxHxL] [--seed N | --seeds A..B,C] [--jobs N] [--render]
voxel inspect <seed-dir | file.voxelproj> [--targets targets.json] [--out report.json] [--mods DIR]
voxel materials [--query TEXT] [--view writable|resources] [--offset N] [--limit N] [--client-jar FILE] [--mods DIR]
voxel render <seed-dir | file.voxelproj> --out DIR [--clip-y Y,Y] [--client-jar FILE] [--mods DIR]
voxel export <flat-world | litematic | schem | nbt | voxelproj> <seed-dir | file.voxelproj> ... --out PATH
Example: pnpm voxel inspect examples/shell.voxelproj`;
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

function runSeed(data) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./seed-worker.mjs", import.meta.url), { workerData: data });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", code => reject(new Error("Seed worker exited before replying (" + code + ").")));
  });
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
        const index = cursor++;
        const seed = seeds[index];
        const name = "seed-" + seed;
        await publishDirectory(join(out, name), async directory => {
          try {
            const { scene, ...summary } = await runSeed({ recipe, seed, resources, limits: { timeoutMs, batchTimeoutMs },
              directory, render: options.render });
            if (scene) await renderer.render(scene, join(directory, "views"));
            results[index] = { seed, path: name, ...summary };
          } catch (error) {
            results[index] = { seed, path: name, status: "failed", error: error.message };
            await writeFile(join(directory, "error.json"), json(results[index]));
          }
        });
      }
    } finally { await renderer.close(); }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, seeds.length) }, next));
  await writeFile(join(out, "batch.json"), json(results));
  console.log(json(results).trimEnd());
  if (results.some(row => row.status !== "passed")) process.exitCode = 1;
}

async function main() {
  if (process.argv[2] === "materials") return materials(process.argv.slice(3));
  const { values, positionals: [command, ...inputs] } = parseArgs({ allowPositionals: true, options: {
    ...strings(["out", "seed", "seeds", "size", "jobs", "mods", "client-jar", "clip-y", "title", "preset", "timeout-ms", "batch-timeout-ms", "targets"]),
    render: { type: "boolean" }, help,
  } });
  if (values.help || !command) { console.log(usage); return; }
  if (values.targets !== undefined && command !== "inspect") throw new Error("--targets applies to inspect. Set delivery in a build recipe.");
  if (command !== "inspect" && !values.out) throw new Error("--out is required");
  if (command === "draw" || command === "build") return draw(command, inputs, values);
  if (command === "export") return exportBuilds(inputs[0], inputs.slice(1), values.out, values);
  if (!["inspect", "render"].includes(command) || inputs.length !== 1) throw new Error(usage);
  const { project, blocks, scene, previous, candidateId, projectFileHash } = await openBuild(inputs[0]);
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

main().catch(error => { console.error(error.message); process.exitCode = 1; });
