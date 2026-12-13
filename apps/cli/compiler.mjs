import { Worker } from "node:worker_threads";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";

export function compileNodeJob(request, signal, timeoutMs = programLimits.timeoutMs) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./compile-worker.mjs", import.meta.url), { workerData: { request, timeoutMs } });
    let settled = false;
    function finish(error, candidate) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.terminate().then(() => error ? reject(error) : resolve(candidate), reject);
    }
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error("Workflow construction worker timed out.")), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    worker.once("message", reply => finish(reply.error ? new Error(reply.error) : undefined, reply.candidate));
    worker.once("error", finish);
    worker.once("exit", code => finish(new Error("Workflow worker exited before replying (" + code + ").")));
  });
}
