import { compileWorkflowCandidate } from "../../../packages/workflow-kernel/src/agentProgramsV2Compiler.ts";

async function observe(request, wasmLocation) {
  const summaries = [];
  try {
    const candidate = await compileWorkflowCandidate(request, { wasmLocation, onDiagnostics: summary => summaries.push(summary) });
    return { candidate, summaries };
  } catch (error) {
    return { error: String(error), summaries };
  }
}

async function run({ requests, wasmLocation }) {
  const results = [];
  // Parallel entries in a batch share one worker. Subsequent batches use that same worker after cleanup.
  for (const batch of requests) results.push(await Promise.all(batch.map(request => observe(request, wasmLocation))));
  return results;
}

if (typeof self === "undefined") {
  const { parentPort, workerData } = await import("node:worker_threads");
  parentPort.postMessage(await run(workerData));
} else {
  self.onmessage = async ({ data }) => self.postMessage(await run({
    ...data, wasmLocation: new URL(data.wasmLocation, self.location.href).href,
  }));
}
