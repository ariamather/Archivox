import { programLimits, type ProgramScope } from "@voxel/workflow-kernel/agentProgramsModel";
import { WorkflowCompileError, readWorkflowCompileDiagnostic } from "@voxel/workflow-kernel/agentProgramsV2Model";
import type { ProgramWorkerReply, ProgramWorkerRequest } from "./agentPrograms.worker.ts";

/** Each request owns one Worker, even when compilation or decoding fails. */
export function runProgramWorker<Kind extends ProgramWorkerRequest["kind"]>(kind: Kind,
  request: () => Extract<ProgramWorkerRequest, { kind: Kind }>, signal?: AbortSignal) {
  type Success = Extract<ProgramWorkerReply, { kind: Kind; candidate: unknown }>;
  return new Promise<Success>((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(new URL("./agentPrograms.worker.ts", import.meta.url), { type: "module" });
    let settled = false;
    function complete(result: { value: Success } | { reason: unknown }) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      if ("value" in result) resolve(result.value);
      else reject(result.reason);
    }
    const label = kind === "compile" ? "Workflow construction" : "Construction preparation";
    const fail = (message: string) => complete({ reason: new Error(message) });
    const abort = () => complete({ reason: signal?.reason });
    const timer = setTimeout(() => fail(`${label} timed out.`), kind === "compile" ? programLimits.timeoutMs : 90_000);
    worker.onmessage = ({ data }: MessageEvent<ProgramWorkerReply>) => {
      if (data?.kind !== kind) fail("The construction worker returned the wrong reply kind.");
      else if ("error" in data) complete({ reason: programWorkerError(data) });
      else if (!("candidate" in data) || !data.candidate) fail("The construction worker returned an unreadable candidate.");
      else complete({ value: data as Success });
    };
    worker.onerror = event => fail(event.message || "The construction worker failed to start.");
    worker.onmessageerror = () => fail("The construction worker returned an unreadable candidate.");
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      const message = request();
      if (!settled) worker.postMessage(message);
    } catch (reason) { complete({ reason }); }
  });
}

function programWorkerError({ kind, error, details }: Extract<ProgramWorkerReply, { error: string }>) {
  const diagnostic = kind === "compile" ? readWorkflowCompileDiagnostic(details) : undefined;
  return diagnostic ? new WorkflowCompileError(error, diagnostic) : new Error(error);
}

export async function runProgramUploadWorker(data: string, mode: "merge" | "replace", context: ProgramScope, signal?: AbortSignal) {
  const { candidate } = await runProgramWorker("upload", () => {
    const { size, projectBounds, writeRange, writeMask, expandable, blockCatalog, templateDataVersion } = context;
    const blocks = context.blocks.map(({ x, y, z, state, entity }) => ({ x, y, z, state,
      ...(entity !== undefined && { entity: new Uint8Array(0) }) }));
    return { kind: "upload", data, mode, scope: { size, expandable, projectBounds, writeRange, writeMask, blocks, blockCatalog, templateDataVersion } };
  }, signal);
  return candidate;
}
