import { replayTransferredGeometry, transferReplayPage, type ReplayGeometryFrame, type ScenePageRoot } from "../../../packages/core/src/index.ts";
import type { ReplayReply, ReplayRequest } from "./historyMove.ts";

type Payload<T> = T extends unknown ? Omit<T, "id" | "sequence"> : never;
type Transport = Pick<Worker, "addEventListener" | "removeEventListener" | "postMessage">;
const worker = self as unknown as Transport;
const stop = { throwIfAborted() {} }; // Cancelling the owning request terminates this dedicated Worker.

function* output(root: ScenePageRoot) {
  for (const key of root.pageKeys()) yield* transferReplayPage(root.page(key)!, stop);
}

async function run(start: Extract<ReplayRequest, { kind: "start" }>) {
  const { id, plan } = start;
  let sequence = start.sequence;
  const send = (reply: Payload<ReplayReply>, transfers: Transferable[] = []) => {
    worker.postMessage({ ...reply, id, sequence } satisfies ReplayReply, transfers);
  };
  function wait<K extends ReplayRequest["kind"]>(kind: K) {
    return new Promise<Extract<ReplayRequest, { kind: K }>>((resolve, reject) => {
      const receive = ({ data }: MessageEvent<ReplayRequest>) => {
        worker.removeEventListener("message", receive);
        sequence++;
        if (data?.kind !== kind || data.id !== id || data.sequence !== sequence) {
          reject(new RangeError("Unexpected history Worker request"));
          return;
        }
        resolve(data as Extract<ReplayRequest, { kind: K }>);
      };
      worker.addEventListener("message", receive);
    });
  }
  async function* input(): AsyncIterable<ReplayGeometryFrame> {
    for (;;) {
      const next = wait("input");
      send({ kind: "input" });
      const { frame } = await next;
      if (!frame) return;
      yield frame;
    }
  }
  try {
    const { root, ...target } = await replayTransferredGeometry(plan, input(), stop);
    const pages = output(root);
    let pull = wait("pull");
    send({ kind: "result", result: { ...target, token: root.token, blockCount: root.blockCount } });
    for (;;) {
      await pull;
      const { value: frame, done } = pages.next();
      if (done) break;
      pull = wait("pull");
      const transfers = frame.kind === "page" ? [frame.states.buffer] : frame.kind === "entity" ? [frame.bytes.buffer] : [];
      send({ kind: "page", frame }, transfers);
    }
    send({ kind: "end" });
  } catch (error) {
    send({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  }
}

function begin({ data }: MessageEvent<ReplayRequest>) {
  worker.removeEventListener("message", begin);
  if (data?.kind === "start" && data.sequence === 0) void run(data);
}

worker.addEventListener("message", begin);
