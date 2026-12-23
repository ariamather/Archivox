import type { JobKey, MeshResult } from "../../../packages/core/src/renderProtocol.ts";
import type { MeshInput } from "./meshInput.ts";
import { prepareMesh } from "./meshBuffers.ts";

export type MeshWorkerRequest = { type: "count"; input: MeshInput } | { type: "pack"; jobId: string };
export type MeshWorkerResponse =
  | { type: "counted"; job: JobKey; bytes: number }
  | { type: "packed"; job: JobKey; result: MeshResult }
  | { type: "error"; job: JobKey; message: string };

export function createMeshWorker(post: (message: MeshWorkerResponse, transfer?: Transferable[]) => void) {
  let pending: { job: JobKey; mesh: ReturnType<typeof prepareMesh> } | undefined;
  return (request: MeshWorkerRequest): void => {
    const job = request.type === "count" ? request.input.job : pending?.job;
    if (!job) return;
    try {
      if (request.type === "count") {
        if (pending) throw new Error("Mesh worker already has a page");
        const mesh = prepareMesh(request.input);
        pending = { job, mesh };
        post({ type: "counted", job, bytes: mesh.measure() });
        return;
      }
      if (!pending || job.jobId !== request.jobId) throw new Error("Mesh worker grant does not match its page");
      const result = pending.mesh.finish();
      pending = undefined;
      const transfer: ArrayBuffer[] = [];
      for (const batch of result.batches) {
        const arrays = batch.layout === "P16" ? [batch.a, batch.b] : [batch.xyzuv, batch.tileColor, batch.metaFlags];
        for (const array of [...arrays, batch.indices, batch.centers]) {
          if (array) transfer.push(array.buffer as ArrayBuffer);
        }
      }
      post({ type: "packed", job, result }, transfer);
    } catch (error) {
      pending = undefined;
      post({ type: "error", job, message: String(error) });
    }
  };
}

const scope = globalThis as unknown as {
  postMessage?: (message: MeshWorkerResponse, transfer?: Transferable[]) => void;
  addEventListener(type: "message", listener: (event: MessageEvent<MeshWorkerRequest>) => void): void;
};
if (scope.postMessage && typeof document === "undefined") {
  const post = scope.postMessage.bind(scope);
  const run = createMeshWorker(post);
  scope.addEventListener("message", event => run(event.data));
}
