import { isNonBlankText } from "../../../packages/core/src/workflowGeometry.ts";
import { workflowInstanceFor } from "../../../packages/core/src/workflowGraph.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";
import { ProgramUploads, readUploadId } from "./agentProgramsUpload.ts";
import { runProgramUploadWorker } from "./agentProgramsWorker.ts";
import { type EditGuards } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { agentLibrary, runAgentOperation, windowKey } from "./agentOperations.ts";
import { prepareProgramEdit, type EditHost } from "./agentEditCandidates.ts";
import { workflowDigest } from "./workflowRunState.ts";
import { readScopedProgramOptions, type ScopedProgramOptions } from "../../../packages/project-file/src/programRecipe.ts";
import { runWorkflowCandidateWithDiagnostics } from "./agentProgramsV2.ts";
import { standaloneDelta, standaloneRequest, strictProgramDelta, type ProgramSnapshot, type WorkflowProgramTarget } from "./standaloneProgram.ts";

export type AgentProgramHost = EditHost & { signal?: AbortSignal };

const stores = new WeakMap<object, ProgramUploads>();
function uploads() {
  const library = agentLibrary();
  let store = stores.get(library);
  if (!store) stores.set(library, store = new ProgramUploads());
  return store;
}

function text(value: unknown, name: string, max: number) {
  if (!isNonBlankText(value, max)) throw new TypeError(`${name} must be a string of at most ${max} characters.`);
  return value;
}

function uint(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER) {
  if (!integerInRange(value, 0, max)) throw new RangeError(`Invalid ${name}.`);
  return value + 0;
}

export async function runAgentProgram(code: string, seed: number, snapshot: ProgramSnapshot,
  options: ScopedProgramOptions, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { request, catalogHash } = await standaloneRequest(snapshot, code, seed, options);
  const { candidate, diagnostics } = await runWorkflowCandidateWithDiagnostics(request, signal);
  const delta = await standaloneDelta(request, snapshot.history, candidate, diagnostics.writes);
  signal?.throwIfAborted();
  return { delta, catalogHash };
}

type ProgramInput = { opId: string; guards: EditGuards; label: string; code: string; seed?: number;
  autoConnect?: boolean; allowOverwriteUnowned?: boolean; materials?: Readonly<Record<string, string>>;
  macro?: unknown; guideId?: string; workflowTarget?: WorkflowProgramTarget };
type ImportInput = { opId: string; guards: EditGuards; label: string; uploadId: string; mode?: "merge" | "replace" };

function programTarget(value: unknown): WorkflowProgramTarget | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "partId" && key !== "guideId")) {
    throw new TypeError("workflowTarget requires partId and guideId.");
  }
  const { partId, guideId } = value as Record<string, unknown>;
  return { partId: text(partId, "workflowTarget.partId", 256), guideId: text(guideId, "workflowTarget.guideId", 256) };
}

export function prepareAgentProgram(host: AgentProgramHost, input: ProgramInput) {
  input = structuredClone(input);
  const label = text(input.label, "label", 100);
  const code = text(input.code, "code", programLimits.maxSourceCharacters);
  const seed = input.seed === undefined ? 42 : uint(input.seed, "seed", 0xffffffff);
  const { macro, guideId, materials, autoConnect, allowOverwriteUnowned } = input;
  const options = readScopedProgramOptions({ macro, guideId, materials, autoConnect, allowOverwriteUnowned });
  const target = programTarget(input.workflowTarget);
  const args = { label, code, seed, ...options, ...(target && { workflowTarget: target }) };
  return prepareProgramEdit(host, { opId: input.opId, guards: input.guards, kind: "program", args }, async (_build, snapshot) => {
    const strict = snapshot.head.summary.workflowMode === "strict_replication";
    if (target) {
      if (!strict) throw new Error("workflowTarget requires a strict exterior workflow.");
      if (options.macro || options.materials !== undefined || options.allowOverwriteUnowned) {
        throw new Error("A workflow target uses its approved guide, palette, and write permissions.");
      }
      const source = { code, seed, autoConnect: options.autoConnect, target };
      const { delta, nodeId } = await strictProgramDelta(snapshot, source, host.caller ?? "mcp", host.signal);
      return { code, seed, label, delta, strict: { source, nodeId }, sourceDigest: await workflowDigest(source) };
    }
    const run = snapshot.workflow?.run;
    if (strict && run) {
      const type = run.currentInstance && workflowInstanceFor(run.graph, run.currentInstance).typeId;
      if (!type || !["reference", "brief", "palette", "layout"].includes(type)) {
        throw new Error("Read workflow.get for the current node. A strict exterior build preview requires workflowTarget.");
      }
    }
    const { delta, catalogHash } = await runAgentProgram(code, seed, snapshot, options, host.signal);
    return { code, seed, label, delta, recipe: { source: "program", engine: "scoped_v2", options, catalogHash },
      sourceDigest: await workflowDigest([code, seed, options, catalogHash]) };
  });
}

export function prepareAgentImport(host: AgentProgramHost, input: ImportInput) {
  const label = text(input.label, "label", 100);
  const uploadId = readUploadId(input.uploadId);
  const mode = input.mode ?? "merge";
  if (mode !== "merge" && mode !== "replace") throw new Error("Choose merge or replace.");
  return prepareProgramEdit(host, { opId: input.opId, guards: input.guards, kind: "import", args: { label, uploadId, mode } }, async build => {
    const upload = uploads().complete(windowKey(host), host.projectId, uploadId);
    const delta = await runProgramUploadWorker(upload.data, mode, build, host.signal);
    return { code: `// Imported ${delta.cells} cells from GMV1 (${mode}).`, seed: 0, label, delta,
      sourceDigest: await workflowDigest(upload.digest), onPrepared: upload.release };
  });
}

export function putProgramChunk(host: AgentProgramHost, input: { opId: string; uploadId: string; index: number; total: number; data: string }) {
  const args = { ...input };
  return runAgentOperation(host, { opId: args.opId, action: "project.upload_chunk", args }, async ({ receipt }) => {
    const result = uploads().put(windowKey(host), host.projectId, args);
    return { result, receipt: { ...receipt, scope: "session", status: "staged", resultRef: result.uploadId } };
  });
}
