import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { startNativeTestVite } from "./test-host.mjs";

async function useNativeTestLock(lease, run) {
  const locks = join(userInfo().homedir, ".cache", "voxel-studio-verify", "locks");
  await mkdir(locks, { recursive: true, mode: 0o700 });
  const lockDir = await lstat(locks);
  if (!lockDir.isDirectory() || (process.getuid && lockDir.uid !== process.getuid())) {
    throw new Error(`Invalid native test lock directory: ${locks}`);
  }
  if (process.platform !== "win32") await chmod(locks, 0o700);
  const metadata = join(locks, "native-5173-owner.json");
  const path = join(locks, "native-5173.sqlite");
  const lock = new DatabaseSync(path);
  try {
    let busy;
    try {
      // SQLite releases its OS lock when the owner exits, even after SIGKILL.
      // Keep the lock file in place so every process locks the same inode.
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (error.errcode !== 5) throw error;
      busy = error;
    }
    if (lease !== undefined) {
      if (!busy) throw new Error("Native test lease has no active parent lock");
      const owner = JSON.parse(await readFile(metadata, "utf8"));
      if (owner.pid !== process.ppid || owner.lease !== lease) throw new Error("Native test lease does not match the locking parent");
      return await run({ path, owner });
    }
    if (busy) {
      const current = await readFile(metadata, "utf8").catch(() => "");
      throw new Error(`Native test port 5173 is locked by another test ${current}`.trim(), { cause: busy });
    }
    const owner = { pid: process.pid, lease: randomUUID(),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() };
    await writeFile(metadata, JSON.stringify(owner), { mode: 0o600 });
    return await run({ path, owner });
  } finally {
    lock.close();
  }
}

export function withNativeTestLock(run) {
  return useNativeTestLock(undefined, run);
}

export function withNativeTestVite(config, run) {
  // Standalone entries hold the lock themselves. In a coordinated run the direct parent retains
  // the SQLite write lock through the last browser import and all runner-managed process cleanup.
  return useNativeTestLock(process.env.VOXEL_VERIFY_NATIVE_LEASE, async lock => {
    const probe = createServer();
    const listening = once(probe, "listening");
    probe.listen(5173, "127.0.0.1");
    try { await listening; }
    catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      throw new Error("Native test port 5173 is occupied by an external server", { cause: error });
    }
    const probeClosed = once(probe, "close");
    probe.close();
    await probeClosed;

    const server = await startNativeTestVite(config);
    try { return await run(server, lock); }
    finally { await server.close(); }
  });
}

export function requireNativeTestBinary(binary) {
  if (!binary || !isAbsolute(binary)) throw new Error("Pass the absolute Cargo dev executable path");
  return binary;
}

export async function spawnNativeTestApp(binary, dataDir) {
  requireNativeTestBinary(binary);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  const sha256 = hash.digest("hex");
  const appTmp = await mkdtemp(join(await realpath(tmpdir()), "voxel-native-app-"));
  const app = spawn(binary, [], {
    env: { ...process.env, TMPDIR: appTmp, TMP: appTmp, TEMP: appTmp, VOXEL_STUDIO_DATA_DIR: dataDir },
    stdio: "inherit",
  });
  const exited = once(app, "exit");
  const stopOnExit = () => app.kill("SIGKILL");
  process.once("exit", stopOnExit);
  const clearExitHandler = () => process.off("exit", stopOnExit);
  void exited.then(clearExitHandler, clearExitHandler);
  try {
    await once(app, "spawn");
  } catch (error) {
    await rm(appTmp, { recursive: true, force: true });
    throw error;
  }
  return { exited, launch: { binary: app.spawnfile, sha256, pid: app.pid, tmpDir: appTmp }, async close() {
    try {
      if (app.exitCode === null && app.signalCode === null) {
        app.kill("SIGTERM");
        const grace = new AbortController();
        try {
          await Promise.race([
            exited,
            delay(3_000, null, { signal: grace.signal, ref: false }).then(() => app.kill("SIGKILL")),
          ]);
        } finally {
          grace.abort();
        }
      }
      await exited;
    } finally {
      await rm(appTmp, { recursive: true, force: true });
    }
  } };
}
