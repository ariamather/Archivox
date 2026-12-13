import assert from "node:assert/strict";
import { test } from "node:test";
import fs, { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from "node:fs/promises";
import { mkdirSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { writeFlatWorld, createZipSink } from "../src/index.ts";
import { createDirectorySink } from "../src/node.ts";
import { readRegions } from "./readback.mjs";

const spec = { levelName: "Gallery", seed: 0n };
const block = { x: 4, y: 2, z: -10, state: "minecraft:diamond_block" };
const stamps = [{ id: "single", blocks: [block] }];
async function temp(t) {
  const parent = await mkdtemp(join(tmpdir(), "voxel-world-test-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  return parent;
}

test("directory export publishes once, keeps existing destinations and cleans failed exports", async t => {
  const parent = await temp(t);
  const path = join(parent, "Gallery");
  const bad = [{ id: "duplicate", blocks: [block, block] }];
  await assert.rejects(writeFlatWorld(spec, bad, createDirectorySink(path)), /Duplicate block/);
  assert.deepEqual(await readdir(parent), []);
  const published = await Promise.allSettled(Array.from({ length: 2 }, () =>
    writeFlatWorld(spec, stamps, createDirectorySink(path))));
  assert.equal(published.filter(p => p.status === "fulfilled").length, 1);
  assert.deepEqual(await readdir(parent), ["Gallery"]);
  const before = await readFile(join(path, "level.dat"));
  await assert.rejects(writeFlatWorld(spec, stamps, createDirectorySink(path)), /already exists/);
  assert.deepEqual(await readFile(join(path, "level.dat")), before);
  assert.deepEqual((await readdir(path)).sort(), ["index.json", "level.dat", "region", "requiredMods.json"]);
  assert.ok(readRegions(new Map([["region/r.0.0.mca", await readFile(join(path, "region/r.0.0.mca"))]])).has("0,0"));
});

test("directory sink only exposes complete files on close and aborts if target appears mid-export", async t => {
  const parent = await temp(t), path = join(parent, "Gallery");
  const sink = createDirectorySink(path);
  await sink.file("level.dat", new Uint8Array([1]));
  const [staged] = await readdir(parent);
  assert.match(staged, /^Gallery\.tmp-/);
  await mkdir(path);
  await writeFile(join(path, "unrelated"), "existing");
  await assert.rejects(sink.close(), /already exists/);
  await sink.abort();
  assert.deepEqual(await readdir(parent), ["Gallery"]);
  assert.equal(await readFile(join(path, "unrelated"), "utf8"), "existing");
});

test("an empty destination created at publication wins and keeps its original inode", async t => {
  const parent = await temp(t), target = join(parent, "Gallery");
  const sink = createDirectorySink(target);
  await sink.file("level.dat", new Uint8Array([1]));
  let inode;
  function competingPublisher(path) {
    if (path !== target || inode !== undefined) return;
    mkdirSync(path);
    inode = statSync(path, { bigint: true }).ino;
  }
  // Interleave a foreign mkdir at the actual committing filesystem call,
  // after any preceding path checks, for both POSIX and Windows publication.
  const nativeMkdir = fs.mkdir, nativeRename = fs.rename;
  t.mock.method(fs, "mkdir", (path, ...args) => {
    competingPublisher(path);
    return nativeMkdir(path, ...args);
  });
  t.mock.method(fs, "rename", (from, to) => {
    competingPublisher(to);
    return nativeRename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(sink.close());
    await sink.abort();
    assert.notEqual(inode, undefined);
    assert.equal(statSync(target, { bigint: true }).ino, inode);
    assert.deepEqual(await readdir(target), []);
    assert.deepEqual(await readdir(parent), ["Gallery"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("failed publication releases an owned empty destination", async t => {
  const parent = await temp(t), path = join(parent, "Gallery");
  const sink = createDirectorySink(path);
  await sink.file("level.dat", new Uint8Array([1]));
  const [stage] = await readdir(parent);
  await rm(join(parent, stage), { recursive: true });
  await assert.rejects(sink.close(), { code: "ENOENT" });
  await sink.abort();
  assert.deepEqual(await readdir(parent), []);
});

test("write failure retains its cause and any abort failure", async () => {
  const primary = new Error("disk full", { cause: new Error("ENOSPC") });
  const cleanup = new Error("cleanup failed");
  const sink = { file() { throw primary; }, abort() { throw cleanup; }, close() { assert.fail(); } };
  await assert.rejects(writeFlatWorld(spec, stamps, sink), err => {
    assert.ok(err instanceof AggregateError);
    assert.equal(err.cause, primary);
    assert.equal(err.errors[0].cause.message, "ENOSPC");
    assert.deepEqual(err.errors, [primary, cleanup]);
    return true;
  });
});

test("ZIP rejects duplicate entries before emitting bytes and retains the original payload", async () => {
  const parts = [];
  const sink = createZipSink("Gallery", bytes => { parts.push(bytes); });
  await sink.file("level.dat", new Uint8Array([1]));
  const emitted = parts.length;
  await assert.rejects(sink.file("level.dat", new Uint8Array([2])), /Duplicate world ZIP entry: level.dat/);
  assert.equal(parts.length, emitted);
  await sink.close();
  assert.deepEqual(unzipSync(Buffer.concat(parts))["Gallery/level.dat"], new Uint8Array([1]));
});

test("ZIP streams before close, honors async consumers and uses one portable root", async () => {
  const parts = [], ends = [];
  let pending = false;
  const zip = createZipSink("My Gallery", async (part, final) => {
    assert.equal(pending, false);
    pending = true;
    await new Promise(resolve => setImmediate(resolve));
    parts.push(part);
    ends.push(final);
    pending = false;
  });
  const seen = [];
  const index = await writeFlatWorld(spec, stamps, { ...zip, async file(path, bytes) {
    await zip.file(path, bytes);
    assert.ok(parts.length > 0 && !ends.includes(true));
    seen.push(path);
  } });
  assert.equal(ends.filter(Boolean).length, 1);
  assert.equal(ends.at(-1), true);
  const files = unzipSync(Buffer.concat(parts));
  assert.deepEqual(Object.keys(files).sort(), seen.map(name => "My Gallery/" + name).sort());
  assert.deepEqual(JSON.parse(new TextDecoder().decode(files["My Gallery/index.json"])), index);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(files["My Gallery/requiredMods.json"])), { namespaces: [] });
  readRegions(new Map([["region/r.0.0.mca", files["My Gallery/region/r.0.0.mca"]]]));
});

test("ZIP propagates failed stream writes and rejects unsafe paths", async t => {
  for (const name of ["", ".", "..", "../saves", "outer/inner", "C:\\tmp", "NUL"]) {
    assert.throws(() => createZipSink(name, () => {}));
  }
  const sink = createZipSink("Gallery", async () => { throw new Error("consumer failed"); });
  await assert.rejects(writeFlatWorld(spec, stamps, sink), /consumer failed/);
  const parent = await temp(t);
  for (const s of [createZipSink("Good", () => {}), createDirectorySink(join(parent, "Good"))]) {
    for (const name of ["../escape", "outer/../../escape", "/absolute", "C:/absolute", "bad\\path"]) {
      await assert.rejects(s.file(name, new Uint8Array()));
    }
    await s.abort();
  }
  assert.deepEqual(await readdir(parent), []);
});
