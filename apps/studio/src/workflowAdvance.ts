import { defaultWorkflowMaxRetries, maxWorkflowRetries } from "../../../packages/core/src/workflow.ts";
import { isWorkflowInstance } from "../../../packages/core/src/workflowGraph.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { isWorkflowObject as record, matchingFields } from "../../../packages/core/src/workflowGeometry.ts";
import { replicationCheckLimit } from "../../../packages/core/src/workflowReplicationValidation.ts";
import type { WorkflowNodeAgentContract } from "../../../packages/core/src/workflowModules/types.ts";
import { workflowStorageStop, type WorkflowCall, type WorkflowCaller } from "./workflowEndpoint.ts";

type Wire = Record<string, unknown>;
type StageBinding = { projectId: string; contextRevision: number; selectionKey?: string };
export type WorkflowAdvanceCommand = { nodeId: string; action: "execute" | "configure" | "approve" | "rerun"; operation?: string };
export type WorkflowAdvanceStep = {
  expectedProjectId: string; expectedRevision: number; expectedContextRevision: number;
  runId: string; expectedRunVersion: number; opId: string; nodeId: string;
  action: WorkflowAdvanceCommand["action"]; input: Wire;
};
export type WorkflowAdvanceBinding = Omit<WorkflowAdvanceStep, "opId" | "nodeId" | "action" | "input">;
export type WorkflowInputRequest = {
  state: Wire; nodeId: string; binding: WorkflowAdvanceBinding;
  commands: readonly WorkflowAdvanceCommand[]; required: readonly string[];
  /** An authorized empty execute is available if the caller has no prepared input. */
  defaultInput?: Wire;
};
type Input = { command: WorkflowAdvanceCommand; input: Wire };
export type WorkflowInputResolver = (request: WorkflowInputRequest, signal: AbortSignal) =>
  Promise<Input | { message: string } | undefined>;
export type RegisterWorkflowInput = (resolve: WorkflowInputResolver) => () => void;
export type WorkflowAdvanceOptions = {
  read: (signal: AbortSignal, query?: Wire) => Promise<Wire>;
  step: (args: WorkflowAdvanceStep, signal: AbortSignal) => Promise<Wire>;
  initial?: Wire;
  resolveInput?: WorkflowInputResolver;
  onNode?: (nodeId: string) => void;
  signal: AbortSignal;
};
type StopReason = "completed" | "no_run" | "human" | "input_required" | "blocked" |
  "conflict" | "budget" | "timeout" | "no_progress" | "cancelled" | "error";
export type WorkflowAdvanceResult = {
  reason: StopReason; status: string; nodeId?: string; state?: Wire; message?: string;
  required?: readonly string[]; commands?: readonly WorkflowAdvanceCommand[];
};

type Snapshot = {
  state: Wire; run: Wire; nodeId: string | null; node?: Wire; type?: unknown;
  binding: WorkflowAdvanceBinding; commands: WorkflowAdvanceCommand[];
  contract?: WorkflowNodeAgentContract;
};

const approvalTypes = new Map([["G0", "reference"], ["G1", "layout"], ["G2", "review"]]);
const workflowChanged = "工程、选区或工作流已变化。请读取已保存进度后继续。";
const noProgress = "这次推进没有改变已保存的工作流。请检查当前节点。";
const conflict = () => Object.assign(new Error(workflowChanged), { code: "workflow_conflict" });
const sameCommand = (a: WorkflowAdvanceCommand, b: WorkflowAdvanceCommand) =>
  matchingFields(a, b, ["nodeId", "action", "operation"]);
const sameScope = (a: StageBinding, b: StageBinding) =>
  matchingFields(a, b, ["projectId", "contextRevision", "selectionKey"]);

export function workflowAdvanceTransport(call: WorkflowCall, caller: WorkflowCaller, readScope?: () => StageBinding) {
  let start = readScope?.();
  function verify() {
    if (start && readScope && !sameScope(start, readScope())) throw conflict();
  }
  function accept(state: Wire) {
    const error = workflowReplyError(state.error);
    if (error) throw error;
    start = acceptWrittenScope(start, readScope?.(), state);
    verify();
    return state;
  }
  return {
    accept,
    async read(signal: AbortSignal, query: Wire = {}) {
      signal.throwIfAborted();
      verify();
      const state = await call("workflow.get", query, caller, signal);
      signal.throwIfAborted();
      const error = workflowReplyError(state.error);
      if (error) throw error;
      verify();
      return state;
    },
    async step(args: WorkflowAdvanceStep, signal: AbortSignal) {
      signal.throwIfAborted();
      verify();
      const state = await call("workflow.step", { ...args, compact: false }, caller, signal);
      signal.throwIfAborted();
      return accept(state);
    },
  };
}

function acceptWrittenScope(before: StageBinding | undefined, current: StageBinding | undefined, reply: Wire) {
  if (!before || !current || !record(reply.guards) ||
      !matchingFields(before, current, ["projectId", "selectionKey"]) ||
      reply.guards.projectId !== current.projectId || reply.guards.contextRevision !== current.contextRevision) return before;
  return current;
}

function asCommand(value: unknown): WorkflowAdvanceCommand[] {
  if (!record(value) || !isWorkflowInstance(value.nodeId)) return [];
  const { nodeId, action, operation } = value;
  if (action === "approve" && (operation === undefined || typeof operation === "string" && approvalTypes.has(operation)) ||
      action === "configure" && operation === "reference" ||
      action === "execute" && operation === undefined ||
      action === "rerun" && (operation === undefined || operation === "repair")) {
    return [{ nodeId, action, ...(typeof operation === "string" && { operation }) }];
  }
  return [];
}

function wireError(value: unknown) {
  if (!record(value) || typeof value.message !== "string") return;
  return { message: value.message, code: value.code, cause: value.cause };
}

export function workflowReplyError(value: unknown) {
  if (value instanceof Error) return value;
  const detail = wireError(value);
  if (detail) return Object.assign(new Error(detail.message, { cause: detail.cause }), { code: detail.code });
}

function snapshot(state: Wire): Snapshot | undefined {
  const error = workflowReplyError(state.error);
  if (error) throw error;
  if (state.run === null) return;
  const { run, revision, contextRevision } = state;
  if (!record(run) || typeof run.runId !== "string" || typeof run.projectId !== "string" ||
      !integerInRange(run.runVersion) || !integerInRange(revision) || !integerInRange(contextRevision) ||
      !Array.isArray(run.instances) || !Array.isArray(run.availableCommands)) throw conflict();
  const nodeId = run.currentInstance;
  const member = run.instances.find(value => record(value) && value.id === nodeId);
  if (nodeId !== null && (!isWorkflowInstance(nodeId) || !member)) throw conflict();
  const node = nodeId !== null && record(run.nodes) ? run.nodes[nodeId] : undefined;
  const contract = record(run.nodeContract) && run.nodeContract.nodeId === nodeId ? run.nodeContract as unknown as WorkflowNodeAgentContract : undefined;
  const binding = { expectedProjectId: run.projectId, runId: run.runId, expectedRunVersion: run.runVersion,
    expectedRevision: revision, expectedContextRevision: contextRevision };
  return { state, run, binding, nodeId, node: record(node) ? node : undefined, type: member?.typeId,
    contract, commands: run.availableCommands.flatMap(asCommand) };
}

function connected(run: Wire, from: unknown, to: unknown, type: string) {
  return Array.isArray(run.connections) && run.connections.some(edge => record(edge) &&
    matchingFields(edge, { from, to, type }, ["from", "to", "type"]));
}

function reviewFeedback(run: Wire, nodeId: string | null) {
  return Array.isArray(run.connections) ? run.connections.filter(edge => record(edge) &&
    edge.from === nodeId && edge.type === "INSPECTION_REPORT") : [];
}

function selectCommands(current: Snapshot) {
  const { nodeId, type, run, state, node, contract } = current;
  if (state.status === "running" || state.status === "waiting_for_user" ||
      node?.status === "awaiting_review" && contract?.approve?.requiresHuman) return [];
  if (run.preset === "replication" && record(run.replicationProgress) &&
      run.replicationProgress.nodeId === nodeId && run.replicationProgress.next === undefined) return [];
  if (state.status === "stale") {
    // A repaired producer invalidates its inspection; a stale project head blocks every automatic write.
    if (node?.status !== "stale" || wireError(state.stopReason ?? run.stopReason)?.code === "stale_workflow") return [];
    return current.commands.filter(command => command.nodeId === nodeId && command.action === "execute");
  }
  const activeCommands = current.commands.filter(command => {
    if (command.nodeId === nodeId) {
      if (command.action === "configure") return type === "reference" && node?.status !== "awaiting_review";
      if (command.action === "approve") return node?.status === "awaiting_review" &&
        (command.operation === undefined || approvalTypes.get(command.operation) === type);
      return true;
    }
    return type === "review" && command.action === "rerun" && command.operation === undefined &&
      connected(run, command.nodeId, nodeId, "CANDIDATE_SCENE");
  });
  // A ready producer takes its next input before any restart of its existing output is considered.
  const advancing = activeCommands.filter(command => command.action === "execute" || command.action === "configure");
  return advancing.length && node?.status !== "awaiting_review" ? advancing : activeCommands;
}

function approval(current: Snapshot, commands: readonly WorkflowAdvanceCommand[]): Input | undefined {
  const command = commands.find(({ action }) => action === "approve");
  if (!command || current.contract?.approve?.requiresHuman) return;
  if (command.operation) return { command, input: { operation: command.operation } };
  if (current.type === "layout") return { command, input: {} };
  const review = current.contract?.approve;
  const candidateId = review?.exampleInput?.candidateId;
  if (current.type === "review" && review?.allowedVerdicts?.includes("pass") && typeof candidateId === "string" && candidateId) {
    return { command, input: { candidateId } };
  }
}

function publishedReplicationInput(current: Snapshot, commands: readonly WorkflowAdvanceCommand[]): Input | undefined {
  const { preset, replicationProgress } = current.run;
  if (preset !== "replication" || !record(replicationProgress) || replicationProgress.nodeId !== current.nodeId ||
      !record(replicationProgress.next) || !record(replicationProgress.next.input)) return;
  const { action, input } = replicationProgress.next;
  const command = commands.find(available => available.nodeId === current.nodeId &&
    available.action === action && available.operation === input.operation);
  if (command) return { command, input };
}

function defaultInput(current: Snapshot, commands: readonly WorkflowAdvanceCommand[]): Input | undefined {
  const accept = approval(current, commands);
  if (accept) return accept;
  const published = publishedReplicationInput(current, commands);
  if (published) return published;
  const execute = commands.find(({ action }) => action === "execute");
  if (execute && current.contract?.action === "execute" && current.contract.required?.length === 0) {
    return { command: execute, input: {} };
  }
  if (current.run.preset === "replication" && current.type === "review" && current.contract?.approve?.exampleInput?.operation === "G2") {
    const rerun = commands.find(({ nodeId, action, operation }) => nodeId === current.nodeId && action === "rerun" && operation === undefined);
    if (rerun) return { command: rerun, input: {} };
  }
}

function ordinaryReviewRepair(current: Snapshot, commands: readonly WorkflowAdvanceCommand[]): Input | undefined {
  const { run, nodeId, node, type, contract } = current;
  const repair = run.reviewRepair;
  if (type !== "review" || node?.status !== "awaiting_review" || contract?.rerun?.required?.length !== 0 ||
      !record(repair) || repair.action !== "rerun" || repair.operation !== undefined || !record(repair.input)) return;
  const command = commands.find(({ nodeId, action, operation }) => nodeId === repair.nodeId && action === "rerun" && operation === undefined);
  if (!command) return;
  const input = repair.input;
  const fields = Object.keys(input);
  const feedback = reviewFeedback(run, nodeId);
  // The selected commands already restrict a different node to the paired candidate producer.
  if (command.nodeId !== nodeId) return fields.length === 0 && feedback.length === 0 ? { command, input } : undefined;
  const [field] = fields;
  const targetType = field === "partIds" ? "build" : field === "guideIds" ? "layout" : undefined;
  const ids = input[field];
  if (fields.length === 1 && targetType && Array.isArray(ids) && ids.length === 1 && typeof ids[0] === "string" && ids[0].trim() &&
      Array.isArray(run.instances) && run.instances.some(instance => record(instance) && instance.typeId === targetType &&
        feedback.some(edge => edge.to === instance.id))) {
    return { command, input };
  }
}

function authorCommands(current: Snapshot, commands: readonly WorkflowAdvanceCommand[]) {
  // Plain reruns at a pending review need a bound server route. Named repair can still ask for evidence.
  const pendingReview = current.type === "review" && current.node?.status === "awaiting_review";
  return commands.filter(({ action, operation }) => action !== "approve" && !(pendingReview && action === "rerun" && operation === undefined));
}

async function namedRepair(current: Snapshot, commands: readonly WorkflowAdvanceCommand[],
  { read, signal }: WorkflowAdvanceOptions): Promise<Input | undefined> {
  const command = commands.find(({ action, operation }) => action === "rerun" && operation === "repair");
  if (!command || current.run.preset !== "replication" || current.node?.status !== "awaiting_review") return;
  const page = await read(signal, { review: { scopeId: "root", limit: replicationCheckLimit } });
  signal.throwIfAborted();
  const error = workflowReplyError(page.error);
  if (error) throw error;
  const { runId, expectedRunVersion, expectedRevision, expectedContextRevision } = current.binding;
  if (!matchingFields(page, { runId, runVersion: expectedRunVersion, revision: expectedRevision,
    contextRevision: expectedContextRevision }, ["runId", "runVersion", "revision", "contextRevision"])) throw conflict();
  if (page.gate === "G2" && current.type === "review" && Array.isArray(page.inspectionRepairs)) {
    const row = page.inspectionRepairs.find(entry => record(entry) && typeof entry.rule === "string" &&
      record(entry.route) && entry.route.kind === "Build" && Array.isArray(entry.route.partIds) &&
      entry.route.partIds.length > 0 && !entry.reason);
    if (row) return { command, input: { operation: "repair", rule: row.rule } };
  }
  if (page.gate === "G1" && current.type === "layout" && Array.isArray(page.items)) {
    const row = page.items.find(entry => record(entry) && record(entry.evidence) && entry.evidence.priority === "P0" &&
      entry.evidence.verdict === "fail" && entry.evidence.disposition === "checked" &&
      record(entry.evidence.route) && entry.evidence.route.kind === "Layout" && typeof entry.evidence.checkId === "string");
    if (row) return { command, input: { operation: "repair", checkId: row.evidence.checkId } };
  }
}

function requiredInputs(current: Snapshot, commands: readonly WorkflowAdvanceCommand[]) {
  if (commands.some(({ action }) => action === "rerun")) return current.contract?.rerun?.required ?? [];
  return current.contract?.required ?? [];
}

function stop(reason: StopReason, current?: Snapshot, detail: Partial<WorkflowAdvanceResult> = {}): WorkflowAdvanceResult {
  const status = reason === "completed" ? "succeeded" : reason === "human" ? "waiting_for_user" : String(current?.state.status ?? "ready");
  return { reason, status, ...(current?.nodeId && { nodeId: current.nodeId }), ...(current && { state: current.state }), ...detail };
}

function unavailable(current: Snapshot) {
  const published = current.state.stopReason ?? current.run.stopReason;
  const detail = wireError(published);
  const message = detail?.message ?? current.contract?.hint;
  if (current.run.humanApproval !== false || current.state.status === "waiting_for_user" ||
      current.node?.status === "awaiting_review" && (current.contract?.approve?.requiresHuman || current.contract?.shellReview)) {
    return stop("human", current, { message });
  }
  if (current.state.status === "stale") return stop("conflict", current, { message: detail?.message ?? workflowChanged });
  if (detail?.code === "retry_exhausted" || detail?.code === "retry_budget") return stop("budget", current, { message });
  const required = record(published) && Array.isArray(published.required) ? published.required.filter(value => typeof value === "string") : [];
  if (required.length) return stop("input_required", current, { message, required });
  return stop("blocked", current, { message });
}

function assertResolved(choice: Input, commands: readonly WorkflowAdvanceCommand[]) {
  const { command, input } = choice;
  if (!commands.some(allowed => sameCommand(allowed, command)) || !record(input) ||
      input.operation !== command.operation || Object.hasOwn(input, "useExample")) {
    throw new Error("输入必须符合当前节点公开的自动推进操作。");
  }
}

function isConflict(error: unknown) {
  return record(error) && ["workflow_conflict", "workflow_project_changed", "project_conflict", "conflict"].some(code => code === error.code);
}

function isInterruptedWrite(error: unknown) {
  return record(error) && ["transport_error", "timeout", "result_unknown"].some(code => code === error.code);
}

function isCancelled(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

async function writeStep(options: WorkflowAdvanceOptions, args: WorkflowAdvanceStep) {
  const { signal, step } = options;
  const write = async () => {
    signal.throwIfAborted();
    const reply = await step(args, signal);
    signal.throwIfAborted();
    const error = workflowReplyError(reply.error);
    if (error) throw error;
    return reply;
  };
  try {
    return await write();
  } catch (error) {
    signal.throwIfAborted();
    // An uncertain write or CAS can have a final receipt. Replay exactly once using the original arguments.
    if (isCancelled(error) || !isConflict(error) && !isInterruptedWrite(error)) throw error;
    return write();
  }
}

function verifyReceipt(previous: Snapshot, next: Snapshot | undefined) {
  if (!next) throw conflict();
  const { runId, expectedProjectId, expectedRunVersion, expectedRevision, expectedContextRevision } = next.binding;
  if (runId !== previous.binding.runId || expectedProjectId !== previous.binding.expectedProjectId ||
      expectedRevision < previous.binding.expectedRevision || expectedContextRevision < previous.binding.expectedContextRevision) throw conflict();
  return expectedRunVersion > previous.binding.expectedRunVersion;
}

function verifyInputBinding(previous: Snapshot, live: Snapshot | undefined, command: WorkflowAdvanceCommand) {
  if (!live || live.nodeId !== previous.nodeId ||
      !matchingFields(previous.binding, live.binding, ["expectedProjectId", "runId", "expectedRunVersion", "expectedRevision", "expectedContextRevision"]) ||
      !selectCommands(live).some(candidate => sameCommand(candidate, command))) throw conflict();
}

function stepBudget(current: Snapshot) {
  const count = (current.run.instances as unknown[]).length;
  const retries = record(current.run.nodes) ? Object.values(current.run.nodes).reduce<number>((sum, node) =>
    sum + (record(node) && integerInRange(node.maxRetries, 0, maxWorkflowRetries) ? node.maxRetries : defaultWorkflowMaxRetries), 0)
    : count * defaultWorkflowMaxRetries;
  return Math.max(1, count * 4 + retries * 4);
}

async function openingSnapshot(initial: Wire | undefined, read: () => Promise<Snapshot | undefined>) {
  return initial === undefined ? read() : snapshot(initial);
}

export async function advanceWorkflow(options: WorkflowAdvanceOptions): Promise<WorkflowAdvanceResult> {
  const { signal, read, resolveInput } = options;
  let current: Snapshot | undefined;
  async function refresh() {
    signal.throwIfAborted();
    const state = await read(signal);
    signal.throwIfAborted();
    return snapshot(state);
  }

  try {
    signal.throwIfAborted();
    current = await openingSnapshot(options.initial, refresh);
    signal.throwIfAborted();
    if (!current) return stop("no_run");
    const limit = stepBudget(current);
    for (let count = 0; count < limit; count++) {
      if (current.nodeId === null) return stop("completed", current);
      if (current.run.humanApproval !== false) return unavailable(current);
      const commands = selectCommands(current);
      if (!commands.length) return unavailable(current);
      options.onNode?.(current.nodeId);
      signal.throwIfAborted();
      let choice = defaultInput(current, commands) ?? ordinaryReviewRepair(current, commands) ?? await namedRepair(current, commands, options);
      // Let the caller supply already prepared input for an execute whose runner can also use defaults.
      const author = !choice ? authorCommands(current, commands) :
        resolveInput && (choice.command.action === "execute" || choice.command.operation === "reference") ? [choice.command] : [];
      if (author.length) {
        const required = requiredInputs(current, author);
        const resolved = await resolveInput?.({ nodeId: current.nodeId, state: current.state, binding: current.binding,
          commands: author, required, ...(choice && { defaultInput: choice.input }) }, signal);
        signal.throwIfAborted();
        if (resolved && !("message" in resolved)) {
          assertResolved(resolved, author);
          verifyInputBinding(current, await refresh(), resolved.command);
          choice = resolved;
        } else if (!choice || resolved?.message) {
          return stop("input_required", current, { required, commands: author, message: resolved?.message ?? current.contract?.hint });
        }
      }
      if (!choice) return unavailable(current);
      const { command, input } = choice;
      const reply = await writeStep(options, { ...current.binding, opId: crypto.randomUUID(), nodeId: command.nodeId, action: command.action, input });
      const next = snapshot(reply);
      const advanced = verifyReceipt(current, next);
      current = next!;
      const storage = reply.stopReason;
      if (workflowStorageStop(storage)) {
        return stop(storage.code === "tool_capacity" ? "blocked" : "error", current,
          { nodeId: storage.nodeId ?? command.nodeId, message: storage.message });
      }
      const inputError = wireError(reply.inputError);
      if (inputError) return stop("input_required", current, { message: inputError.message, required: requiredInputs(current, commands), commands });
      if (!advanced) return stop("no_progress", current, { message: noProgress });
    }
    return current.nodeId === null ? stop("completed", current) :
      stop("budget", current, { message: "本次已达到工作流推进上限。可从已保存进度继续。" });
  } catch (error) {
    if (signal.aborted || isCancelled(error)) return stop("cancelled", current);
    if (isConflict(error)) return stop("conflict", current, { message: workflowChanged });
    const detail = wireError(error);
    const message = detail?.message ?? "无法推进工作流。";
    if (detail?.code === "workflow_model_budget") return stop("budget", current, { message });
    if (detail?.code === "workflow_model_timeout") return stop("timeout", current, { message });
    if (detail?.code === "invalid_workflow_input" && current) {
      const commands = selectCommands(current);
      return stop("input_required", current, { commands, required: requiredInputs(current, commands), message });
    }
    return stop("error", current, { message });
  }
}
