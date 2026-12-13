type CaptureWaiter<Frame> = {
  read(frame: Frame): void;
  reject(reason: unknown): void;
};

/** Coalesces renderer notifications into one bounded task for all pending readers. */
export class RendererCaptureQueue<Frame> {
  private readonly lifetime = new AbortController();
  private readonly waiters = new Set<CaptureWaiter<Frame>>();
  private task?: number;

  constructor(private readonly advance: () => void) {}

  get waiting() { return this.waiters.size > 0; }

  request<T>(read: (frame: Frame) => T | PromiseLike<T>, signal?: AbortSignal): Promise<T> {
    const lifetime = this.lifetime.signal;
    const cancel = signal ? AbortSignal.any([signal, lifetime]) : lifetime;
    if (cancel.aborted) return Promise.reject(cancel.reason);
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.remove(waiter);
        cancel.removeEventListener("abort", abort);
      };
      const waiter: CaptureWaiter<Frame> = {
        read: frame => {
          try {
            Promise.resolve(read(frame)).then(value => { finish(); resolve(value); }, waiter.reject);
          } catch (reason) {
            waiter.reject(reason);
          }
        },
        reject: reason => { finish(); reject(reason); },
      };
      const abort = () => waiter.reject(cancel.reason);
      cancel.addEventListener("abort", abort, { once: true });
      this.waiters.add(waiter);
      this.schedule();
    });
  }

  schedule() {
    if (!this.waiting || this.task !== undefined) return;
    this.task = window.setTimeout(() => {
      this.task = undefined;
      try { this.advance(); }
      catch (reason) { this.reject(reason); }
    }, 0);
  }

  deliver(frame: Frame) {
    for (const waiter of [...this.waiters]) {
      if (this.remove(waiter)) waiter.read(frame);
    }
  }

  reject(reason: unknown) {
    for (const waiter of [...this.waiters]) waiter.reject(reason);
  }

  dispose() {
    this.lifetime.abort(new Error("The renderer is disposed"));
  }

  private remove(waiter: CaptureWaiter<Frame>) {
    const removed = this.waiters.delete(waiter);
    if (removed && !this.waiting) {
      window.clearTimeout(this.task);
      this.task = undefined;
    }
    return removed;
  }
}
