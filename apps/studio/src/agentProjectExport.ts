import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import type { FileReceipt } from "../../../packages/project-file/src/v6Project.ts";
import { DEFAULT_V6_FILE_LIMITS, WEB_V6_FILE_LIMITS } from "../../../packages/project-file/src/v6Container.ts";
import { getNativeBridge, type NativeBridge } from "./nativeBridge.ts";
import { studioFileName, type FileSaveBoundary } from "./projectFiles.ts";
import {
  deliverProjectRecordExport, journalProjectRecordExport, projectHistoryExportReason, projectOmissionWarnings,
  writeSavedProjectRecordExport, type ProjectExportIntent,
} from "./projectStore/projectExport.ts";
import type { ProjectHead } from "./projectStore/records.ts";
import { checkProjectLiveScope, type ProjectLiveScope } from "./projectStore/scope.ts";
import {
  downloadBrowserBlob, openNativeProjectSink, openWebCurrentProjectSink, openWebProjectSink, type ProjectSaveOptions,
} from "./projectStore/streams.ts";
import { matchesSavedHead, type ConfirmedProjectScene } from "./projectWriteSet.ts";

function exportIntent(args: Record<string, unknown>, head: ProjectHead, scope: ProjectLiveScope): ProjectExportIntent {
  if (args.mode === undefined || args.mode === "full") return { mode: "full" };
  if (args.mode !== "current") throw new TypeError("Invalid project export mode.");
  return { mode: "current", confirmOmissions(proof, signal) {
    signal?.throwIfAborted();
    checkProjectLiveScope(scope);
    return args.mode === "current" && proof.projectId === head.id &&
      proof.sourceRevision === head.generation && proof.refsDigest === head.refsDigest;
  } };
}

function resultMetadata(receipt: FileReceipt) {
  return {
    format: "voxelproj", mode: receipt.mode, revision: receipt.sourceRevision,
    bytes: Number(receipt.byteLength), sha256: receipt.sha256, omissions: receipt.omissions,
    warnings: projectOmissionWarnings(receipt.omissions),
  };
}

function agentSink(options: ProjectSaveOptions, boundary: FileSaveBoundary, scope: ProjectLiveScope,
  bridge: NativeBridge | undefined) {
  if (bridge) {
    if (!boundary.agent) throw new Error("The native Agent request is missing or expired.");
    return openNativeProjectSink({ ...options, boundary: { ...boundary, agent: boundary.agent } }, bridge);
  }
  if (typeof document === "undefined" || !document.body || typeof URL.createObjectURL !== "function") {
    throw editError("delivery_unavailable", "Project package delivery is unavailable. Omit download to measure the package.");
  }
  async function download(name: string, blob: Blob) {
    await boundary.prepare();
    downloadBrowserBlob(name, blob, () => {
      checkProjectLiveScope(scope);
      boundary.begin();
    });
  }
  return options.mode === "current"
    ? openWebCurrentProjectSink({ ...options, mode: "current" }, download)
    : openWebProjectSink(options, { pick: null, download });
}

export async function exportAgentProject(args: Record<string, unknown>, confirmed: ConfirmedProjectScene,
  readHistory: () => ConfirmedProjectScene | undefined, route: ProjectLiveScope, boundary?: FileSaveBoundary) {
  const selected = readHistory();
  if (!selected || selected.head.generation !== args.expectedRevision || selected.history !== confirmed.history ||
      !matchesSavedHead(selected.head, confirmed.head)) throw new Error("工程修订已改变。");
  const { head, history } = selected;
  const scope: ProjectLiveScope = { signal: route.signal, verifyCurrent() {
    route.verifyCurrent();
    const current = readHistory();
    if (current?.history !== history || !matchesSavedHead(current.head, head)) throw new Error("导出期间工程发生更改。");
  } };
  const intent = exportIntent(args, head, scope);
  const { mode } = intent;
  const bridge = getNativeBridge();
  const name = studioFileName("voxelproj", head.summary.title);
  const suggestedName = mode === "full" ? name : studioFileName("voxelproj", head.summary.title + "-current");
  try {
    if (args.download !== true) {
      const receipt = await writeSavedProjectRecordExport(head, scope, intent, {
        mode, maxBytes: (bridge ? DEFAULT_V6_FILE_LIMITS : WEB_V6_FILE_LIMITS).maxFileBytes,
        async write() {}, async finish() {}, async abort() {},
      });
      return { ...resultMetadata(receipt), suggestedName, delivery: "measured", downloaded: false };
    }
    if (!boundary) throw new Error("Project package delivery requires an authorized Agent file operation.");
    const delivery = bridge ? "native" : "download";
    const exported = await deliverProjectRecordExport(head, scope, intent, (_head, _mode, signal) =>
      agentSink({ mode, suggestedName: bridge ? suggestedName : name, signal }, boundary, scope, bridge));
    if (!exported) return {
      format: "voxelproj", mode, revision: head.generation, suggestedName, delivery, downloaded: false, status: "declined",
      warnings: ["No project package was generated."],
    };
    const result = resultMetadata(exported.receipt);
    await journalProjectRecordExport(head, exported).catch(() => {
      result.warnings.push("The file was delivered, but its local export log could not be saved.");
    });
    return { ...result, name: exported.name, delivery, downloaded: true };
  } catch (error) {
    const code = mode === "full" ? projectHistoryExportReason(error) : undefined;
    if (!code || !(error instanceof Error)) throw error;
    throw editError(code, error.message + ' To export only the checked-out state, explicitly request mode "current". Use a new opId for a download.');
  }
}
