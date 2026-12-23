/// <reference path="./node-builtins.d.ts" />
import { lstat, open, mkdir, mkdtemp, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { platform } from "node:process";
import type { NewWorld } from "../../masterplan/src/manifest.ts";
import type { SiteFrame } from "../../masterplan/src/siteView.ts";
import { checkPath, type WorldSink } from "./sink.ts";
import { writeSiteWorld, type SiteWorldOptions } from "./siteWorld.ts";

/** Publish the confirmed Site frame to a new directory. */
export function exportSiteWorld(frame: SiteFrame, target: NewWorld, directory: string, options?: SiteWorldOptions) {
  return writeSiteWorld(frame, target, createDirectorySink(directory), options);
}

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
  async function destination(name: string) {
    if (finished) throw new Error("World directory sink is closed");
    checkPath(name);
    if (!temp) {
      await requireNewDirectory(target);
      await mkdir(dirname(target), { recursive: true });
      temp = await mkdtemp(target + ".tmp-");
    }
    const file = join(temp, name);
    await mkdir(dirname(file), { recursive: true });
    return file;
  }
  return {
    async file(name, bytes) {
      await writeFile(await destination(name), bytes, { flag: "wx" });
    },
    async openRegion(name) {
      const file = await open(await destination(name), "wx");
      return {
        async write(position, bytes) {
          let offset = 0;
          while (offset < bytes.length) {
            const {bytesWritten} = await file.write(bytes,offset,bytes.length-offset,position+offset);
            if (!bytesWritten) throw new Error("Short region write");
            offset += bytesWritten;
          }
        },
        close: () => file.close(),
      };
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
