import type { ReadPin } from "./agent/router/readBinding.ts";
import { toBase64 } from "./nativeBridge";
import type { FileSaveBoundary } from "./projectFiles";

type CheckClock = () => void;
const clocks = new WeakMap<AbortSignal, CheckClock[]>();

export function captureDeadline(at: number, message = "工作台工具调用已超时。") {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout>;
  function check() {
    if (Date.now() >= at) controller.abort(new DOMException(message, "TimeoutError"));
  }
  function dispose() { clearTimeout(timer); }
  function renew(next: number) {
    check();
    if (signal.aborted) return false;
    at = Math.max(at, next);
    dispose();
    timer = setTimeout(check, Math.max(0, at - Date.now()));
    return true;
  }
  clocks.set(signal, [check]);
  renew(at);
  return { signal, dispose, renew };
}

export function captureSignal(first?: AbortSignal, second?: AbortSignal) {
  if (!first || !second || first === second) return first ?? second;
  const signal = AbortSignal.any([first, second]);
  clocks.set(signal, [...(clocks.get(first) ?? []), ...(clocks.get(second) ?? [])]);
  return signal;
}

export function inheritCaptureDeadline(source: AbortSignal, signal?: AbortSignal) {
  const check = clocks.get(source);
  if (signal && check) clocks.set(signal, check);
}

export function captureStopped(signal?: AbortSignal) {
  if (!signal) return false;
  clocks.get(signal)?.forEach(check => check());
  return signal.aborted;
}

export function checkCapture(signal?: AbortSignal) {
  captureStopped(signal);
  signal?.throwIfAborted();
}

export function awaitCapture<T>(work: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(work);
  return new Promise<T>((resolve, reject) => {
    const finish = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      finish();
      reject(signal.reason);
    };
    if (captureStopped(signal)) abort();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(work).then(value => { finish(); resolve(value); }, error => { finish(); reject(error); });
  }).then(value => {
    checkCapture(signal);
    return value;
  });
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
  save: (claim: () => Promise<void>, begin: () => void) => Promise<object & SavedPng>;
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
    async save(claim, begin) {
      await verify();
      const data = ownedBytes();
      const downloaded = await save(data, {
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
