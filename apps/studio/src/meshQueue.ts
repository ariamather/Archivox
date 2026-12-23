import {
  isMeshResultCurrent, measureMeshResultBytes,
  type JobKey, type MeshResult,
} from "../../../packages/core/src/renderProtocol.ts";
import type { MeshInput } from "./meshInput.ts";
import type { MeshWorkerRequest, MeshWorkerResponse } from "./mesh.worker.ts";

const PAGE_LIMIT = 32;
const BYTE_LIMIT = 32 * 1024 * 1024;

export interface MeshQueueOptions {
  snapshot(job: JobKey, queueWaitMs: number): MeshInput;
  /** Compare against the renderer's current state, including content and template generations. */
  isCurrent(job: JobKey): boolean;
  onReady(): void;
  onError(error: Error, job: JobKey): void;
  workerCount?: number;
  maxPages?: number;
  maxBytes?: number;
  createWorker?: () => Worker;
}

type Intent = { job: JobKey; priority: number; order: number; submitted: number };
type Active = { intent: Intent; inputBytes: number; outputBytes?: number; granted?: boolean };
type Slot = { worker?: Worker; active?: Active };

const stream = ({ kind, key, lod }: JobKey) => `${lod ? "lod" : kind}:${key}`;
// Each millisecond of waiting offsets one unit of camera distance.
const byPriority = (a: Intent, b: Intent) => (b.priority - b.submitted) - (a.priority - a.submitted) || a.order - b.order;
const clamp = (value: number, low: number, high: number) => Number.isNaN(value) ? low : Math.min(high, Math.max(low, Math.floor(value)));
const errorOf = (error: unknown) => error instanceof Error ? error : new Error(String(error));

function sameJob(expected: JobKey, actual: JobKey) {
  return expected.jobId === actual.jobId && expected.key === actual.key && expected.kind === actual.kind &&
    expected.epoch === actual.epoch && expected.contentId === actual.contentId && expected.templateVersion === actual.templateVersion &&
    isMeshResultCurrent(expected.token, actual);
}

/** Pending intents own no inputs. Credits span dispatch, transfer, the ready queue and the consumer lease. */
export class MeshQueue {
  readonly #options: MeshQueueOptions;
  readonly #slots: Slot[];
  readonly #maxPages: number;
  readonly #maxBytes: number;
  readonly #latest = new Map<string, JobKey>();
  readonly #pending = new Map<string, Intent>();
  readonly #credits = new Map<string, number>();
  readonly #ready = new Map<string, MeshResult>();
  readonly #taken = new Set<string>();
  #bytes = 0;
  #epoch?: number;
  #order = 0;
  #scheduled = false;
  #disposed = false;

  constructor(options: MeshQueueOptions) {
    this.#options = options;
    const workers = options.workerCount ?? Math.max(2, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1);
    this.#slots = Array.from({ length: clamp(workers, 2, 4) }, () => ({}));
    this.#maxPages = clamp(options.maxPages ?? PAGE_LIMIT, 1, PAGE_LIMIT);
    this.#maxBytes = clamp(options.maxBytes ?? BYTE_LIMIT, 1, BYTE_LIMIT);
  }

  get reservedPages(): number { return this.#credits.size; }
  get reservedBytes(): number { return this.#bytes; }

  submit(job: JobKey, priority: number): void {
    if (this.#disposed) return;
    this.#epoch ??= job.epoch;
    if (job.epoch !== this.#epoch) return;
    if (Number.isNaN(priority)) throw new RangeError("Invalid mesh priority");
    const key = stream(job);
    const previous = this.#latest.get(key);
    if (previous?.jobId === job.jobId) {
      const pending = this.#pending.get(key);
      if (pending && sameJob(previous, job)) pending.priority = priority;
      return;
    }
    if (this.#credits.has(job.jobId) || [...this.#pending.values()].some(intent => intent.job.jobId === job.jobId)) {
      throw new Error("Mesh job ID is already in use");
    }
    if (previous && this.#ready.delete(previous.jobId)) this.#forgetCredit(previous.jobId);
    this.#latest.set(key, job);
    this.#pending.set(key, { job, priority, order: ++this.#order, submitted: performance.now() });
    this.#schedule();
  }

  /** Use this again immediately before uploading and publishing a taken result. */
  isCurrent(job: JobKey): boolean {
    const expected = this.#latest.get(stream(job));
    return !this.#disposed && job.epoch === this.#epoch && expected !== undefined && sameJob(expected, job) && this.#options.isCurrent(job);
  }

  takeReady(): MeshResult | undefined {
    for (const [id, result] of this.#ready) {
      this.#ready.delete(id);
      if (this.isCurrent(result.job)) {
        this.#taken.add(id);
        return result;
      }
      this.#forgetCredit(id);
      this.#schedule();
    }
  }

  /** Release the result after upload/consumption, or after the consumer drops a stale result. */
  release(jobId: string): void {
    if (!this.#taken.delete(jobId)) return;
    this.#forgetCredit(jobId);
    this.#schedule();
  }

  cancel(jobId: string): void {
    for (const [key, job] of this.#latest) if (job.jobId === jobId) {
      this.#latest.delete(key);
      this.#pending.delete(key);
      break;
    }
    const slot = this.#slots.find(slot => slot.active?.intent.job.jobId === jobId);
    if (slot) this.#stop(slot);
    this.#ready.delete(jobId);
    this.#taken.delete(jobId);
    this.#forgetCredit(jobId);
    this.#schedule();
  }

  invalidate(epoch: number): void {
    if (this.#disposed || this.#epoch !== undefined && epoch <= this.#epoch) return;
    this.#epoch = epoch;
    this.#reset();
  }

  dispose(): void {
    this.#disposed = true;
    this.#reset();
    for (const slot of this.#slots) this.#stop(slot);
  }

  #reset() {
    for (const slot of this.#slots) if (slot.active) this.#stop(slot);
    this.#latest.clear();
    this.#pending.clear();
    this.#ready.clear();
    this.#taken.clear();
    this.#credits.clear();
    this.#bytes = 0;
  }

  #reserve(jobId: string, bytes: number) {
    this.#bytes += bytes - (this.#credits.get(jobId) ?? 0);
    this.#credits.set(jobId, bytes);
  }

  #forgetCredit(jobId: string) {
    this.#bytes -= this.#credits.get(jobId) ?? 0;
    this.#credits.delete(jobId);
  }

  #stop(slot: Slot) {
    if (slot.active) this.#forgetCredit(slot.active.intent.job.jobId);
    const worker = slot.worker;
    slot.worker = slot.active = undefined;
    worker?.terminate();
  }

  #fail(slot: Slot, error: Error) {
    const job = slot.active?.intent.job;
    this.#stop(slot);
    this.#schedule();
    if (job && this.isCurrent(job)) this.#options.onError(error, job);
  }

  #worker(slot: Slot): Worker {
    if (slot.worker) return slot.worker;
    const worker = this.#options.createWorker?.() ?? new Worker(new URL("./mesh.worker.ts", import.meta.url), { type: "module" });
    slot.worker = worker;
    worker.onmessage = (event: MessageEvent<MeshWorkerResponse>) => {
      if (slot.worker === worker) this.#receive(slot, event.data);
    };
    worker.onmessageerror = () => {
      if (slot.worker === worker) this.#fail(slot, new Error("Cannot deserialize mesh worker message"));
    };
    worker.onerror = event => {
      event.preventDefault();
      if (slot.worker === worker) this.#fail(slot, new Error(event.message || "Mesh worker exited"));
    };
    return worker;
  }

  #receive(slot: Slot, message: MeshWorkerResponse) {
    const active = slot.active;
    if (!active) return;
    const job = active.intent.job;
    if (!this.isCurrent(job)) {
      this.#stop(slot);
      this.#schedule();
      return;
    }
    if (!message?.job || !sameJob(job, message.job)) {
      this.#fail(slot, new Error("Mesh worker response does not match its job"));
      return;
    }
    if (message.type === "error") {
      this.#fail(slot, new Error(message.message));
      return;
    }
    if (message.type === "counted") {
      if (active.outputBytes !== undefined || !Number.isSafeInteger(message.bytes) || message.bytes < 0 ||
          active.inputBytes + message.bytes > this.#maxBytes) {
        this.#fail(slot, new Error("Mesh page exceeds its byte budget or returned an invalid byte count"));
        return;
      }
      active.outputBytes = message.bytes;
      this.#schedule();
      return;
    }
    const result = message.result;
    if (message.type !== "packed" || !active.granted || !result?.complete || !result.job || !sameJob(job, result.job) || result.jobId !== job.jobId ||
        result.chunkKey !== job.key || result.kind !== job.kind || !isMeshResultCurrent(job.token, result) ||
        result.byteLength !== active.outputBytes || !Array.isArray(result.batches) || measureMeshResultBytes(result) !== active.outputBytes ||
        result.batches.some(batch => batch.key !== job.key)) {
      this.#fail(slot, new Error("Mesh worker returned an invalid page or exceeded its grant"));
      return;
    }
    slot.active = undefined;
    this.#reserve(job.jobId, result.byteLength);
    this.#ready.set(job.jobId, result);
    this.#schedule();
    this.#options.onReady();
  }

  #grant(): boolean {
    const waiting = this.#slots.filter(({ active }) => active?.outputBytes !== undefined && !active.granted)
      .sort((a, b) => byPriority(a.active!.intent, b.active!.intent));
    for (const slot of waiting) {
      const active = slot.active!;
      const { job } = active.intent;
      if (!this.isCurrent(job)) { this.#stop(slot); continue; }
      const bytes = active.outputBytes!;
      const needsRoom = this.#bytes + bytes > this.#maxBytes;
      if (needsRoom) {
        // If only measured inputs are holding credit, free the others to let one large page finish.
        if (this.#ready.size || this.#taken.size || this.#slots.some(({ active }) =>
          active && (active.granted || active.outputBytes === undefined))) return false;
        for (const other of this.#slots) {
          if (other === slot || !other.active) continue;
          const { intent } = other.active;
          this.#stop(other);
          if (this.isCurrent(intent.job)) this.#pending.set(stream(intent.job), intent);
        }
      }
      active.granted = true;
      this.#reserve(job.jobId, active.inputBytes + bytes);
      try {
        slot.worker!.postMessage({ type: "pack", jobId: job.jobId } satisfies MeshWorkerRequest);
      } catch (error) {
        this.#fail(slot, errorOf(error));
      }
      if (needsRoom) return false;
    }
    return true;
  }

  #schedule() {
    if (this.#disposed || this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      if (!this.#disposed) this.#pump();
    });
  }

  #pump() {
    if (!this.#grant()) return;
    const pending = [...this.#pending.values()].sort(byPriority);
    for (const intent of pending) {
      const { job } = intent;
      if (this.#pending.get(stream(job)) !== intent) continue;
      if (!this.isCurrent(job)) { this.#pending.delete(stream(job)); continue; }
      if (this.#credits.size >= this.#maxPages || this.#bytes >= this.#maxBytes) break;
      if (this.#slots.some(slot => slot.active?.intent.job.key === job.key)) continue;
      const slot = this.#slots.find(slot => !slot.active);
      if (!slot) break;
      try {
        const input = this.#options.snapshot(job, performance.now() - intent.submitted);
        if (!sameJob(job, input.job) || !Number.isSafeInteger(input.byteLength) || input.byteLength < input.ids.byteLength + (input.special?.byteLength ?? 0) ||
            input.byteLength > this.#maxBytes) throw new Error("Mesh input does not match its job or exceeds its byte budget");
        if (!this.isCurrent(job)) continue;
        if (this.#bytes + input.byteLength > this.#maxBytes) break;
        this.#pending.delete(stream(job));
        this.#reserve(job.jobId, input.byteLength);
        slot.active = { intent, inputBytes: input.byteLength };
        const transfer = [input.ids.buffer];
        if (input.special) transfer.push(input.special.buffer);
        this.#worker(slot).postMessage({ type: "count", input } satisfies MeshWorkerRequest, transfer);
      } catch (error) {
        if (slot.active) this.#fail(slot, errorOf(error));
        else if (this.isCurrent(job)) {
          this.#pending.delete(stream(job));
          this.#options.onError(errorOf(error), job);
        }
      }
    }
  }
}
