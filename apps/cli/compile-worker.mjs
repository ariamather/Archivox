import { parentPort, workerData } from "node:worker_threads";
import { compileWorkflowCandidate } from "@voxel/workflow-kernel/agentProgramsV2Compiler";

try {
  const candidate = await compileWorkflowCandidate(workerData.request, { timeoutMs: workerData.timeoutMs });
  parentPort.postMessage({ candidate });
} catch (error) {
  parentPort.postMessage({ error: error instanceof Error ? error.message : String(error) });
}
