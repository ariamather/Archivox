/// <reference path="./node-builtins.d.ts" />
import { lstat, mkdir, mkdtemp, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { platform } from "node:process";
import { checkPath, type WorldSink } from "./sink.ts";

async function requireNewDirectory(target: string) {
  try {
    await lstat(target);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`World destination already exists: ${target}`);
}

/** Publish a new world at path by renaming a completed sibling directory on the same filesystem. */
export function createDirectorySink(path: string): WorldSink {
  const target = resolve(path);
  let temp: string | undefined;
  let finished = false;
  return {
    async file(name, bytes) {
      if (finished) throw new Error("World directory sink is closed");
      checkPath(name);
      if (!temp) {
        await requireNewDirectory(target);
        await mkdir(dirname(target), { recursive: true });
        temp = await mkdtemp(target + ".tmp-");
      }
      const file = join(temp, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, bytes, { flag: "wx" });
    },
    async close() {
      if (!temp || finished) throw new Error("No pending world to publish");
      if (platform === "win32") {
        // Windows rename already refuses an existing directory.
        await requireNewDirectory(target);
        await rename(temp, target);
      } else {
        // POSIX rename may replace an empty directory. Reserve its name exclusively
        // so a competing mkdir or publisher wins or fails at the same boundary.
        await mkdir(target);
        try {
          await rename(temp, target);
        } catch (error) {
          try {
            await rmdir(target);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Publishing the world and removing its reservation failed", { cause: error });
          }
          throw error;
        }
      }
      temp = undefined;
      finished = true;
    },
    async abort() {
      finished = true;
      if (temp) await rm(temp, { recursive: true, force: true });
      temp = undefined;
    },
  };
}
