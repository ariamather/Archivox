import type { WorkflowRun } from "../../../../packages/core/src/workflow.ts";
import { readWorkflowReadStamp } from "../libraryStorage.ts";
import { checkProjectLiveScope } from "../projectStore/scope.ts";
import { advanceWorkflow, workflowAdvanceTransport, type WorkflowAdvanceBinding, type WorkflowAdvanceResult, type WorkflowInputResolver, type WorkflowInputRequest } from "../workflowAdvance.ts";
import { prepareReplicationReferenceInput } from "../workflowReplicationInputs.ts";
import { readWorkflowReferenceAssets } from "../workflowReferenceStorage.ts";
import type { WorkflowBoardActions } from "./workflowBoardState.ts";

export type BoardPreparedInput = { nodeId: string; input: Record<string, unknown> };

export type BoardReferenceDraft = {
  nodeId: string;
  assetIds: readonly string[];
  options: NonNullable<Parameters<typeof prepareReplicationReferenceInput>[1]>;
  authored: boolean;
  unfinished: boolean;
};

async function resolveBoardReference(request: WorkflowInputRequest, signal: AbortSignal, draft: BoardReferenceDraft | undefined,
  bindReadScope: WorkflowBoardActions["bindReadScope"], resolveModelInput?: WorkflowInputResolver): ReturnType<WorkflowInputResolver> {
  const command = request.commands.find(entry => entry.action === "configure" && entry.operation === "reference");
  if (!command) return;
  const { expectedProjectId, expectedRevision, expectedRunVersion, runId } = request.binding;
  const scope = bindReadScope(signal);
  const all = await readWorkflowReferenceAssets({ projectId: expectedProjectId, expectedGeneration: expectedRevision,
    expectedWorkflow: { runId, runVersion: expectedRunVersion } }, scope);
  const form = draft?.nodeId === command.nodeId ? draft : undefined;
  if (form?.unfinished) return { message: "请先完成或取消参考照片校准。" };
  const assets = form ? all.filter(asset => form.assetIds.includes(asset.refId)) : all;
  if (!assets.length) return { message: "请打开参考节点，上传并选择本次要使用的照片，再推进工作流。" };
  const run = request.state.run as WorkflowRun;
  const strict = run.preset === "replication";
  if (strict && !assets.some(asset => asset.facing === "front")) return { message: "请上传并选择一张正面的参考照片。" };
  // The model can propose a checklist for an unedited batch. Prepared selections and calibration take precedence.
  if (strict && !form?.authored) {
    const resolved = await resolveModelInput?.({ ...request, defaultInput: undefined }, signal);
    checkProjectLiveScope(scope);
    if (resolved && !("message" in resolved)) {
      const current = await readWorkflowReadStamp(expectedProjectId, scope);
      checkProjectLiveScope(scope);
      if (current?.head.generation !== expectedRevision || current.runVersion !== expectedRunVersion) {
        throw Object.assign(new Error("工作流已改变，请重新读取进度后再推进。"), { code: "workflow_conflict" });
      }
      const pack = resolved.input.pack as { references?: { refId?: string }[] } | undefined;
      const allowed = new Set(assets.map(asset => asset.refId));
      if (Array.isArray(pack?.references) && pack.references.length === allowed.size &&
          pack.references.every(ref => ref && allowed.delete(ref.refId ?? ""))) return resolved;
      return { message: "模型须使用本次已选照片生成参考包。" };
    }
  }
  try {
    return { command, input: prepareReplicationReferenceInput(assets, { ...form?.options, strict }) };
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error) };
  }
}

function matchesPrepared(binding: WorkflowAdvanceBinding, initial: WorkflowRun) {
  return binding.runId === initial.runId && binding.expectedRunVersion === initial.runVersion;
}

export function bindWorkflowBoardAdvance(actions: WorkflowBoardActions) {
  return { transport: workflowAdvanceTransport(actions.call, "user", actions.readAdvanceScope),
    bindReadScope: actions.bindReadScope, resolveModelInput: actions.readModelInput() };
}

export function driveWorkflowBoard({ transport, bindReadScope, resolveModelInput }: ReturnType<typeof bindWorkflowBoardAdvance>,
  initial: WorkflowRun, signal: AbortSignal, prepared?: BoardPreparedInput, reference?: BoardReferenceDraft) {
  let firstRead = true;
  return advanceWorkflow({
    ...transport, signal,
    async read(signal, query) {
      const state = await transport.read(signal, query);
      if (firstRead) {
        firstRead = false;
        const run = state.run as WorkflowRun | null | undefined;
        if (run?.runId !== initial.runId || run.runVersion !== initial.runVersion) {
          throw Object.assign(new Error("工作流已改变，请重新读取进度后再推进。"), { code: "workflow_conflict" });
        }
      }
      return state;
    },
    async resolveInput(request, signal) {
      const execute = request.commands.find(command => command.action === "execute" && command.nodeId === prepared?.nodeId);
      if (prepared && execute && matchesPrepared(request.binding, initial)) return { command: execute, input: prepared.input };
      const referenceInput = await resolveBoardReference(request, signal, reference, bindReadScope, resolveModelInput);
      if (referenceInput || request.defaultInput) return referenceInput;
      return resolveModelInput?.(request, signal);
    },
  });
}

const stopText: Record<WorkflowAdvanceResult["reason"], string> = {
  completed: "工作流已完成。",
  no_run: "请先创建工作流。",
  human: "请打开当前节点，处理需要人工决定的事项。",
  input_required: "请在当前节点填写所需输入，或在 Agent 面板连接模型并填写任务。",
  blocked: "请检查当前节点的前置连接和状态，再推进。",
  conflict: "请重新读取状态并检查当前工程与选区后继续。",
  budget: "已达到推进或重试上限。请检查当前节点的反馈和剩余次数。",
  timeout: "推进超时。请检查连接后从已保存的进度继续。",
  no_progress: "当前节点没有产生新进度。请检查节点反馈后继续。",
  cancelled: "推进已取消，可从已保存的进度继续。",
  error: "请检查当前节点反馈，重新读取后再推进。",
};

export function workflowAdvanceNotice({ reason, nodeId, message, required }: WorkflowAdvanceResult) {
  const fields = required?.length ? `需要提供 ${required.join("、")}。` : undefined;
  return [nodeId, message, fields, stopText[reason]].filter(Boolean).join(" ");
}
