import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { programLimits } from "../../../packages/workflow-kernel/src/agentProgramsModel.ts";

const execute = promisify(execFile);
const nodeHost = new URL("./node-host.mjs", import.meta.url);

async function withNodeHost(action) {
  const child = fork(nodeHost, { serialization: "advanced", stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const exited = once(child, "exit");
  try {
    return await action(async message => {
      const response = once(child, "message");
      const raced = Promise.race([response, exited.then(([code]) => { throw Error(`CLI host exited: ${code}`); })]);
      child.send(message);
      const [reply] = await raced;
      return reply;
    });
  } finally {
    child.kill();
    await exited;
  }
}

export async function measureNode(request, cold, warm, record) {
  for (let i = 0; i < cold; i++) {
    await withNodeHost(async run => {
      record("cold", await run({ request }));
      if (i === cold - 1) for (let j = 0; j < warm; j++) record("warm", await run({ request }));
    });
  }
}

export function cancelNode(request) {
  return withNodeHost(async run => ({
    cancelled: await run({ request, cancel: true }),
    recovered: await run({ request }),
  }));
}

async function chromeRss(cdp) {
  const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
  const processes = processInfo.filter(({ type }) => type === "browser" || type === "renderer");
  const ids = processes.map(({ id }) => id);
  const { stdout } = await execute("ps", ["-o", "pid=", "-o", "rss=", "-p", ids.join(",")]);
  const rss = new Map(stdout.trim().split(/\n/u).map(row => row.trim().split(/\s+/u).map(Number)));
  const sum = type => processes.filter(p => p.type === type).reduce((bytes, { id }) => bytes + (rss.get(id) ?? 0) * 1024, 0);
  return { browserRssBytes: sum("browser"), renderersRssBytes: sum("renderer"), pids: processes.filter(p => rss.has(p.id)) };
}

async function measureChromeJob(page, cdp, request) {
  const baseline = await chromeRss(cdp);
  let peak = baseline, observations = 1, stop = false;
  const interval = 15;
  const monitor = (async () => {
    while (!stop) {
      await new Promise(resolve => setTimeout(resolve, interval));
      if (stop) break;
      const sample = await chromeRss(cdp);
      observations++;
      if (sample.browserRssBytes + sample.renderersRssBytes > peak.browserRssBytes + peak.renderersRssBytes) peak = sample;
    }
  })();
  let outcome;
  try { outcome = await page.evaluate(request => window.wonders.production(request), request); }
  finally {
    stop = true;
    await monitor;
  }
  const after = await chromeRss(cdp);
  observations++;
  if (after.browserRssBytes + after.renderersRssBytes > peak.browserRssBytes + peak.renderersRssBytes) peak = after;
  return { ...outcome, memory: { scope: "Private Chrome browser and all renderer processes, including the dedicated Web Worker",
    baselineRssBytes: baseline.browserRssBytes + baseline.renderersRssBytes, peakRssBytes: peak.browserRssBytes + peak.renderersRssBytes,
    baseline, peak, observations, sampleIntervalMs: interval } };
}

export async function openWonderPage(browser, url, moduleUrl) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.route(url, route => route.fulfill({ contentType: "text/html", body: "<title>Wave 2 wonders acceptance</title>" }));
    await page.goto(url);
    await page.evaluate(async moduleUrl => { window.wonders = await import(moduleUrl); }, moduleUrl);
    return { context, page };
  } catch (error) {
    await context.close();
    throw error;
  }
}

export async function measureChrome(browser, cdp, url, moduleUrl, request, cold, warm, record) {
  for (let i = 0; i < cold; i++) {
    const { context, page } = await openWonderPage(browser, url, moduleUrl);
    try {
      record("cold", await measureChromeJob(page, cdp, request));
      if (i === cold - 1) for (let j = 0; j < warm; j++) record("warm", await measureChromeJob(page, cdp, request));
    } finally {
      await context.close();
    }
  }
}

export async function diagnosticsNode(requests) {
  const worker = new Worker(new URL("./diagnostic-worker.mjs", import.meta.url), { workerData: { requests } });
  let timer;
  try {
    const result = await Promise.race([once(worker, "message"), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Diagnostic Node Worker timed out")), 15_000);
    })]);
    return result[0];
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}

export function timing(runs) {
  const sorted = runs.filter(run => !run.error).map(run => run.ms).sort((a, b) => a - b);
  const rank = value => sorted.length ? sorted[Math.ceil(sorted.length * value) - 1] : null;
  const maximumRssIncreaseBytes = runs.length ? Math.max(...runs.map(({ memory }) => memory.peakRssBytes - memory.baselineRssBytes)) : null;
  return { runs, p50: rank(0.5), p95: rank(0.95), maximumRssIncreaseBytes, failures: runs.filter(run => run.error).length,
    timeouts: runs.filter(run => /timed out/i.test(run.error ?? "") || run.ms > programLimits.timeoutMs).length };
}
