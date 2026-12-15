import type { RetainDeliveryCheck } from "../../agentRelayDelivery.ts";
import { routeSource, type ReadPin } from "./readBinding.ts";
import type { ToolLeaf } from "../../../../relay/catalog.mjs";
import type { AgentRelayDispatch, RelayCallTransfer } from "../../agentRelayCalls.ts";
import { checkCapture, inheritCaptureDeadline } from "../../agentCapture.ts";
import { bindings } from "./bindings.ts";
import { bindCall, matchesBuild } from "./scope.ts";
import { isWorkflowAction, resolveCall, type ResolvedCall } from "./resolve.ts";
import type { BindingHost, DispatchContext, PairedRelay } from "./types.ts";

const finishedError = { code: "collaboration_finished", message: "The user finished collaboration. Wait for a new user request." };

function blockedWhenFinished(leaf: ToolLeaf) {
  return leaf.effect !== "read" && !leaf.model.afterFinish;
}

async function execute(host: DispatchContext, resolved: ResolvedCall, beforeDelivery: ReadPin["beforeDelivery"]) {
  const { call, leaf, args } = resolved;
  const source = await routeSource(resolved, beforeDelivery);
  const { workspace, scope } = source;
  const build = workspace.model.buildContext;
  if (leaf.group !== "studio" && !isWorkflowAction(leaf) && !matchesBuild(build, scope)) {
    throw new Error("工作台正在更新，请重试。");
  }
  const keyedWrite = typeof args.opId === "string";
  if (build.finished && blockedWhenFinished(leaf) && !keyedWrite) return { error: { ...finishedError } };
  return bindings[leaf.handlerKey]({ ...host, call, leaf, beforeDelivery, ...source }, args);
}

async function decorate({ call, leaf }: ResolvedCall, result: unknown) {
  const { tools } = call.verify();
  try { tools.read(call.session); }
  catch { return result; }
  const decorated = await tools.decorateInboxResult(call.session, leaf.id, result, call.owner);
  call.verify();
  return decorated;
}

export async function dispatch(host: DispatchContext, resolved: ResolvedCall, retain?: RetainDeliveryCheck) {
  const { call } = resolved;
  const checks: (() => Promise<void>)[] = [];
  const result = await execute(host, resolved, check => checks.push(check)).catch(error => {
    call.cancelTransfer();
    throw error;
  });
  // Only the call which moved the lease may return after the session switch.
  if (call.transferred()) return result;
  call.verify();
  const value = await deliver(resolved, result);
  async function verifyDelivery() {
    await Promise.all(checks.map(check => check()));
    call.verify();
  }
  await verifyDelivery();
  retain?.(verifyDelivery);
  return value;
}

function deliver(resolved: ResolvedCall, result: unknown) {
  const { call, leaf } = resolved;
  if (isWorkflowAction(leaf) || call.intent.kind === "proposal" ||
      call.intent.kind === "model" && call.intent.profile === "workflow") return result;
  return decorate(resolved, result);
}

function bindRelayCall(host: BindingHost, connection: PairedRelay, name: unknown, signal: AbortSignal, transfer?: RelayCallTransfer) {
  const call = bindCall(host, connection, { kind: "mcp" }, signal, transfer);
  if (name !== "scene_render") return call;
  inheritCaptureDeadline(signal, call.signal);
  return { ...call, verify() { checkCapture(call.signal); return call.verify(); } };
}

export function relayDispatch(host: BindingHost, router: DispatchContext, connection: PairedRelay): AgentRelayDispatch {
  return async (name, args, signal, retain, transfer) => {
    const call = bindRelayCall(host, connection, name, signal, transfer);
    return dispatch(router, resolveCall(call, name, args), retain);
  };
}
