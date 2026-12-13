import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { test } from "node:test";
import { encodeProjectFile, entryLimits, maxArchiveBytes, maxInflatedBytes, measureProjectHistory,
  preflightProjectedProject, type PortableProject } from "../src/index.ts";

// Printable high-entropy block properties exercise ZIP admission independently of the
// history row and individual entry budgets. A fixed AES-CTR stream keeps the case reproducible.
function entropyRows(count: number) {
  const stream = createCipheriv("aes-128-ctr", Buffer.alloc(16), Buffer.alloc(16));
  const input = Buffer.alloc(1980);
  const alphabet = Array.from({ length: 94 }, (_, i) => String.fromCharCode(i + 33))
    .filter(c => !'=[],"\\'.includes(c)).join("");
  const table = Buffer.from(Array.from({ length: 256 }, (_, i) => alphabet.charCodeAt(i % alphabet.length)));
  return Array.from({ length: count }, (_, x) => {
    const chars = stream.update(input);
    for (let i = 0; i < chars.length; i++) chars[i] = table[chars[i]];
    return { x, y: 0, z: 0, state: "test:block[value=" + chars.toString("latin1") + "]" };
  });
}

test("projected codec rejects a real 128 MiB ZIP overage, then a 160 MiB inflated overage, while rows and entries fit", () => {
  const base = entropyRows(46_000);
  const asset = { id: "asset", title: "stone", width: 46_000, length: 1, blocks: base.slice(0, 18_000) };
  const p: PortableProject = {
    assets: [asset], sourceProjectId: "large", sourceRevision: 1, title: "large", size: { width: 46_000, length: 1, height: 1 },
    snapshot: { formatVersion: 1, cursor: 0, revision: 0, base, edits: [] },
    source: new Uint8Array(entryLimits["source.schem"]),
  };
  const history = measureProjectHistory(p.snapshot);
  assert.deepEqual(history.exceeded, []);
  function inflatedLower() {
    return history.historyBytes + Buffer.byteLength(JSON.stringify(p.assets)) + p.source!.length;
  }
  assert.ok(inflatedLower() > maxArchiveBytes);
  assert.ok(inflatedLower() < maxInflatedBytes - entryLimits["manifest.json"]);
  assert.throws(() => preflightProjectedProject(p, "current"), /128 MiB/);
  assert.throws(() => encodeProjectFile(p, "current"), /128 MiB/);
  asset.blocks = base.slice(0, 21_000);
  assert.ok(inflatedLower() > maxInflatedBytes);
  assert.throws(() => preflightProjectedProject(p, "full"), /160 MiB/);
  assert.throws(() => encodeProjectFile(p), /160 MiB/);
});

test("preflight reports the normalized assets entry size including multibyte block states", () => {
  const state = "test:block[value=" + "界".repeat(2000) + "]";
  const blocks = Array.from({ length: 11_200 }, (_, x) => ({ x, y: 0, z: 0, state }));
  const assets = [{ id: "asset", title: "asset", width: blocks.length, length: 1, blocks }];
  const project = { sourceProjectId: "test", sourceRevision: 0, title: "test", size: { width: 1, height: 1, length: 1 },
    snapshot: { formatVersion: 1 as const, cursor: 0, revision: 0, base: [], edits: [] }, assets };
  const bytes = Buffer.byteLength(JSON.stringify(assets));
  assert.ok(bytes > entryLimits["assets.json"]);
  assert.throws(() => preflightProjectedProject(project, "full"), {
    name: "ProjectArchiveBudgetError", metric: "assets.json bytes", value: bytes, limit: entryLimits["assets.json"],
  });
});
