type CheckClock = () => void;
const clocks = new WeakMap<AbortSignal, CheckClock[]>();

export function createDeadline(at: number, message: string) {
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

export function combineDeadlineSignals(first?: AbortSignal, second?: AbortSignal) {
  if (!first || !second || first === second) return first ?? second;
  const signal = AbortSignal.any([first, second]);
  clocks.set(signal, [...(clocks.get(first) ?? []), ...(clocks.get(second) ?? [])]);
  return signal;
}

export function inheritDeadline(source: AbortSignal, signal?: AbortSignal) {
  const check = clocks.get(source);
  if (signal && check) clocks.set(signal, check);
}

export function deadlineStopped(signal?: AbortSignal) {
  if (!signal) return false;
  clocks.get(signal)?.forEach(check => check());
  return signal.aborted;
}

export function checkDeadline(signal?: AbortSignal) {
  deadlineStopped(signal);
  signal?.throwIfAborted();
}

export function awaitWithDeadline<T>(work: PromiseLike<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(work);
  return new Promise<T>((resolve, reject) => {
    const finish = () => signal.removeEventListener("abort", abort);
    const abort = () => {
      finish();
      reject(signal.reason);
    };
    if (deadlineStopped(signal)) abort();
    else signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(work).then(value => { finish(); resolve(value); }, error => { finish(); reject(error); });
  }).then(value => {
    checkDeadline(signal);
    return value;
  });
}
