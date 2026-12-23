import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";
import { buildSeed } from "./pipeline.mjs";
import { projectReportBinding } from "./project-io.mjs";
import { writeNodeProject } from "./project-v6.mjs";

// Each seed owns its compiler timers, so another seed's inspection or serialization
// cannot postpone a job deadline.
const { recipe, seed, resources, limits, directory, render } = workerData;
const controller = new AbortController();
parentPort.on("message", () => controller.abort());
parentPort.unref();
const { project, blocks, report } = await buildSeed(recipe, seed, resources, {
  ...limits, signal: controller.signal,
  async publish(pin, report, source) {
    const receipt = await writeNodeProject(join(directory, "candidate.voxelproj"), pin, { source, signal: controller.signal });
    Object.assign(report, projectReportBinding(receipt, report));
    await writeFile(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  },
});
const passed = report.verdict.eligible;
parentPort.postMessage({
  status: passed ? "passed" : "needs_review", blockCount: blocks.length, structureHash: report.structureHash,
  verdict: report.verdict, assessment: report.assessment,
  ...(passed && render && { scene: { size: project.size, blocks } }),
});
