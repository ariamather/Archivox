import { compileNodeJob } from "../../../apps/cli/compiler.mjs";

async function production(request) {
  const baseline = process.memoryUsage.rss();
  let peak = baseline, observations = 1;
  const sample = () => {
    peak = Math.max(peak, process.memoryUsage.rss());
    observations++;
  };
  const sampler = setInterval(sample, 5);
  const start = performance.now();
  let outcome;
  try {
    const candidate = await compileNodeJob(request);
    outcome = { ms: performance.now() - start, candidate };
  } catch (error) {
    outcome = { ms: performance.now() - start, error: String(error) };
  } finally {
    clearInterval(sampler);
    sample();
  }
  return { ...outcome, memory: { scope: "Node host process including the compiler Worker thread",
    peakRssBytes: peak, baselineRssBytes: baseline, observations, sampleIntervalMs: 5 } };
}

process.on("message", async ({ request, cancel }) => {
  if (cancel) {
    const controller = new AbortController();
    const pending = compileNodeJob({ ...request, code: "for (;;) {}" }, controller.signal);
    setTimeout(() => controller.abort(new Error("acceptance cancellation")), 25);
    try {
      await pending;
      process.send({ error: "Cancelled construction resolved" });
    } catch (error) {
      process.send({ error: String(error) });
    }
  } else {
    process.send(await production(request));
  }
});
