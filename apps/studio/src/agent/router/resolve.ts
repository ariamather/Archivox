import { resolveInvocation, type InvocationOptions, type ResolvedInvocation, type ToolLeaf } from "../../../../relay/catalog.mjs";
import { WorkflowInputError } from "../../workflowEndpoint.ts";
import type { ToolCall } from "./types.ts";

export type ResolvedCall = ResolvedInvocation & { call: ToolCall };

export function invocationOptions({ intent }: ToolCall): InvocationOptions {
  if (intent.kind === "mcp" || intent.kind === "workflowCreate" || intent.kind === "applyPreview") return {};
  const profile = intent.kind === "model" ? intent.profile : "general";
  return { profile, context: intent.context };
}

export function isWorkflowAction(leaf?: ToolLeaf) {
  return leaf?.exposure.kind === "domain" && leaf.exposure.domain === "workflow";
}

function authorize(call: ToolCall, leaf: ToolLeaf) {
  const { intent } = call;
  if (intent.kind === "mcp") return !call.local;
  if (intent.kind === "applyPreview") return leaf.id === "edit_commit";
  if (!call.local) return false;
  if (intent.kind === "workflowCreate") return leaf.id === "workflow.create";
  if (intent.kind === "confirm") return leaf.model.dispatch === "workspace";
  if (intent.kind === "proposal") return leaf.effect === "stage" ||
    leaf.id === "site.propose" && leaf.model.dispatch === "stage";
  return intent.profile === "workflow" || leaf.model.dispatch === "execute";
}

export function resolveCall(call: ToolCall, name: unknown, input: unknown): ResolvedCall {
  const workspace = call.verify();
  const resolved = resolveInvocation(name, input, invocationOptions(call));
  if (resolved.error) {
    const { errors, example } = resolved.error;
    const message = errors[0].fieldPath + " " + errors[0].message;
    if (isWorkflowAction(resolved.leaf)) throw new WorkflowInputError(message, example);
    throw new Error(message);
  }
  const { leaf } = resolved;
  if (!authorize(call, leaf)) throw new Error("此入口未获准调用该工作台工具。");
  if (isWorkflowAction(leaf) && !workspace.runWorkflowTool) throw new Error("此工作台未加载模块化工作流。");
  return { ...resolved, call };
}
