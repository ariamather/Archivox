import { SceneHistory } from "../../packages/core/src/index.ts";
import { exportWorkflowState, historyToken } from "../../packages/core/src/historySteps.ts";
import {
  DEFAULT_V6_FILE_LIMITS, encodeProjectManifest, maxArchiveBytes, openProject, recordRef, V6_PROJECT_MANIFEST_TYPE, writeProject,
} from "../../packages/project-file/src/index.ts";
import { projectAssetsFromPortable, writeV6ProjectAssets } from "../../packages/project-file/src/v6ProjectAssets.ts";
import { readV6ProjectRoot } from "../../packages/project-file/src/v6ProjectHistory.ts";
import { MAX_V6_IO_BYTES } from "@voxel/project-file/v6Records";
import { openNodeProjectSink, openNodeProjectSource, withNodeProjectRecords } from "./project-io.mjs";

export const isRecipeMarker = marker => typeof marker === "string" && /^program-[0-9a-f]{64}$/u.test(marker);

export async function withStagedProject(base, signal, stage, use) {
  return withNodeProjectRecords(base, signal, async records => {
    const { manifest, cursorRecipeMarker = null } = await stage(records.intern);
    const manifestRef = recordRef(V6_PROJECT_MANIFEST_TYPE, encodeProjectManifest(manifest));
    return use(Object.freeze({ manifest, manifestRef, cursorRecipeMarker,
      readRecord: records.readRecord, readRecordByHash: records.readRecordByHash,
      // The scoped Node record store releases the lease after the borrower returns.
      release() {} }));
  });
}

export async function stageProjectManifest(project, history, intern, signal, hasRecipeMarker) {
  const { title, sourceRevision, sourceProjectId, size, sourceFormat, workflowMode } = project;
  const side = projectAssetsFromPortable(project, "full", signal);
  const refs = await writeV6ProjectAssets(side, intern, { signal, hasRecipeMarker });
  return { format: "VOXPROJ6", version: 6, mode: "full", origin: [0, 0, 0], expandable: false,
    title, sourceRevision, sourceProjectId, size, ...history, ...refs,
    ...(sourceFormat !== undefined && { sourceFormat }), ...(workflowMode !== undefined && { workflowMode }) };
}

export async function withNodeProject(path, { signal, checkReceipt } = {}, use) {
  const source = await openNodeProjectSource(path, { signal });
  let opened;
  try {
    // Let the bounded v5 reader reject oversize ZIP input before hashing it for a companion report.
    if (checkReceipt && source.length > BigInt(maxArchiveBytes)) {
      const magic = await source.read(0n, 4);
      if (magic.toString("hex") === "504b0304") opened = await openProject(source, DEFAULT_V6_FILE_LIMITS, signal);
    }
    if (!checkReceipt) opened = await openProject(source, DEFAULT_V6_FILE_LIMITS, signal);
    const receipt = await source.receipt();
    checkReceipt?.(receipt);
    opened ??= await openProject(source, DEFAULT_V6_FILE_LIMITS, signal);
    await source.verifyUnchanged();
    return await use(opened, source, receipt);
  } finally {
    try { if (opened?.version === 6) await opened.release(); }
    finally { await source.close(); }
  }
}

export function projectDetails(opened) {
  const { sourceProjectId, sourceRevision, title, size } = opened.version === 6 ? opened.manifest : opened.project;
  return { sourceProjectId, sourceRevision, title, size };
}

export function projectCursorMarker(opened) {
  if (opened.version === 6) return opened.history.current.entry?.marker;
  const { cursor, entryMeta } = opened.project.snapshot;
  return entryMeta?.find(entry => entry.at === cursor - 1)?.meta.marker;
}

export async function readProjectCursorRoot(opened, signal) {
  const { manifest, readRecord } = opened;
  return readV6ProjectRoot(manifest.currentRoot, manifest.size, readRecord, historyToken(manifest.sourceProjectId, manifest), { signal });
}

export function projectRootBlocks(root) {
  return Array.from(root.blockValues()).sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z);
}

export async function readProjectScene(opened, signal, root) {
  if (opened.version === 5) {
    const history = SceneHistory.fromSnapshot(opened.project.snapshot);
    return { blocks: history.blocks(), scene: history.workflowState() };
  }
  return { blocks: projectRootBlocks(root ?? await readProjectCursorRoot(opened, signal)),
    scene: exportWorkflowState(opened.history.current.workflow) };
}

export function requireWritableProject(opened) {
  if (opened.readonlyReason) throw new Error(`Cannot rewrite read-only project: ${opened.readonlyReason}. Use recover-project to copy the original.`);
}

export async function withPortableProjectPin(project, signal, use) {
  const { writePortableHistory } = await import("../../packages/project-file/src/v6PortableHistory.ts");
  return withStagedProject(undefined, signal, async intern => {
    const { history, hasRecipeMarker } = await writePortableHistory(project, intern, signal);
    let last = -1, cursorRecipeMarker = null;
    for (const { at, meta } of project.snapshot.entryMeta ?? []) {
      if (at > last && at < history.cursor && isRecipeMarker(meta.marker)) {
        last = at;
        cursorRecipeMarker = meta.marker;
      }
    }
    const manifest = await stageProjectManifest(project, history, intern, signal, hasRecipeMarker);
    return { manifest, cursorRecipeMarker };
  }, use);
}

export async function writeNodeProject(path, pin, { mode = "full", source, signal } = {}) {
  const sink = await openNodeProjectSink(path, { mode, source, signal });
  const receipt = await writeProject(pin, mode, sink, signal);
  if (sink.receipt?.sha256 !== receipt.sha256 || sink.receipt.byteLength !== receipt.byteLength) {
    throw new Error("Project writer receipt does not match the published file");
  }
  return receipt;
}

export async function rewriteNodeProject(path, opened, options) {
  requireWritableProject(opened);
  if (opened.version === 6) return writeNodeProject(path, opened, options);
  if (opened.warnOnFirstV6Save) options.warn?.("Saving this v5 project as v6. Older clients cannot open the new file.");
  return withPortableProjectPin(opened.project, options.signal, pin => writeNodeProject(path, pin, options));
}

export async function recoverNodeProject(path, original, source, receipt, signal) {
  const sink = await openNodeProjectSink(path, { mode: "full", signal, source, expectedReceipt: receipt });
  try {
    for (let offset = 0n; offset < original.length; offset += BigInt(MAX_V6_IO_BYTES)) {
      const length = Math.min(MAX_V6_IO_BYTES, Number(original.length - offset));
      await sink.write(await original.read(offset, length));
    }
    await sink.finish();
    return sink.receipt;
  } finally { await sink.abort(); }
}
