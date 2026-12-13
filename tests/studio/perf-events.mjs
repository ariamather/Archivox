import assert from "node:assert/strict";

export const timeout = Number(process.env.VS_PERF_TIMEOUT_MS ?? 120_000);
assert(Number.isFinite(timeout) && timeout > 0);

function assertTemplateFrame(geometry, templateCount) {
  if (templateCount === undefined) return;
  assert(geometry.templatesReady === true && geometry.templateCount === templateCount,
    `Geometry frame ${geometry.at} must contain all ${templateCount} resolved template appearances: ${JSON.stringify(geometry)}`);
}

function frameTime(geometry, startedAt) {
  const at = geometry.drawnAt ?? geometry.at;
  assert(Number.isFinite(at) && at >= startedAt && at <= geometry.at, "Geometry draw must fall within the matching input and event times");
  return at;
}

export async function snapshot(page) {
  const result = await page.evaluate(() => {
    const data = window.__VS_PERF_DATA__?.snapshot();
    if (!data) return null;
    const navigation = performance.getEntriesByType("navigation")[0];
    return { ...data, timeOriginMs: performance.timeOrigin, navigation: navigation?.toJSON() ?? null };
  });
  assert(result, "Studio performance recorder is unavailable. Build with Phase 0 instrumentation and enable ?perf=1 or __VS_PERF__.");
  return result;
}

// Runs in the page; only telemetered versions of the active viewport can satisfy it.
function observedOpen({ eventOffset, source, expected }) {
  const events = window.__VS_PERF_DATA__?.snapshot().events.slice(eventOffset);
  const start = events?.find(event => event.name === "openStart" && event.source === source);
  if (!start) return false;
  const ready = events.find(event => event.name === "openReady" && event.openId === start.openId);
  if (!ready) return false;
  if (expected && (ready.projectId !== expected.projectId || ready.revision !== expected.revision || ready.generation !== expected.generation)) return false;
  const geometry = events.find(event => event.name === "geometryFrame" && event.renderTarget === "viewport" && event.openId === start.openId &&
    event.projectId === ready.projectId && event.revision === ready.revision && event.generation === ready.generation && event.at >= start.at);
  return geometry && { start, ready, geometry };
}

async function waitForEvent(page, predicate, expectation) {
  try { return await page.waitForFunction(predicate, expectation, { timeout }); }
  catch (error) {
    const latest = await snapshot(page).then(data => data.events.slice(-20)).catch(() => []);
    throw new Error(`No matched performance event for ${JSON.stringify(expectation)}. Latest events: ${JSON.stringify(latest)}`, { cause: error });
  }
}

export async function openTiming(page, source, eventOffset = 0, expected, templateCount) {
  const handle = await waitForEvent(page, observedOpen, { eventOffset, source, expected });
  try {
    const { start, ready, geometry } = await handle.jsonValue();
    assertTemplateFrame(geometry, templateCount);
    const { projectId, revision, generation } = ready;
    assert(typeof projectId === "string" && Number.isInteger(revision) && Number.isInteger(generation));
    const firstFrameAtMs = frameTime(geometry, start.at);
    return { projectId, revision, generation, openId: start.openId, source, startAtMs: start.at, readyAtMs: ready.at,
      firstFrameAtMs, firstFrameMarkedAtMs: geometry.at, startToReadyMs: ready.at - start.at, startToFirstFrameMs: firstFrameAtMs - start.at };
  } finally { await handle.dispose(); }
}

export function coldTiming({ events }, opening) {
  const start = events.find(event => event.name === "coldStart");
  const ready = events.find(event => event.name === "coldReady" && event.projectId === opening.projectId &&
    event.revision === opening.revision && event.generation === opening.generation);
  assert(start && ready && start.at <= ready.at && start.at <= opening.firstFrameAtMs, "Missing matching cold startup events");
  return { startAtMs: start.at, readyAtMs: ready.at, firstFrameAtMs: opening.firstFrameAtMs, navigationToReadyMs: ready.at,
    navigationToFirstFrameMs: opening.firstFrameAtMs, startupToReadyMs: ready.at - start.at,
    startupToFirstFrameMs: opening.firstFrameAtMs - start.at };
}

export async function listenForEdit(page, selector) {
  await page.evaluate(selector => {
    const listener = event => {
      const target = event.target.closest?.(selector);
      if (!target) return;
      window.__VS_BENCH_CLICK__ = { at: performance.now(), eventAt: event.timeStamp, trusted: event.isTrusted, disabled: target.matches(":disabled") };
      window.removeEventListener("click", listener, true);
    };
    window.__VS_BENCH_CLICK__ = null;
    window.addEventListener("click", listener, true);
  }, selector);
}

function observedEdit({ projectId, revision, generation }) {
  const click = window.__VS_BENCH_CLICK__;
  const events = window.__VS_PERF_DATA__?.snapshot().events;
  if (!click || !events) return false;
  const matches = event => event.projectId === projectId && event.revision === revision && event.generation === generation && event.at >= click.at;
  const input = events.find(event => event.name === "input" && matches(event));
  if (!input) return false;
  const followsInput = (name, event) => event.name === name && event.editId === input.editId && matches(event) && event.at >= input.at;
  const feedback = events.find(event => followsInput("feedback", event));
  const geometry = events.find(event => followsInput("geometryFrame", event) && event.renderTarget === "viewport");
  const persisted = events.find(event => followsInput("persisted", event));
  return feedback && geometry && persisted && { click, input, feedback, persisted, geometry };
}

export async function editTiming(page, before, index, change, templateCount) {
  const { projectId, revision: baseRevision, generation: baseGeneration } = before;
  const expected = { projectId, revision: baseRevision + 1, generation: baseGeneration + 1 };
  const handle = await waitForEvent(page, observedEdit, expected);
  try {
    const { click, input, feedback, persisted, geometry } = await handle.jsonValue();
    assertTemplateFrame(geometry, templateCount);
    assert(click.trusted && !click.disabled, "Expected an enabled control clicked through real Playwright mouse input");
    assert(Number.isFinite(click.eventAt) && click.eventAt >= 0 && click.eventAt <= click.at, "Trusted click timestamp must use the page clock");
    assert.equal(input.baseRevision, baseRevision);
    assert.equal(input.baseGeneration, baseGeneration);
    assert(Number.isSafeInteger(input.editId));
    const geometryFrameAtMs = frameTime(geometry, input.at);
    return { index, ...expected, editId: input.editId, action: input.action, change, click, appInputAtMs: input.at,
      feedbackAtMs: feedback.at, geometryFrameAtMs, geometryMarkedAtMs: geometry.at, persistedAtMs: persisted.at,
      inputToFeedbackMs: feedback.at - click.eventAt, inputToGeometryMs: geometryFrameAtMs - click.eventAt,
      inputToPersistedMs: persisted.at - click.eventAt };
  } finally { await handle.dispose(); }
}

export function editSummary(samples) {
  const rank = (sorted, percentile) => sorted[Math.ceil(sorted.length * percentile) - 1] ?? null;
  const summary = {};
  for (const metric of ["inputToFeedbackMs", "inputToGeometryMs", "inputToPersistedMs"]) {
    const values = samples.map(sample => sample[metric]).sort((a, b) => a - b);
    summary[metric] = { n: values.length, p50: rank(values, 0.50), p95: rank(values, 0.95), p99: rank(values, 0.99) };
  }
  return summary;
}

export function geometryMemory(...snapshots) {
  const fields = {
    cpuGeometryBufferBytes: "CPU-side vertex/index typed-array capacities reported by the renderer.",
    cpuPreviousGeometryBufferBytes: "Capacity of the previous CPU geometry staging buffers.",
    cpuGeometryExchangeBufferBytes: "Sum of consecutive CPU geometry buffer capacities; estimated exchange size.",
    gpuGeometryBufferBytes: "Renderer-reported estimate of uploaded WebGL geometry buffer capacity. Excludes driver allocations, textures and framebuffers.",
  };
  const events = snapshots.flatMap(({ events }) => events.filter(event => event.renderTarget === "viewport"));
  return Object.fromEntries(Object.entries(fields).map(([field, source]) => {
    const values = events.flatMap(event => Number.isFinite(event[field]) ? [event[field]] : []);
    return [field, { peakBytes: values.length ? Math.max(...values) : null, source,
      ...(values.length ? {} : { reason: "No corresponding viewport estimate was available in this round." }) }];
  }));
}
