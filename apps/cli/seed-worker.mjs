import { hash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { buildSeed } from "./pipeline.mjs";

// Each seed owns its compiler timers, so another seed's inspection or serialization
// cannot postpone a job deadline.
const { recipe, seed, resources, limits, directory, render } = workerData;
const { project, blocks, report } = await buildSeed(recipe, seed, resources, limits);
const bytes = encodeProjectFile(project);
report.projectFileHash = hash("sha256", bytes);
await writeFile(join(directory, "candidate.voxelproj"), bytes);
await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n");
const passed = report.verdict.eligible;
parentPort.postMessage({
  status: passed ? "passed" : "needs_review", blockCount: blocks.length, structureHash: report.structureHash,
  verdict: report.verdict, assessment: report.assessment,
  ...(passed && render && { scene: { size: project.size, blocks } }),
});
