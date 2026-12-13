import { choice, fronts, invalid, isWorkflowObject, label, object, readOptionalField, record } from "../workflowGeometry.ts";
import { entries, readUniqueEntries, replicationCheckLimit } from "../workflowReplicationValidation.ts";
import type { WorkflowApprovalCommand, WorkflowArtifactValidationContext, WorkflowContractContext, WorkflowInputPort, WorkflowInstanceId, WorkflowModuleGate, WorkflowNodeAgentContract, WorkflowNodeCommand } from "./types.ts";

export const workflowInstanceIdPattern = /^[a-z][a-z0-9._-]{0,63}$/u;
export const isWorkflowModuleInstanceId = (value: unknown): value is WorkflowInstanceId =>
  typeof value === "string" && workflowInstanceIdPattern.test(value);

export const stageCommands = Object.freeze(["execute", "approve", "configure", "rerun", "rollback"] as const);
export const noWrites = Object.freeze([] as const);
export const noHumanCommands = Object.freeze([] as const);
export const required = (type: WorkflowInputPort["type"]): WorkflowInputPort => ({ type, required: true });
export const feedback: WorkflowInputPort = Object.freeze({ type: "INSPECTION_REPORT" });
export const strictReference: WorkflowInputPort = Object.freeze({ type: "REFERENCE_PACK" });
export const styleReference: WorkflowInputPort = Object.freeze({ type: "STYLE_REFERENCE" });
export const stageCapabilities = Object.freeze({ commands: stageCommands, humanCommands: noHumanCommands, writes: noWrites });

export function styleReferenceContract(pack?: WorkflowContractContext<unknown>["styleReference"]): Pick<WorkflowNodeAgentContract, "styleReference"> {
  if (!pack) return {};
  return { styleReference: {
    references: pack.references.map(({ refId, facing, crop }) => ({ refId, facing, ...(crop && { crop: { ...crop } }) })),
    cues: pack.checklist.map(({ label }) => label),
  } };
}

export function moduleApproval(gate: WorkflowModuleGate | undefined,
  { strict, breakpoint, checked, humanApproval = true }:
    { strict?: boolean; breakpoint?: boolean; checked?: boolean; humanApproval?: boolean }): WorkflowApprovalCommand | null {
  if (strict && gate?.strict) return gate.strict;
  if (gate?.kind === "review") return "approve";
  if (gate?.kind === "layout" && (checked || humanApproval && (gate.mandatory || (breakpoint ?? gate.defaultBreakpoint)))) return "approve";
  return null;
}

export const materialRoleLimit = 64;
export const materialRole = /^@[a-z][a-z0-9_-]{0,47}$/u;
export function readMaterialRole(input: unknown, path: string): string {
  const role = label(input, path);
  if (!materialRole.test(role)) invalid(path, "expected an @role identifier");
  return role;
}

export function stageCapabilitiesWith(humanCommands: readonly WorkflowNodeCommand[],
  writes: ("guides" | "voxels" | "shell_lock")[] = [], operations: readonly WorkflowNodeCommand[] = []) {
  return { commands: [...stageCommands, ...operations], humanCommands, writes };
}

export function humanApproval(required: readonly string[] = [], details?: { source: string }): NonNullable<WorkflowNodeAgentContract["approve"]> {
  return { required, requiresHuman: true, ...details };
}

export function automaticApproval(operation?: Exclude<WorkflowApprovalCommand, "approve">): NonNullable<WorkflowNodeAgentContract["approve"]> {
  return { required: operation ? [`operation=${operation}`] : [], requiresHuman: false,
    exampleInput: operation ? { operation } : {} };
}

export function emptyConfig(raw: unknown, path: string): Record<string, never> {
  record(raw, path, []);
  return Object.freeze({});
}

export function moduleInstanceId(input: unknown, path: string) {
  if (!isWorkflowModuleInstanceId(input)) invalid(path, "invalid workflow instance ID");
  return input;
}

export function requireArtifactNodeId(input: unknown, path: string, expected?: WorkflowInstanceId) {
  if (expected !== undefined && input !== expected) invalid(path, "expected " + expected);
}

export function readArtifactEnvelope(input: unknown, field: string, ctx?: WorkflowArtifactValidationContext,
  additional: readonly string[] = []) {
  const keys = ["nodeId", "scopeId", field, ...additional];
  const path = ctx?.instanceId ?? field;
  const value = record(input, path, keys);
  requireArtifactNodeId(value.nodeId, path + ".nodeId", ctx?.instanceId);
  moduleInstanceId(value.nodeId, path + ".nodeId");
  if (!isWorkflowObject(value[field])) invalid(path + "." + field, "expected an object");
  readOptionalField(value, "styleContext", "styleContext", validateStyleContext);
  return value;
}

export function readBoundArtifactPayload(input: unknown, field: string, ctx?: WorkflowArtifactValidationContext) {
  const envelope = readArtifactEnvelope(input, field, ctx);
  const value = envelope[field] as Record<string, unknown>;
  if (value.nodeId !== envelope.nodeId) invalid(field + ".nodeId", "does not match the workflow stage");
  return value;
}

function validateStyleContext(input: unknown, path: string) {
  const context = object(input, path, ["references", "cues"]);
  readUniqueEntries(context.references, "styleContext.references", 16, (entry, path) => {
    const ref = object(entry, path, ["refId", "source", "facing"]);
    const id = label(ref.refId, path + ".refId", 80);
    label(ref.source, path + ".source", 2048);
    choice(ref.facing, path + ".facing", fronts);
    return id;
  }, id => id, 1);
  entries(context.cues, "styleContext.cues", replicationCheckLimit, (cue, path) => label(cue, path));
}
