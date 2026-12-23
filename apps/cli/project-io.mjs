import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, realpath, rm, rmdir, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { maxArchiveBytes } from "@voxel/project-file";
import { MAX_V6_FILE_BYTES, recordRef, sameRecordRef } from "@voxel/project-file/v6Records";

const partBytes = 512 * 1024;
const blockBytes = 4 * 1024;
const digestBytes = 32;
const sourceFlags = constants.O_RDONLY | constants.O_NONBLOCK;
const zipMagic = Buffer.from("504b0304", "hex");
const sha256Pattern = /^[0-9a-f]{64}$/u;
const blockDigest = bytes => createHash("sha256").update(bytes).digest();

function sameInode(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameFile(left, right) {
  return right.isFile() && sameInode(left, right) && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function checkRange(total, offset, length) {
  if (typeof offset !== "bigint" || offset < 0n || offset > total ||
      !Number.isSafeInteger(length) || length < 0 || BigInt(length) > total - offset) {
    throw new RangeError("Invalid project file read range");
  }
}

async function readExact(file, offset, length, signal) {
  const bytes = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    signal?.throwIfAborted();
    const size = Math.min(length - done, partBytes);
    const { bytesRead } = await file.read(bytes, done, size, Number(offset) + done);
    if (!bytesRead) throw new Error("Project source was truncated during read");
    done += bytesRead;
  }
  return bytes;
}

/** Bind reads to the original blocks and recheck the whole source for receipts and publication. */
export async function openNodeProjectSource(path, { signal } = {}) {
  signal?.throwIfAborted();
  const target = resolve(path);
  const file = await open(target, sourceFlags).catch(error => {
    signal?.throwIfAborted();
    throw error;
  });
  let initial;
  let baseline;
  let blockDigests;
  let closing;
  let invalid;
  let boundReceipt;

  function cancel() { void close().catch(() => {}); }
  function close() {
    signal?.removeEventListener("abort", cancel);
    return closing ??= file.close();
  }
  function checkValid() {
    signal?.throwIfAborted();
    if (invalid) throw invalid;
  }
  function checkOpen() {
    checkValid();
    if (closing) throw new Error("Project source is closed");
  }
  function checkHandle(handle) {
    if (handle === file) checkOpen();
    else checkValid();
  }
  function invalidate(cause, message = "Project source changed during use") {
    return invalid ??= new Error(message, { cause });
  }
  async function verifyMetadata(handle) {
    checkHandle(handle);
    const [opened, current] = await Promise.all([
      handle.stat({ bigint: true }), stat(target, { bigint: true }),
    ]).catch(error => {
      checkHandle(handle);
      throw invalidate(error, "Project source changed or is unavailable");
    });
    checkHandle(handle);
    if (!sameFile(initial, opened) || !sameFile(initial, current)) throw invalidate();
  }
  async function readBytes(handle, offset, length) {
    checkHandle(handle);
    const bytes = await readExact(handle, BigInt(offset), length, signal).catch(error => {
      checkHandle(handle);
      throw invalidate(error);
    });
    checkHandle(handle);
    return bytes;
  }
  async function scan(handle, digests) {
    const length = Number(initial.size);
    const digest = createHash("sha256");
    for (let offset = 0; offset < length; offset += partBytes) {
      const bytes = await readBytes(handle, offset, Math.min(partBytes, length - offset));
      digest.update(bytes);
      if (!digests) continue;
      // Each scan batch starts on a verification block boundary.
      for (let start = 0; start < bytes.length; start += blockBytes) {
        const digestOffset = ((offset + start) / blockBytes) * digestBytes;
        digests.set(blockDigest(bytes.subarray(start, start + blockBytes)), digestOffset);
      }
    }
    return digest.digest();
  }
  async function readBlocks(offset, length) {
    const bytes = Buffer.allocUnsafe(length);
    if (length === 0) return bytes;
    const total = Number(initial.size);
    const blockSize = blockDigests ? blockBytes : partBytes;
    const end = offset + length;
    for (let start = offset - offset % blockSize; start < end; start += blockSize) {
      const block = await readBytes(file, start, Math.min(blockSize, total - start));
      const digestOffset = (start / blockSize) * digestBytes;
      const expected = blockDigests?.subarray(digestOffset, digestOffset + digestBytes) ?? baseline;
      if (!blockDigest(block).equals(expected)) throw invalidate();
      const first = Math.max(start, offset);
      block.copy(bytes, first - offset, first - start, Math.min(block.length, end - start));
    }
    return bytes;
  }
  async function verifyContents(handle) {
    await verifyMetadata(handle);
    const current = await scan(handle);
    await verifyMetadata(handle);
    checkHandle(handle);
    if (!current.equals(baseline)) throw invalidate();
  }
  async function verifyUnchanged() {
    checkOpen();
    await verifyContents(file);
    checkOpen();
  }
  async function verifySnapshot() {
    checkValid();
    if (!closing) return verifyContents(file);
    await closing;
    checkValid();
    const snapshot = await open(target, sourceFlags).catch(error => {
      checkValid();
      throw invalidate(error, "Project source changed or is unavailable");
    });
    let verified = false;
    try {
      await verifyContents(snapshot);
      verified = true;
    } finally {
      await snapshot.close().catch(error => {
        signal?.throwIfAborted();
        if (verified) throw error;
      });
    }
    checkValid();
  }

  try {
    initial = await file.stat({ bigint: true });
    if (!initial.isFile()) throw new TypeError("Project source must be a regular file");
    if (initial.size < 0n || initial.size > MAX_V6_FILE_BYTES) throw new RangeError("Project source exceeds the 2 GiB limit");
    await verifyMetadata(file);
    if (initial.size > BigInt(maxArchiveBytes) && (await readBytes(file, 0, zipMagic.length)).equals(zipMagic)) {
      throw new RangeError("v5 ZIP file exceeds byte limit");
    }
    if (initial.size > BigInt(partBytes)) {
      blockDigests = new Uint8Array(Math.ceil(Number(initial.size) / blockBytes) * digestBytes);
    }
    baseline = await scan(file, blockDigests);
    await verifyMetadata(file);
    checkOpen();
    signal?.addEventListener("abort", cancel, { once: true });
    return Object.freeze({
      length: initial.size,
      async read(offset, length) {
        checkOpen();
        checkRange(initial.size, offset, length);
        await verifyMetadata(file);
        const bytes = await readBlocks(Number(offset), length);
        await verifyMetadata(file);
        checkOpen();
        return bytes;
      },
      async receipt() {
        await verifyUnchanged();
        checkOpen();
        return boundReceipt ??= Object.freeze({ byteLength: initial.size, sha256: baseline.toString("hex") });
      },
      verifyUnchanged,
      verifySnapshot,
      close,
    });
  } catch (error) {
    await close().catch(() => {});
    signal?.throwIfAborted();
    throw error;
  }
}

async function lookup(path) {
  return lstat(path, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
}

/** Stage newly encoded records on disk while borrowing the unchanged records of a verified pin. */
export async function withNodeProjectRecords(base, signal, use) {
  signal?.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), "voxel-project-records-"));
  let file;
  try {
    file = await open(join(directory, "records"), "wx+", 0o600);
    const rows = new Map();
    let end = 0;
    return await use({
      async intern(type, raw) {
        signal?.throwIfAborted();
        const header = recordRef(type, raw);
        if (rows.has(header.hash)) return header;
        let written = 0;
        while (written < raw.length) {
          signal?.throwIfAborted();
          const { bytesWritten } = await file.write(raw, written, raw.length - written, end + written);
          if (!bytesWritten) throw new Error("Project record staging write made no progress");
          written += bytesWritten;
        }
        rows.set(header.hash, { header, offset: BigInt(end) });
        end += written;
        return header;
      },
      async readRecord(ref) {
        const row = rows.get(ref.hash);
        if (!row && base) return base.readRecord(ref);
        if (!row) throw new Error("Missing staged project record " + ref.hash);
        if (!sameRecordRef(row.header, ref)) throw new Error("Project record reference changed");
        return readExact(file, row.offset, ref.rawBytes, signal);
      },
      async readRecordByHash(hash) {
        const row = rows.get(hash);
        if (!row && base) return base.readRecordByHash(hash);
        if (!row) throw new Error("Missing staged project record " + hash);
        return { header: row.header, raw: await readExact(file, row.offset, row.header.rawBytes, signal) };
      },
    });
  } finally {
    try { await file?.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

async function removeTemporary(dir, dirIdentity, temporary, fileIdentity) {
  const currentDir = await lookup(dir);
  if (!currentDir || !sameInode(dirIdentity, currentDir)) throw new Error("Project staging directory changed during use");
  const currentFile = await lookup(temporary);
  if (currentFile) {
    if (!sameInode(fileIdentity, currentFile)) throw new Error("Project staging file changed during use");
    await unlink(temporary);
  }
  await rmdir(dir);
}

/** A sibling staging file is synced, then claimed with one no-clobber hard link in either mode. */
export async function openNodeProjectSink(path, { mode, signal, source, expectedReceipt } = {}) {
  signal?.throwIfAborted();
  if (mode !== "full" && mode !== "current") throw new TypeError("Invalid project export mode");
  const verifySource = source?.verifyUnchanged.bind(source);
  const name = basename(path);
  if (!name.toLowerCase().endsWith(".voxelproj")) throw new TypeError("Expected a .voxelproj destination");
  const parentPath = dirname(resolve(path));
  await mkdir(parentPath, { recursive: true });
  const parent = await realpath(parentPath);
  const parentIdentity = await stat(parent, { bigint: true });
  const target = join(parent, name);
  const temporaryDir = await mkdtemp(join(parent, ".voxel-project-"));
  const dirIdentity = await lstat(temporaryDir, { bigint: true });
  const temporary = join(temporaryDir, "output");
  let file;
  let fileIdentity;
  try {
    signal?.throwIfAborted();
    file = await open(temporary, "wx", 0o600);
    fileIdentity = await file.stat({ bigint: true });
  } catch (error) {
    await file?.close().catch(() => {});
    await rmdir(temporaryDir).catch(() => {});
    throw error;
  }

  const digest = createHash("sha256");
  let offset = 0n;
  let receipt;
  let pending;
  let cleanup;

  function cancel() { void abort().catch(() => {}); }
  function abort() {
    signal?.removeEventListener("abort", cancel);
    cleanup ??= (async () => {
      await pending?.catch(() => {});
      try { await file.close(); }
      finally { await removeTemporary(temporaryDir, dirIdentity, temporary, fileIdentity); }
    })();
    return cleanup;
  }
  function checkActive() {
    signal?.throwIfAborted();
    if (cleanup || receipt) throw new Error("Project destination is closed");
  }
  async function run(operation) {
    checkActive();
    if (pending) throw new Error("A project file write is already in progress");
    pending = Promise.resolve().then(operation);
    try { await pending; }
    catch (error) {
      await abort().catch(() => {});
      throw error;
    } finally { pending = undefined; }
  }

  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) {
    await abort().catch(() => {});
    signal.throwIfAborted();
  }
  return Object.freeze({
    name,
    mode,
    maxBytes: MAX_V6_FILE_BYTES,
    get receipt() { return receipt; },
    write(bytes) {
      return run(async () => {
        checkActive();
        if (!(bytes instanceof Uint8Array)) throw new TypeError("Expected project stream bytes");
        if (offset + BigInt(bytes.length) > MAX_V6_FILE_BYTES) throw new RangeError("Project export exceeds the 2 GiB limit");
        for (let start = 0; start < bytes.length; start += partBytes) {
          const part = Buffer.from(bytes.subarray(start, start + partBytes));
          let done = 0;
          while (done < part.length) {
            checkActive();
            const { bytesWritten } = await file.write(part, done, part.length - done, Number(offset) + done);
            if (!bytesWritten) throw new Error("Project staging file write made no progress");
            done += bytesWritten;
          }
          digest.update(part);
          offset += BigInt(part.length);
        }
        checkActive();
      });
    },
    async finish() {
      await run(async () => {
        checkActive();
        await file.sync();
        const written = await file.stat({ bigint: true });
        await file.close();
        await verifySource?.();
        if (await realpath(parentPath) !== parent || !sameInode(parentIdentity, await stat(parent, { bigint: true }))) {
          throw new Error("Project destination directory changed before publication");
        }
        if (written.size !== offset || !sameFile(written, await lstat(temporary, { bigint: true }))) {
          throw new Error("Project staging file changed before publication");
        }
        checkActive();
        const finished = Object.freeze({ byteLength: offset, sha256: digest.digest("hex") });
        if (expectedReceipt && (expectedReceipt.byteLength !== finished.byteLength || expectedReceipt.sha256 !== finished.sha256)) {
          throw new Error("Recovered project bytes do not match the source receipt");
        }
        await link(temporary, target);
        receipt = finished;
      });
      await abort();
    },
    abort,
  });
}

/** These four fields bind reports to the encoded file and its decoded candidate identity. */
export function projectReportBinding(receipt, { candidateId, projectId, revision }) {
  if (typeof receipt?.sha256 !== "string" || receipt.sha256.length !== 64 || !sha256Pattern.test(receipt.sha256) ||
      typeof receipt.byteLength !== "bigint" || receipt.byteLength < 0n || receipt.byteLength > MAX_V6_FILE_BYTES ||
      typeof candidateId !== "string" || !candidateId || typeof projectId !== "string" || !projectId ||
      !Number.isSafeInteger(revision) || revision < 0) {
    throw new TypeError("Invalid project report binding");
  }
  return Object.freeze({ projectFileHash: receipt.sha256, candidateId, projectId, revision });
}

export function verifyProjectReportBinding(report, receipt, candidate) {
  const expected = projectReportBinding(receipt, candidate);
  if (!report || Object.entries(expected).some(([key, value]) => !Object.hasOwn(report, key) || report[key] !== value)) {
    throw new Error("Inspection report does not match candidate.voxelproj");
  }
  return expected;
}
