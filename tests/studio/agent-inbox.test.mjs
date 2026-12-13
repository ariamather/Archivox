import assert from "node:assert/strict";
import test from "node:test";
import { buildPublishHost, isInboxTool, unreadRequestExcerpt, waitForInboxInput } from "../../apps/studio/src/agentInbox.ts";
import { inboxImageResult } from "../../apps/studio/src/agentInboxMedia.ts";
import { describeDomain } from "../../apps/relay/catalog.mjs";

const definitions = describeDomain({ domain: "inbox" }).items.filter(item => item.action !== "marks");

function waiting() {
  let context = { contextRevision: 1, live: true, finished: false };
  const listeners = new Set();
  return {
    listen: (after, timeoutMs, signal) => waitForInboxInput(after, timeoutMs, () => context, listener => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }, signal),
    update: next => { context = next; for (const listener of listeners) listener(); },
    active: () => listeners.size,
  };
}

test("the inbox wait distinguishes timeouts, fresh input, finish, idle, project change and cancellation", async () => {
  const state = waiting();
  assert.equal(await state.listen(0, 100), "changed");
  assert.equal(await state.listen(1, 5), "waiting");
  const next = state.listen(1, 100);
  state.update({ contextRevision: 2, live: true, finished: false });
  assert.equal(await next, "changed");
  const finished = state.listen(2, 100);
  state.update({ contextRevision: 3, live: false, finished: true });
  assert.equal(await finished, "finished");
  state.update({ contextRevision: 1, live: false, finished: false });
  assert.equal(await state.listen(1, 100), "idle");
  state.update({ contextRevision: 1, live: true, finished: false });
  const controller = new AbortController();
  const cancelled = state.listen(1, 100, controller.signal);
  controller.abort();
  assert.equal(await cancelled, "cancelled");
  const switched = state.listen(1, 100);
  state.update(undefined);
  assert.equal(await switched, "project_changed");
  assert.equal(state.active(), 0);
});

test("all five tools accept the official argument names and preserve ordered image metadata and binary data", async () => {
  assert(definitions.every(tool => isInboxTool("inbox." + tool.action)));
  const photos = [
    { id: "one", width: 2, height: 3, name: "one.png", blob: new Blob([Uint8Array.of(10, 20)], { type: "image/png" }) },
    { id: "two", width: 4, height: 6, name: "two.jpg", blob: new Blob([Uint8Array.of(30, 40)], { type: "image/jpeg" }) },
  ];
  const metadata = { id: "R", text: "look", referenceCells: 3, photoCount: 2 };
  assert.deepEqual(unreadRequestExcerpt(metadata), { id: "R", text: "look", photos: 2, markedCells: 3 });
  const result = await inboxImageResult(metadata, photos);
  assert.equal(result.requestId, "R");
  assert.deepEqual(result.photos.map(({ name, width, height }) => [name, width, height]),
    [["one.png", 2, 3], ["two.jpg", 4, 6]]);
  assert.deepEqual(result.images.map(({ mimeType, data }) => [mimeType, [...Buffer.from(data, "base64")]]),
    [["image/png", [10, 20]], ["image/jpeg", [30, 40]]]);
});

test("publication requires a configured same-origin gallery host", () => {
  assert.equal(buildPublishHost(), undefined);
  const host = { origin: "https://gallery.example", signedIn: () => true, openPublishDialog: () => {} };
  globalThis.window = { location: { origin: "https://studio.example" }, voxelStudioPublishHost: host };
  try {
    assert.equal(buildPublishHost(), undefined);
    globalThis.window.location.origin = host.origin;
    assert.equal(buildPublishHost(), host);
  } finally { delete globalThis.window; }
});
