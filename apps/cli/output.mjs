import { link, mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/** Prepare a complete sibling artifact before claiming its destination. */
export async function publishDirectory(path, fill) {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temp = await mkdtemp(target + ".tmp-");
  try {
    await fill(temp);
    if (process.platform === "win32") return await rename(temp, target);
    await mkdir(target);
    try { await rename(temp, target); }
    catch (error) { await rmdir(target); throw error; }
  } finally { await rm(temp, { recursive: true, force: true }); }
}

export async function publishFile(path, write, { signal, beforePublish } = {}) {
  signal?.throwIfAborted();
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temp = await mkdtemp(target + ".tmp-");
  try {
    const file = join(temp, "output");
    const result = await write(file);
    await beforePublish?.();
    signal?.throwIfAborted();
    await link(file, target);
    return result;
  } finally { await rm(temp, { recursive: true, force: true }); }
}
