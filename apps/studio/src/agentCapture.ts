import type { ReadPin } from "./agent/router/readBinding.ts";
import { awaitWithDeadline as awaitCapture, checkDeadline as checkCapture, createDeadline } from "./abortDeadline.ts";
import { toBase64 } from "./nativeBridge";
import type { AgentFileSave, FileSaveBoundary } from "./projectFiles";

export { awaitCapture, checkCapture };
export {
  combineDeadlineSignals as captureSignal, deadlineStopped as captureStopped, inheritDeadline as inheritCaptureDeadline,
} from "./abortDeadline.ts";

export function captureDeadline(at: number, message = "工作台工具调用已超时。") {
  return createDeadline(at, message);
}

class DetachedCaptureQueue {
  private readonly waiting = new Set<() => void>();
  private active = false;

  run<T>(signal: AbortSignal | undefined, capture: () => Promise<T>): Promise<T> {
    checkCapture(signal);
    return new Promise((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", abort);
        Promise.resolve().then(() => {
          checkCapture(signal);
          return capture();
        }).finally(() => {
          this.active = false;
          this.advance();
        }).then(resolve, reject);
      };
      const abort = () => {
        this.waiting.delete(start);
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.add(start);
      this.advance();
    });
  }

  private advance() {
    if (this.active) return;
    const next = this.waiting.values().next().value;
    if (!next) return;
    this.waiting.delete(next);
    this.active = true;
    next();
  }
}

export const detachedCaptures = new DetachedCaptureQueue();

export type CaptureGuard = {
  pin?: ReadPin;
  saveCheck?: () => Promise<void>;
  signal?: AbortSignal;
  verify?: () => void | Promise<void>;
  verifyNow?: () => void;
};

function verifyCaptureNow({ signal, verifyNow }: CaptureGuard) {
  checkCapture(signal);
  verifyNow?.();
}

export async function verifyCapture(guard: CaptureGuard) {
  const { signal, verify } = guard;
  verifyCaptureNow(guard);
  await awaitCapture(Promise.resolve(verify?.()), signal);
  verifyCaptureNow(guard);
}

type PngImage = { image: { mimeType: "image/png"; data: string } };
type SavedPng = { filename: string; downloaded: boolean };
export type PreparedPng = {
  verify: () => Promise<void>;
  read: () => Promise<object & PngImage>;
  save: (claim: () => Promise<void>, begin: () => void, agent?: AgentFileSave) => Promise<object & SavedPng>;
  release: () => void;
};
type SavePng = (bytes: Uint8Array, boundary: FileSaveBoundary) => Promise<boolean>;

const maxPngBytes = 24 * 1024 * 1024;

export async function preparePng(blob: Blob, guard: CaptureGuard, metadata: object, filename: string,
  save: SavePng): Promise<PreparedPng> {
  const { signal } = guard;
  checkCapture(signal);
  if (blob.type !== "image/png") throw new Error("PNG 编码失败。");
  if (blob.size > maxPngBytes) throw new Error("PNG 超过 24 MiB，请缩小取景分辨率。");
  const buffer = await awaitCapture(blob.arrayBuffer(), signal);
  return preparedPng(new Uint8Array(buffer), guard, metadata, filename, save);
}

function preparedPng(initial: Uint8Array, guard: CaptureGuard, metadata: object, filename: string,
  save: SavePng): PreparedPng {
  let bytes: Uint8Array | undefined = initial;
  const { signal } = guard;
  function release() {
    bytes = undefined;
    signal?.removeEventListener("abort", release);
  }
  signal?.addEventListener("abort", release, { once: true });
  const verify = () => verifyCapture(guard);
  function ownedBytes() {
    checkCapture(signal);
    if (!bytes) throw new Error("建筑视图已释放。");
    return bytes;
  }
  return {
    verify,
    async read() {
      await verify();
      return { ...metadata, image: { mimeType: "image/png", data: toBase64(ownedBytes()) } };
    },
    async save(claim, begin, agent) {
      await verify();
      const data = ownedBytes();
      const downloaded = await save(data, {
        agent,
        async prepare() {
          await verify();
          await guard.saveCheck?.();
          await claim();
          await guard.saveCheck?.();
          await verify();
        },
        begin() {
          verifyCaptureNow(guard);
          begin();
        },
      });
      return { ...metadata, filename, downloaded };
    },
    release,
  };
}

export async function readPng(prepared: PreparedPng) {
  try { return await prepared.read(); }
  finally { prepared.release(); }
}
