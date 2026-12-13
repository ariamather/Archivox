/// <reference types="vite/client" />
import wasmLocation from "@jitl/quickjs-wasmfile-release-sync/wasm?url";
import type { WorkflowCandidate } from "../../../packages/core/src/workflow.ts";
import { compileWorkflowCandidate } from "@voxel/workflow-kernel/agentProgramsV2Compiler";
import { WorkflowCompileError, readWorkflowCompileDiagnostic, type CompileWorkflowCandidateRequest, type WorkflowCompileOptions,
  type WorkflowCompileDiagnostic } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { decodeProgramUpload } from "./agentProgramsUpload.ts";
import type { ProgramDelta, ProgramScope } from "@voxel/workflow-kernel/agentProgramsModel";
import { boundedWorkflowMessage } from "./workflowStepRecovery.ts";

export type ProgramWorkerRequest = { kind: "compile"; request: CompileWorkflowCandidateRequest } |
  { kind: "upload"; data: string; mode: "merge" | "replace"; scope: ProgramScope };
type Diagnostics = Parameters<NonNullable<WorkflowCompileOptions["onDiagnostics"]>>[0];
export type ProgramWorkerReply = { kind: "compile"; candidate: WorkflowCandidate<string>; diagnostics: Diagnostics } |
  { kind: "upload"; candidate: ProgramDelta } | { kind: ProgramWorkerRequest["kind"]; error: string; details?: WorkflowCompileDiagnostic };
const worker = globalThis as unknown as {
  onmessage: ((event: MessageEvent<ProgramWorkerRequest>) => void) | null;
  postMessage(value: ProgramWorkerReply): void;
};

worker.onmessage = async ({ data }) => {
  try {
    if (data.kind === "compile") {
      let diagnostics: Diagnostics | undefined;
      const candidate = await compileWorkflowCandidate(data.request, {
        wasmLocation: new URL(wasmLocation, globalThis.location.href).href,
        onDiagnostics: summary => { diagnostics = summary; },
      });
      if (!diagnostics) throw new Error("Construction diagnostics are missing.");
      worker.postMessage({ kind: "compile", candidate, diagnostics });
    } else if (data.kind === "upload") {
      const candidate = await decodeProgramUpload(data.data, data.scope, data.mode);
      worker.postMessage({ kind: "upload", candidate });
    }
  }
  catch (error) {
    worker.postMessage(programFailure(data.kind, error));
  }
};

function programFailure(kind: ProgramWorkerRequest["kind"], error: unknown): ProgramWorkerReply {
  const message = error instanceof Error ? error.message : String(error);
  const details = kind === "compile" && error instanceof WorkflowCompileError ? readWorkflowCompileDiagnostic(error.details) : undefined;
  return { kind, error: kind === "compile" ? boundedWorkflowMessage(message, 4096) : message.slice(0, 1000),
    ...(details && { details }) };
}
