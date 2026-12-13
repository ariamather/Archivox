import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MiB = 1024 * 1024;
const displayMiB = bytes => bytes === null ? null : Math.round(bytes * 10 / MiB) / 10;

async function workingSets(pids) {
  if (process.platform === "win32") {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Get-Process -Id ${pids.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.Id,$_.WorkingSet64 }`],
    { windowsHide: true, timeout: 4000 });
    return new Map(stdout.trim().split("\n").filter(Boolean).map(row => row.trim().split(/\s+/).map(Number)));
  }
  const { stdout } = await exec("ps", ["-o", "pid=,rss=", "-p", pids.join(",")], { timeout: 2000 });
  return new Map(stdout.trim().split("\n").filter(Boolean).map(row => {
    const [pid, kiB] = row.trim().split(/\s+/).map(Number);
    return [pid, kiB * 1024];
  }));
}

async function processMemory(session, extraPids) {
  const { processInfo } = await session.send("SystemInfo.getProcessInfo");
  const types = new Map(processInfo.map(({ id, type }) => [id, type]));
  for (const pid of extraPids) if (!types.has(pid)) types.set(pid, "desktop");
  const pids = [...types.keys()].filter(pid => Number.isSafeInteger(pid) && pid > 0);
  if (!pids.length) throw new Error("CDP returned no host process IDs");
  const rss = await workingSets(pids);
  const processes = pids.map(pid => ({ pid, type: types.get(pid), rssBytes: rss.get(pid) ?? null }));
  const available = processes.filter(({ rssBytes }) => rssBytes !== null);
  if (!available.length) throw new Error("The host process sampler found no RSS for the CDP process IDs");
  return { totalBytes: available.reduce((sum, { rssBytes }) => sum + rssBytes, 0), processes,
    partial: available.length !== processes.length };
}

async function pageHeap(session) {
  const { metrics } = await session.send("Performance.getMetrics");
  const used = metrics.find(({ name }) => name === "JSHeapUsedSize")?.value;
  if (!Number.isFinite(used)) throw new Error("CDP Performance omitted JSHeapUsedSize");
  return used;
}

async function workerHeap(session, targetId) {
  const { sessionId } = await session.send("Target.attachToTarget", { targetId, flatten: false });
  let listener;
  let timer;
  try {
    const reply = new Promise((resolve, reject) => {
      listener = event => {
        if (event.sessionId !== sessionId) return;
        const { id, result, error } = JSON.parse(event.message);
        if (id !== 1) return;
        if (error) reject(new Error(error.message));
        else resolve(result);
      };
      session.on("Target.receivedMessageFromTarget", listener);
      timer = setTimeout(() => reject(new Error("Dedicated worker ended or did not answer Runtime.getHeapUsage")), 250);
    });
    const [usage] = await Promise.all([reply, session.send("Target.sendMessageToTarget", {
      sessionId, message: JSON.stringify({ id: 1, method: "Runtime.getHeapUsage" }),
    })]);
    if (!Number.isFinite(usage?.usedSize)) throw new Error("CDP Runtime omitted the worker isolate used size");
    return { usedBytes: usage.usedSize, totalBytes: usage.totalSize ?? null, embedderHeapUsedBytes: usage.embedderHeapUsedSize ?? null,
      backingStorageBytes: usage.backingStorageSize ?? null };
  } finally {
    clearTimeout(timer);
    session.off("Target.receivedMessageFromTarget", listener);
    await session.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  }
}

export async function memoryProbe(browser, page, pids = [], { workers = false } = {}) {
  const intervalsMs = process.platform === "win32" ? 450 : 125;
  const [tab, host] = await Promise.allSettled([page.context().newCDPSession(page), browser.newBrowserCDPSession()]);
  const samples = [];
  const workerSessions = [];
  const workerSamples = [];
  const workerErrors = [];
  const workerJobs = new Set();
  let browserContextId;
  if (workers && tab.status === "fulfilled") {
    try { browserContextId = (await tab.value.send("Target.getTargetInfo")).targetInfo.browserContextId; }
    catch (error) { workerErrors.push(String(error)); }
  }
  const pendingWorkers = new Set();
  async function sampleWorkers(label, urls) {
    if (!workers || !urls.size || !browserContextId || host.status !== "fulfilled") return;
    const atMs = performance.now();
    try {
      const { targetInfos } = await host.value.send("Target.getTargets");
      const targets = targetInfos.filter(({ type, browserContextId: owner, url, targetId }) =>
        type === "worker" && owner === browserContextId && urls.has(url) && !pendingWorkers.has(targetId));
      await Promise.all(targets.map(async ({ targetId, url }) => {
        pendingWorkers.add(targetId);
        try { workerSamples.push({ label, atMs, targetId, url, ...await workerHeap(host.value, targetId) }); }
        catch (error) { workerSamples.push({ label, atMs, targetId, url, usedBytes: null, reason: String(error) }); }
        finally { pendingWorkers.delete(targetId); }
      }));
    } catch (error) { workerErrors.push(String(error)); }
  }
  const observeWorker = worker => {
    const url = worker.url();
    workerSessions.push({ url, observedAtMs: performance.now() });
    const job = sampleWorkers("workerCreated", new Set([url])).finally(() => workerJobs.delete(job));
    workerJobs.add(job);
  };
  page.on("worker", observeWorker);
  if (tab.status === "fulfilled") await tab.value.send("Performance.enable").catch(() => {});
  const observe = async (label, collectGarbage = false) => {
    const sample = { label, requestedAtMs: performance.now() };
    if (collectGarbage) {
      if (tab.status === "fulfilled") {
        try {
          await tab.value.send("HeapProfiler.collectGarbage");
          sample.gc = { performed: true, scope: "page V8 isolate" };
        } catch (error) { sample.gc = { performed: false, reason: String(error) }; }
      } else sample.gc = { performed: false, reason: String(tab.reason) };
    }
    sample.atMs = performance.now();
    const [heap, rss] = await Promise.allSettled([
      tab.status === "fulfilled" ? pageHeap(tab.value) : Promise.reject(tab.reason),
      host.status === "fulfilled" ? processMemory(host.value, pids) : Promise.reject(host.reason),
      sampleWorkers(label, new Set(page.workers().map(worker => worker.url()))),
    ]);
    sample.pageJsHeapBytes = heap.status === "fulfilled" ? heap.value : null;
    if (heap.status === "rejected") sample.pageJsHeapReason = String(heap.reason);
    sample.processRss = rss.status === "fulfilled" ? rss.value : null;
    if (rss.status === "rejected") sample.processRssReason = String(rss.reason);
    samples.push(sample);
    return sample;
  };

  let pending;
  let timer;
  return {
    async start() {
      await observe("start");
      timer = setInterval(() => {
        if (!pending) pending = observe("periodic").finally(() => { pending = undefined; });
      }, intervalsMs);
    },
    async checkpoint(name) {
      await observe(`${name}:before`);
      await observe(`${name}:after`, true);
    },
    async stop() {
      if (timer) {
        clearInterval(timer);
        await pending;
        await observe("end");
      }
      page.off("worker", observeWorker);
      await Promise.allSettled(workerJobs);
      await Promise.allSettled([tab.value?.detach(), host.value?.detach()]);
      const heap = samples.flatMap(sample => sample.pageJsHeapBytes === null ? [] : [sample.pageJsHeapBytes]);
      const rss = samples.flatMap(sample => sample.processRss === null ? [] : [sample.processRss.totalBytes]);
      const worker = workerSamples.flatMap(sample => sample.usedBytes === null ? [] : [sample.usedBytes]);
      const workerReason = !workers ? "Dedicated worker heap probing is disabled in the baseline round."
        : workerErrors[0] ?? (host.status === "rejected" ? String(host.reason) : !browserContextId ? "No page CDP browser-context identifier" :
          workerSessions.length ? "No worker survived long enough to return a dedicated isolate heap sample." : "No dedicated workers were observed.");
      return {
        samples, intervalMs: timer ? intervalsMs : null,
        pageJsHeap: { peakBytes: heap.length ? Math.max(...heap) : null, source: "CDP Performance.JSHeapUsedSize (page V8 isolate)",
          ...(heap.length ? {} : { reason: samples.find(sample => sample.pageJsHeapReason)?.pageJsHeapReason ?? "No samples" }) },
        workerJsHeap: { peakBytes: worker.length ? Math.max(...worker) : null,
          source: "CDP Runtime.getHeapUsage per dedicated worker V8 isolate. Peak is the largest sampled individual worker. Short-lived workers can escape sampling.",
          ...(worker.length ? {} : { reason: workerReason }), observedWorkers: workerSessions, samples: workerSamples },
        gpuMemory: { peakBytes: null, reason: "CDP and host RSS do not expose this page's GPU allocations; use the renderer geometry estimates separately." },
        gpuTime: { elapsedMs: null, reason: "No GPU timer queries are issued by the benchmark." },
        processRss: { peakBytes: rss.length ? Math.max(...rss) : null,
          source: "CDP browser process IDs and optional desktop process IDs, sampled by host ps or Get-Process. Shared resident pages can count in multiple processes.",
          ...(rss.length ? {} : { reason: samples.find(sample => sample.processRssReason)?.processRssReason ?? "No samples" }) },
        baseline: { peakJsMiB: displayMiB(heap.length ? Math.max(...heap) : null),
          peakCombinedWorkingSetMiB: displayMiB(rss.length ? Math.max(...rss) : null), processSamples: rss.length, heapSamples: heap.length,
          ...(rss.length ? {} : { processMeasurementError: samples.find(sample => sample.processRssReason)?.processRssReason ?? "No samples" }) },
      };
    },
  };
}
