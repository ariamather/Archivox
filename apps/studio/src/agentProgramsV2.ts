import { containsPoint } from "../../../packages/core/src/workflowGeometry.ts";
import { templateOwners } from "@voxel/workflow-kernel/workflowTemplateEntities";
import type { CompileWorkflowCandidateRequest } from "@voxel/workflow-kernel/agentProgramsV2Model";
import { runProgramWorker } from "./agentProgramsWorker.ts";

export { compileWorkflowCandidate } from "@voxel/workflow-kernel/agentProgramsV2Compiler";
export type { CompileWorkflowCandidateRequest, WorkflowCompileOptions } from "@voxel/workflow-kernel/agentProgramsV2Model";

export async function runWorkflowCandidateWorker<Id extends string>(request: CompileWorkflowCandidateRequest<Id>, signal?: AbortSignal) {
  return (await runWorkflowCandidateWithDiagnostics(request, signal)).candidate;
}

export async function runWorkflowCandidateWithDiagnostics<Id extends string>(
  request: CompileWorkflowCandidateRequest<Id>, signal?: AbortSignal) {
  const { nodeId } = request;
  const { candidate, diagnostics } = await runProgramWorker("compile", () => {
    const own = templateOwners(request.scene.ownership, request.partId);
    const shellBoxes = request.shellBaseline && request.scene.interior?.guides.find(g => g.guideId === request.guideId)?.boxes;
    const blocks = request.scope.blocks.map(block => {
      const { x, y, z, state, entity } = block;
      const needed = entity !== undefined && (own(block) || shellBoxes?.some(box => containsPoint(box, block)));
      return { x, y, z, state, ...(entity !== undefined && { entity: needed ? entity : new Uint8Array(0) }) };
    });
    const { size, expandable, projectBounds, writeRange, writeMask, blockCatalog, templateDataVersion } = request.scope;
    return { kind: "compile", request: { ...request, nodeId, scope: { size, expandable, projectBounds, writeRange, writeMask, blockCatalog, templateDataVersion, blocks } } };
  }, signal);
  if (candidate.nodeId !== nodeId) throw new Error("The construction worker returned another instance.");
  if (!Number.isSafeInteger(diagnostics?.writes) || diagnostics.writes < 0) {
    throw new Error("The construction worker returned invalid write diagnostics.");
  }
  return { candidate: { ...candidate, nodeId }, diagnostics };
}
