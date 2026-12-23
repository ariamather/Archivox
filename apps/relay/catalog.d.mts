import type { Parameter } from "./tools.mjs";
import type runtime from "./generated/catalog.runtime.json";

export type ModelTool = { type: string; function: { name: string; description: string; parameters: Parameter } };
export type Profile = "materialOnly" | "general" | "reviewOnly" | "workflow";
export type HandlerKey = Exclude<keyof typeof runtime.leaves, "domain_call">;
export type Effect = "read" | "stage" | "session" | "durable" | "external" | "transfer";
export type Dispatch = "execute" | "workspace" | "stage" | "workflow" | "workflow-step" | "workflow-attach";
export type ImageBinding = { when?: { field: string; present: boolean }; fields: Record<string, string> };
export type ResultPolicy = {
  kind: "json" | "file" | "image" | "images"; mimes?: readonly string[]; count?: number;
  binding?: readonly ImageBinding[]; modelImageBytes?: number; imageLimit?: "imageBytes"; metadataLimit?: "workflowMetadataBytes";
  caption?: string;
};
type Args = Record<string, unknown>;
type ModelContext = { allowImages?: boolean; selection?: boolean; usedView?: boolean; allowBuildOperations?: boolean };
export type InvocationOptions = { profile?: Profile; context?: ModelContext };
export type ToolIssue = { fieldPath: string; keyword: string; message: string; expected?: unknown };
export type ToolArgumentError = { tool: string; domain?: string; action?: string; errors: ToolIssue[];
  missingRequired: string[]; unexpectedProperties: string[]; example: unknown };
export type WireCall = { name: string; arguments: Args };
export interface ToolLeaf {
  id: HandlerKey;
  handlerKey: HandlerKey;
  exposure: { kind: "core"; name: string } | { kind: "domain"; domain: string; action: string };
  wire: { name: string; description: string; inputSchema: Parameter };
  group: "studio" | "workflow" | string;
  inputBudget: number;
  resultBudget: number;
  example: Args;
  effect: Effect;
  parallel: boolean;
  result: ResultPolicy;
  model: {
    dispatch?: Dispatch;
    confirm?: boolean;
    correctRequired?: boolean;
    selection?: boolean;
    buildOperations?: boolean;
    oneShotView?: boolean;
    includeProjectId?: boolean;
    largeResult?: boolean;
    captureScope?: boolean;
    afterFinish?: boolean;
    selectionChange?: { clearField: string };
  };
}
export type ResolvedInvocation = { leaf: ToolLeaf; args: Args; name: string; input: Args };
export type OfferedTool = { leaf: ToolLeaf; profile: Profile; context: ModelContext; tool: ModelTool };
export function toolLeaf(id: unknown): ToolLeaf | undefined;
export function resolveTool(leaf: ToolLeaf, args: Args): ToolLeaf;
export function resolveInvocation(name: unknown, input: unknown, options?: InvocationOptions):
  (ResolvedInvocation & { error?: undefined }) | { error: ToolArgumentError; leaf?: ToolLeaf };
export function imageResult(result: ResultPolicy): boolean;
export function providerResultImageBytes(result: ResultPolicy): number;
export function providerTools(profile: Profile, context?: ModelContext): Map<string, OfferedTool>;
export function validModelArguments(offered: OfferedTool, args: unknown): boolean;
export function safeArgumentShape(args: unknown): boolean;
export function isRenderInvocation(name: unknown, input: unknown): boolean;
export function bindProviderProposal(args: Args, supplied: Args): WireCall | undefined;
export function wireCall(leaf: ToolLeaf, args: Args): WireCall;
export function describeDomain(input: Args, options?: InvocationOptions): Record<string, unknown>;
export function argumentBudget(leaf: ToolLeaf, profile: Profile): number;
export const promptTemplates: typeof runtime.promptTemplates;
export const profiles: typeof runtime.profiles;
export const workflow: { version: number; limits: typeof runtime.profiles.workflow.limits; prompt: string };
