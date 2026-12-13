type Scalar = string | number | boolean | null | undefined;
type Detail = Readonly<Record<string, Scalar>>;
type PerfEvent = Detail & { name: string; at: number };

export type PerfSceneToken = Readonly<{
  projectId: string;
  revision: number;
  generation: number;
  editId?: number;
  openId?: number;
}>;

type PerfData = {
  snapshot(): { events: PerfEvent[]; counters: Record<string, number> };
};

declare global {
  interface Window {
    __VS_PERF_DATA__?: PerfData;
  }
  var __VS_PERF__: boolean | undefined;
}

function createRecorder() {
  const events: PerfEvent[] = [];
  const counters: Record<string, number> = Object.create(null);
  const tokens = new WeakMap<object, PerfSceneToken>();
  let id = 0;

  function mark(name: string, detail?: Detail) {
    events.push({ ...detail, name, at: performance.now() });
  }

  if (typeof window !== "undefined") {
    window.__VS_PERF_DATA__ = {
      snapshot: () => ({ events: events.map(event => ({ ...event })), counters: { ...counters } }),
    };
  }

  return {
    mark,
    count(name: string, amount = 1, detail?: Detail) {
      counters[name] = (counters[name] ?? 0) + amount;
      if (detail) mark(name, { ...detail, amount });
    },
    nextId() {
      return ++id;
    },
    bind(source: object, token: PerfSceneToken) {
      const current = tokens.get(source);
      if (current?.projectId === token.projectId && current.revision === token.revision &&
          current.generation === token.generation && current.editId === token.editId && current.openId === token.openId) return;
      tokens.set(source, Object.freeze({ ...token }));
    },
    token(source: object) {
      return tokens.get(source);
    },
    checkpoint(checkpoint: string, detail?: Detail) {
      // Chromium reports aggregate V8 heap here. Typed-array views and GPU/worker memory need their own providers.
      const heap = (performance as Performance & {
        memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
      }).memory;
      mark("memoryCheckpoint", { ...detail, checkpoint,
        heapSource: heap ? "performance.memory" : "unavailable",
        jsHeapUsedBytes: heap?.usedJSHeapSize, jsHeapTotalBytes: heap?.totalJSHeapSize, jsHeapLimitBytes: heap?.jsHeapSizeLimit,
      });
    },
  };
}

export const perf = globalThis.__VS_PERF__ ||
  (typeof location !== "undefined" && `&${location.search.slice(1)}&`.includes("&perf=1&"))
  ? createRecorder() : undefined;
