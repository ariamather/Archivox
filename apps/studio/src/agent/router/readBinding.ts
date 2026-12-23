import type { ResolvedCall } from "./resolve.ts";
import type { Handler, ToolCall } from "./types.ts";
import { context } from "./scope.ts";

import { publicationPin } from "../../confirmedReadPin.ts";
import type { ReadPin } from "../../confirmedReadPin.ts";
export type { ReadPin } from "../../confirmedReadPin.ts";
const renderKeys = new Set(["scene_custom", "scene_direction", "scene_viewport"]);
const eligible = new Set(["scene_state", "scene_positions", "scene_box", "scene_inspect", ...renderKeys, "workflow.get"]);

function pinRead(call: ToolCall, beforeDelivery: ReadPin["beforeDelivery"], verifyWriter?: () => void): ReadPin {
  const checks: (() => Promise<void>)[] = [];
  const pin = publicationPin(() => {
    verifyWriter?.();
    return call.verify().tools.acquireConfirmedRead(call.session);
  }, check => checks.push(check));
  beforeDelivery(async () => {
    await Promise.all(checks.map(check => check()));
    pin.verify();
  });
  return pin;
}

export async function routeSource({ call, leaf }: ResolvedCall, beforeDelivery: ReadPin["beforeDelivery"]) {
  const workspace = call.verify();
  const effectRead = leaf.handlerKey === "edit_receipt" || leaf.effect === "external" && renderKeys.has(leaf.handlerKey);
  // A render save may hold its writer while other captures prepare pixels or read receipts from the confirmed scene.
  const verifyWriter = effectRead ? () => call.verify().tools.admitRenderEffectRead(call.session) : undefined;
  verifyWriter?.();
  if (renderKeys.has(leaf.handlerKey)) await readyRender(call);
  else if (!effectRead && (leaf.effect !== "read" || !eligible.has(leaf.handlerKey))) return { workspace, scope: context(call) };
  const pin = pinRead(call, beforeDelivery, verifyWriter);
  return { workspace: { ...workspace, model: pin.model }, scope: { ...pin.scope, windowSessionId: call.owner }, pin };
}

export function capturePin(route: Parameters<Handler>[0]) {
  return route.pin ?? pinRead(route.call, route.beforeDelivery, () => { context(route.call); });
}

export async function readyRender(call: ToolCall) {
  const { tools } = call.verify();
  tools.acquireConfirmedRead(call.session);
  await tools.readyRender(call.session, call.signal);
  call.verify();
}

export function verifyProviderRead({ call, leaf }: ResolvedCall, start: Parameters<Handler>[0]["scope"]) {
  const scope = leaf.effect === "read" && eligible.has(leaf.handlerKey)
    ? call.verify().tools.acquireConfirmedRead(call.session).scope : context(call);
  if (scope.projectId !== start.projectId || scope.generation !== start.generation || scope.selectionRevision !== start.selectionRevision) {
    throw new Error("选区或工程已更改，请重新读取。");
  }
}
