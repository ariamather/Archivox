import { workflowCreationGraph } from "./workflowBoardModel.ts";
import { assembleGuidance } from "../../../packages/core/src/skills/guidance.ts";
import { ModelCorrections, ToolProtocolError, canonicalCall, providerRecord as record,
  readProviderArguments, readProviderCall, readProviderTurn, registerCallId } from "./agentProtocolCorrection.ts";
import { isNonBlankText, matchingFields } from "../../../packages/core/src/workflowGeometry.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { argumentBudget, describeDomain, providerResultImageBytes, resolveInvocation, workflow, type ToolLeaf } from "../../relay/catalog.mjs";
import { imageBytes, imageCaption, matchesResult } from "../../relay/image-result.mjs";
import { isWorkflowInstance } from "../../../packages/core/src/workflowGraph.ts";
import type { WorkflowInstanceId } from "../../../packages/core/src/workflowModules/index.ts";
import { openWorkflowModel, type ProviderConfig, type ProviderReadTool } from "./agentProvider.ts";
import { WorkflowInputError, type WorkflowCall, type WorkflowToolName } from "./workflowEndpoint.ts";
import { workflowStepFailure } from "./workflowStepRecovery.ts";
import { advanceWorkflow, workflowAdvanceTransport, workflowReplyError, type WorkflowAdvanceCommand, type WorkflowInputRequest,
  type WorkflowInputResolver, type WorkflowAdvanceResult } from "./workflowAdvance.ts";
import { desktopAgentProviderEvent, retireDesktopAgentEvent, type DesktopAgentEvent } from "./projectStore/desktopAdapter.ts";

type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type WorkflowMessage = { role: "user"; content: string }
  | { role: "user"; content: [{ type: "text"; text: string }, { type: "image_url"; image_url: { url: string } }] }
  | { role: "assistant"; content: null; tool_calls: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type WorkflowProviderOptions = {
  creation?: () => import("./workflowBoardModel.ts").WorkflowSeed;
  create?: (args: Record<string, unknown>, signal: AbortSignal) => ReturnType<WorkflowCall>;
  call: WorkflowCall;
  invoke?: (name: string, args: Record<string, unknown>, signal: AbortSignal, event?: DesktopAgentEvent) => ReturnType<WorkflowCall>;
  read: (name: ProviderReadTool, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
  context: () => { projectId: string; revision: number; contextRevision: number };
  allowImages: boolean;
  onNode?: (node: WorkflowInstanceId) => void;
};
type Options = WorkflowProviderOptions;

type Outcome = { status: string; nodeId?: WorkflowInstanceId; message?: string; reason?: WorkflowAdvanceResult["reason"] };
type Model = ReturnType<typeof openWorkflowModel>;
const { limits } = workflow;
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;
const badReply = () => new Error("模型返回的工作流工具调用无效。");
const budgetError = () => Object.assign(new Error("已用尽当前工作流节点的模型读取或数据预算。可从已保存进度继续。"),
  { code: "workflow_model_budget" });

type RunSummary = Record<string, unknown>;

function allowsStep(run: RunSummary, nodeId: WorkflowInstanceId, action: unknown, operation: unknown) {
  if (!Object.hasOwn(run, "availableCommands")) return true;
  return Array.isArray(run.availableCommands) && run.availableCommands.some(command => record(command) &&
    matchingFields(command, { nodeId, action, operation }, ["nodeId", "action", "operation"]));
}

function instance(run: RunSummary, id: WorkflowInstanceId): RunSummary | undefined {
  if (!Array.isArray(run.instances)) return;
  return run.instances.find(member => record(member) && member.id === id);
}

function nodeType(run: RunSummary, id: WorkflowInstanceId) {
  return instance(run, id)?.typeId;
}

function strictReview(run: RunSummary, id: WorkflowInstanceId) {
  if (run.preset !== "replication") return false;
  const member = instance(run, id);
  return member?.typeId === "review" && record(member.config) && member.config.lock === "shell";
}

function waitsForHuman(state: RunSummary, run: RunSummary, node: WorkflowInstanceId, allowImages: boolean) {
  const status = record(run.nodes) && run.nodes[node];
  const current = record(status) ? status.status : instance(run, node)?.status;
  const pending = current === "awaiting_review";
  const waiting = state.status === "waiting_for_user";
  const type = nodeType(run, node);
  if (type === "reference") return run.preset === "replication" && (pending || waiting && current !== "ready");
  if (!pending && !waiting) return false;
  if (type === "layout" || type === "review" && !allowImages) return true;
  if (strictReview(run, node)) {
    return !allowsStep(run, node, "configure", "evidence") && !allowsStep(run, node, "rerun", "repair");
  }
  return false;
}

function turnFromReply(reply: unknown, model: Model, seen: Set<string>) {
  const turn = readProviderTurn(reply, limits.parallel, badReply);
  if (turn.message !== undefined) return { message: model.text(turn.message) };
  const batch = new Set<string>();
  const parsed = turn.calls.map(offered => {
    const { id: rawId, name, raw } = readProviderCall(offered, badReply);
    const id = registerCallId(rawId, batch, seen, model.containsSecret, badReply);
    const tool = model.offered(name);
    if (!tool) throw new ToolProtocolError("schema");
    const input = readProviderArguments(raw, model.containsSecret, badReply);
    const resolved = resolveInvocation(name, input, { profile: "workflow", context: tool.context });
    if (resolved.error) throw new ToolProtocolError("schema", resolved.error.errors[0]?.fieldPath);
    if (bytes(raw) > argumentBudget(resolved.leaf, "workflow")) throw new ToolProtocolError("schema");
    return { call: canonicalCall(id, name, input), name, input, args: resolved.args, leaf: resolved.leaf,
      desktopEvent: desktopAgentProviderEvent(reply, id) };
  });
  if (parsed.length > 1 && parsed.some(({ leaf }) => !leaf.parallel)) throw new ToolProtocolError("batch");
  for (const id of batch) seen.add(id);
  return { calls: parsed };
}

function pendingNode(value: Record<string, unknown>, projectId: string) {
  const run = value.run;
  if (run === null) return null;
  const invalid = () => new Error("工作流状态已变化。请重新读取当前工程后重试。");
  if (!record(run) || run.projectId !== projectId || typeof run.runId !== "string" || !integerInRange(run.runVersion) || !Array.isArray(run.instances)) throw invalid();
  const { currentInstance } = run;
  if (currentInstance !== null && (!isWorkflowInstance(currentInstance) || !instance(run, currentInstance))) throw invalid();
  return { runId: run.runId, runVersion: run.runVersion, currentInstance, run };
}

function toolError(code: string, message: string) {
  return { error: { code, message } };
}

function providerToolFailure(leaf: ToolLeaf, error: unknown) {
  if (error instanceof WorkflowInputError) return error.response();
  const code = record(error) && typeof error.code === "string" ? error.code : "studio_tool_failed";
  const message = error instanceof Error ? error.message : "The Studio tool failed.";
  const failure = leaf.model.dispatch === "workflow-step" ? workflowStepFailure(code, message) : undefined;
  return failure ?? toolError(code, message.slice(0, 500));
}

function workflowHostArgs(input: RunSummary, creation = false) {
  const { guards, opId, ...args } = input;
  if (!record(guards)) return input;
  return { ...args, ...(creation ? {} : { opId }), expectedProjectId: guards.projectId,
    expectedRevision: guards.revision, expectedContextRevision: guards.contextRevision };
}

function checkedStep(run: RunSummary, nodeId: WorkflowInstanceId, args: RunSummary, viewedCandidates: ReadonlySet<unknown>) {
  const input = record(args.input) ? args.input : {};
  const { action } = args;
  const { operation } = input;
  const type = nodeType(run, nodeId);
  const strict = strictReview(run, nodeId);
  const reference = action === "configure" && operation === "reference";
  const target = args.nodeId;
  const edges = Array.isArray(run.connections) ? run.connections : [];
  const repair = type === "review" && !strict && action === "rerun" &&
    edges.some(edge => record(edge) && matchingFields(edge, { type: "CANDIDATE_SCENE", to: nodeId, from: target }, ["type", "to", "from"]));
  const configure = action === "configure" &&
    (reference && type === "reference" || strict && operation === "evidence");
  if (!isWorkflowInstance(target) || !(target === nodeId || repair) ||
      !configure && !["execute", "approve", "rerun"].includes(String(action))) {
    return toolError("workflow_node_scope", "Use a checked action on the current instance or rerun its construction instance to repair an inspection.");
  }
  if (action === "approve") {
    if (type === "reference" || type === "layout" || strict) {
      return toolError("waiting_for_user", "The Studio user approves this gate in the workflow board.");
    }
    if (type === "review" && input.verdict !== "fail" && !viewedCandidates.has(input.candidateId)) {
      return toolError("waiting_for_user", "Review a view of the matching candidate before approving it, or ask the Studio user to review it.");
    }
  }
  if (!allowsStep(run, target, action, operation)) {
    return toolError("workflow_node_scope", "This action is unavailable to the provider at the current instance.");
  }
}

type ProposedStep = { command: WorkflowAdvanceCommand; input: RunSummary };

function proposeStep(run: RunSummary, request: WorkflowInputRequest, args: RunSummary) {
  const input = record(args.input) ? args.input : {};
  const command = request.commands.find(candidate => matchingFields(candidate, {
    nodeId: args.nodeId, action: args.action, operation: input.operation,
  }, ["nodeId", "action", "operation"]));
  if (!command || !Array.isArray(run.availableCommands) || !allowsStep(run, command.nodeId, command.action, command.operation) ||
      Object.hasOwn(input, "useExample")) {
    return toolError("workflow_node_scope", "Supply task-specific input for one of the current authorized author commands.");
  }
  return { command, input };
}

function fullWorkflowStepInput(input: RunSummary, args: RunSummary, stepping: boolean) {
  return stepping ? { ...input, args } : input;
}

async function runNode(model: Model, task: string, nodeId: WorkflowInstanceId, runId: string, runVersion: number, initial: RunSummary,
  options: Options, signal: AbortSignal, corrections: ModelCorrections,
  authorRequest?: WorkflowInputRequest): Promise<{ state: RunSummary; message?: string; reopened?: boolean; proposal?: ProposedStep }> {
  const deadline = AbortSignal.timeout(limits.nodeSeconds * 1000);
  const nodeSignal = AbortSignal.any([signal, deadline]);
  const { projectId, revision: currentRevision, contextRevision: currentContextRevision } = options.context();
  const revision = integerInRange(initial.revision) ? initial.revision : currentRevision;
  const contextRevision = integerInRange(initial.contextRevision) ? initial.contextRevision : currentContextRevision;
  const context = { projectId, revision, contextRevision, ...(authorRequest && { authorCommands: authorRequest.commands }) };
  const { guidanceBinding, ...workflow } = initial;
  const guidanceScope = { signal: nodeSignal, verifyCurrent() {
    nodeSignal.throwIfAborted();
    const current = options.context();
    if (current.projectId !== projectId || current.revision !== revision || current.contextRevision !== contextRevision) {
      throw Object.assign(new Error("工作流状态已变化。请重新读取当前工程后重试。"), { code: "workflow_project_changed" });
    }
  } };
  guidanceScope.verifyCurrent();
  const guidance = await (guidanceBinding === undefined ? assembleGuidance(nodeId, undefined, {}) :
    (await import("./workflowGuidanceBinding.ts")).frozenNodeGuidance(projectId, runId, runVersion, nodeId, guidanceBinding, guidanceScope));
  guidanceScope.verifyCurrent();
  const prompt = { task, nodeId, context, workflow, guidance, step: describeDomain({ domain: "workflow", action: "step" }, { profile: "workflow" }) };
  const content = model.json(prompt);
  if (bytes(content) > limits.readTotalBytes) throw budgetError();
  const messages: WorkflowMessage[] = [{ role: "user", content }];
  const seen = new Set<string>();
  const viewedCandidates = new Set<unknown>();
  let state = initial;
  let proposal: ProposedStep | undefined;
  let reads = 0, readBytes = 0, images = 0, imageTotal = 0;
  let transcriptBytes = bytes(JSON.stringify(messages));

  async function perform(name: string, input: RunSummary, args: RunSummary, leaf: ToolLeaf, desktopEvent?: DesktopAgentEvent) {
    try {
      nodeSignal.throwIfAborted();
      if (leaf.exposure.kind !== "domain" || leaf.exposure.domain !== "workflow") return await options.read(name, input, nodeSignal);
      const guards = record(args.guards) ? args.guards : {};
      if (leaf.effect !== "read" && (guards.projectId !== context.projectId || args.runId !== runId ||
          args.expectedRunVersion !== pendingNode(state, context.projectId)?.runVersion)) {
        return toolError("workflow_project_changed", "Use the project and run version bound to this node transcript.");
      }
      if (leaf.model.dispatch === "workflow-step") {
        const active = pendingNode(state, context.projectId);
        if (!active) return toolError("workflow_node_scope", "Read the active workflow before continuing.");
        if (authorRequest) {
          if (guards.revision !== revision || guards.contextRevision !== contextRevision) {
            return toolError("workflow_project_changed", "Use the latest project revision and context guards from this snapshot.");
          }
          const proposed = proposeStep(active.run, authorRequest, args);
          if ("error" in proposed) return proposed;
          proposal = proposed;
          return { prepared: true };
        }
        const denied = checkedStep(active.run, nodeId, args, viewedCandidates);
        if (denied) return denied;
      }
      if (authorRequest && leaf.model.dispatch === "workflow-attach") {
        return toolError("workflow_node_scope", "Attach the intended photos in Studio before starting. Author the reference pack from the saved attachments.");
      }
      // Candidate renders and edits are resolved by the shared service with current scene and run guards.
      const stepping = leaf.model.dispatch === "workflow-step";
      const bound = stepping ? { ...args, compact: false } : args;
      const result = await (options.invoke?.(name, fullWorkflowStepInput(input, bound, stepping), nodeSignal, desktopEvent) ??
        options.call(leaf.id as WorkflowToolName, workflowHostArgs(bound), "provider", nodeSignal));
      if (stepping && !result.error) state = result;
      if (leaf.model.dispatch === "workflow-attach" && !result.error) {
        state = await options.call("workflow.get", {}, "provider", nodeSignal);
      }
      return result;
    } catch (error) {
      nodeSignal.throwIfAborted();
      return providerToolFailure(leaf, error);
    } finally {
      if (desktopEvent) void retireDesktopAgentEvent(desktopEvent).catch(() => {});
    }
  }

  try {
    let rounds = 0;
    while (rounds < limits.turns) {
      const turn = await corrections.request(async feedback => {
        nodeSignal.throwIfAborted();
        if (++rounds > limits.turns) throw budgetError();
        // The native bridge preserves the initial context, including structured diagnostics.
        const transcript: WorkflowMessage[] = feedback ? [{ role: "user",
          content: model.json({ ...prompt, context: { ...context, correction: JSON.parse(feedback) } }) }, ...messages.slice(1)] : messages;
        return turnFromReply(await model.send(transcript, nodeSignal), model, seen);
      }, badReply);
      if (!turn.calls) return { state, message: turn.message };
      const count = turn.calls.filter(({ leaf }) => leaf.effect === "read").length;
      if (reads + count > limits.reads) throw budgetError();
      reads += count;
      const assistant: WorkflowMessage = { role: "assistant", content: null, tool_calls: turn.calls.map(({ call }) => call) };
      const assistantBytes = bytes(JSON.stringify(assistant)) + 1;
      // Reserve a bounded response per call before dispatching a mutation.
      if (transcriptBytes + assistantBytes + turn.calls.length * 512 > limits.totalBytes) throw budgetError();
      transcriptBytes += assistantBytes;
      const results = await Promise.all(turn.calls.map(({ name, input, args, leaf, desktopEvent }) => perform(name, input, args, leaf, desktopEvent)));
      nodeSignal.throwIfAborted();
      if (proposal) return { state, proposal };
      const stepIndex = turn.calls.findIndex(({ leaf }, index) => leaf.model.dispatch === "workflow-step" && record(results[index]) && !results[index].error);
      const stepped = stepIndex !== -1;
      const active = pendingNode(state, context.projectId);
      if (!active || active.runId !== runId || active.currentInstance !== nodeId) return { state };
      const input = stepped && turn.calls[stepIndex].args.input;
      const submittedEvidence = active.run.preset === "replication" && record(input) &&
        (input.operation === "evidence" || input.operation === "reference");
      if (waitsForHuman(state, active.run, nodeId, options.allowImages) || submittedEvidence) {
        return { state: { ...state, status: "waiting_for_user" } };
      }
      if (stepped && turn.calls[stepIndex].args.action === "rerun") return { state, reopened: true };

      const evidence: WorkflowMessage[] = [];
      messages.push(assistant);
      for (const [index, { call, leaf, args }] of turn.calls.entries()) {
        let result = results[index];
        const { image, ...metadata } = record(result) ? result : {};
        let picture: WorkflowMessage | undefined;
        let pictureBytes = 0;
        let imageSize = 0;
        if (leaf.result.kind === "image" && !metadata.error) {
          const size = imageBytes(image, leaf.result, providerResultImageBytes(leaf.result));
          const data = record(image) && typeof image.data === "string" ? image.data : "";
          if (!options.allowImages || !size || !matchesResult(leaf.result.binding, args, metadata) || model.containsSecret(data)) {
            result = toolError("invalid_view", "The Studio did not return the expected PNG view.");
          } else if (images >= limits.images || imageTotal + size > limits.imageTotalBytes ||
              transcriptBytes + data.length + 1024 > limits.totalBytes) {
            result = toolError("image_budget", "This candidate view exceeds the remaining image budget for the node.");
          } else {
            imageSize = size;
            result = { ...metadata, imageFollows: true };
            picture = { role: "user", content: [
              { type: "text", text: imageCaption(call.id, leaf.result) },
              { type: "image_url", image_url: { url: `data:${record(image) && image.mimeType};base64,${data}` } },
            ] };
            pictureBytes = bytes(JSON.stringify(picture)) + 1;
          }
        }
        let content = model.json(result);
        let size = bytes(content);
        if (size > limits.readBytes || readBytes + size > limits.readTotalBytes || transcriptBytes + size + pictureBytes + 512 > limits.totalBytes) {
          content = model.json(toolError("result_too_large", "Use a narrower read or a smaller page."));
          size = bytes(content);
          picture = undefined;
        }
        if (picture) {
          evidence.push(picture);
          images++;
          imageTotal += imageSize;
          if (typeof metadata.candidateId === "string") viewedCandidates.add(metadata.candidateId);
          transcriptBytes += pictureBytes;
        }
        if (readBytes + size > limits.readTotalBytes) throw budgetError();
        readBytes += size;
        const message: WorkflowMessage = { role: "tool", tool_call_id: call.id, content };
        messages.push(message);
        transcriptBytes += bytes(JSON.stringify(message)) + 1;
        if (transcriptBytes > limits.totalBytes) throw budgetError();
      }
      // Chat Completions needs every tool result before the next user message.
      messages.push(...evidence);
    }
    throw budgetError();
  } finally {
    signal.throwIfAborted();
    if (deadline.aborted) throw Object.assign(new Error("当前工作流节点的模型请求超时。可从已保存进度继续。"),
      { code: "workflow_model_timeout" });
  }
}

async function runManualWorkflow(model: Model, task: string, options: Options, signal: AbortSignal, opening: RunSummary): Promise<Outcome> {
  const corrections = new ModelCorrections();
  const context = options.context();
  let state = opening;
  // Bound cross-node progress as well, since repairs can send the run back to a producer.
  const initialRun = pendingNode(state, context.projectId)?.run;
  const instanceCount = Array.isArray(initialRun?.instances) ? initialRun.instances.length : 0;
  for (let index = 0; index < Math.max(instanceCount, 1) * 2; index++) {
    signal.throwIfAborted();
    const error = workflowReplyError(state.error);
    if (error) throw error;
    const run = pendingNode(state, context.projectId);
    if (!run?.currentInstance) return { status: String(state.status) };
    const nodeId = run.currentInstance;
    if (waitsForHuman(state, run.run, nodeId, options.allowImages)) return { status: "waiting_for_user", nodeId };
    options.onNode?.(nodeId);
    const result = await runNode(model, task, nodeId, run.runId, run.runVersion, state, options, signal, corrections);
    state = result.state;
    const next = pendingNode(state, context.projectId);
    if (result.message || next?.currentInstance === nodeId && !result.reopened) return { status: String(state.status), nodeId, message: result.message };
    if (pendingNode(state, context.projectId)?.runId !== run.runId) throw new Error("保存的工作流已被替换。请重新发起请求。");
  }
  return { status: String(state.status), message: "本次已达到工作流节点推进上限。可从已保存进度继续。" };
}

export function createWorkflowProviderResolver(config: ProviderConfig, task: string, options: Options): WorkflowInputResolver {
  const corrections = new ModelCorrections();
  let model: Model | undefined;
  return async (request, signal) => {
    signal.throwIfAborted();
    if (request.defaultInput) return;
    const { binding, nodeId } = request;
    const state = request.state;
    const error = workflowReplyError(state.error);
    if (error) throw error;
    const active = pendingNode(state, binding.expectedProjectId);
    if (active?.runId !== binding.runId || active.runVersion !== binding.expectedRunVersion ||
        active.currentInstance !== nodeId || active.run.humanApproval !== false ||
        state.revision !== binding.expectedRevision || state.contextRevision !== binding.expectedContextRevision) {
      throw Object.assign(new Error("工作流输入所绑定的工程已变化。"), { code: "workflow_conflict" });
    }
    const commands = request.commands.filter(({ nodeId: target, action, operation }) =>
      action !== "approve" && Array.isArray(active.run.availableCommands) && allowsStep(active.run, target, action, operation));
    if (!commands.length) return;
    model ??= openWorkflowModel(config, task, options.allowImages);
    const result = await runNode(model, task, nodeId, active.runId, active.runVersion, state, options, signal, corrections,
      { ...request, commands });
    return result.proposal ?? (result.message ? { message: result.message } : undefined);
  };
}

export async function runWorkflowWithProvider(config: ProviderConfig, task: string, options: Options, signal: AbortSignal): Promise<Outcome> {
  task = task.trim();
  if (!isNonBlankText(task, 4000)) throw new Error("请输入 1 至 4,000 字的建筑任务。");
  const context = options.context();
  const transport = workflowAdvanceTransport(options.call, "provider", options.context);
  let state = await transport.read(signal);
  if (state.run === null) {
    const creation = options.creation?.();
    const { projectId, revision, contextRevision } = options.context();
    if (projectId !== context.projectId || contextRevision !== context.contextRevision) {
      throw Object.assign(new Error("工程或协作范围已变化。请从当前工作流状态继续。"), { code: "workflow_project_changed" });
    }
    const args = { opId: crypto.randomUUID(), guards: { projectId, revision, contextRevision },
      ...(creation && { graph: workflowCreationGraph(creation), ...(creation.humanApproval !== undefined &&
        { humanApproval: creation.humanApproval }) }) };
    const created = await (options.create?.(args, signal) ?? options.call("workflow.create", workflowHostArgs(args, true), "provider", signal));
    signal.throwIfAborted();
    state = transport.accept(created);
  }
  if (pendingNode(state, context.projectId)?.run.humanApproval !== false) {
    return runManualWorkflow(openWorkflowModel(config, task, options.allowImages), task, options, signal, state);
  }
  const { status, reason, nodeId, message } = await advanceWorkflow({ ...transport, initial: state, signal, onNode: options.onNode,
    resolveInput: createWorkflowProviderResolver(config, task, options) });
  signal.throwIfAborted();
  return { status, reason, nodeId, message };
}
