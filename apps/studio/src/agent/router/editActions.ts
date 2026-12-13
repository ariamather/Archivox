import { capturePin, readyRender, type ReadPin } from "./readBinding.ts";
import { downloadRevision } from "../pinnedCapture.ts";
import { checkEditGuards, type EditGuards, type EditTarget } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { discardEdit, liveEditGuards, prepareEdit, type PrepareEditInput } from "../../agentEditCandidates.ts";
import { readEditReceipt, runAgentOperation, runSessionAgentAction } from "../../agentOperations.ts";
import type { AgentProgramHost } from "../../agentPrograms.ts";
import type { KeyedProjectTool } from "../../agentProjectOperations.ts";
import { agentAuthority, editHost } from "./edits.ts";
import { prepareScene, prepareViewport } from "./inspection.ts";
import type { PreparedPng } from "../../agentCapture.ts";
import type { Handler, ToolCall } from "./types.ts";

type Route = Parameters<Handler>[0];
type GuardedInput = Record<string, unknown> & { opId: string; guards: EditGuards };

export function prepareCandidate(call: ToolCall, input: PrepareEditInput) {
  return prepareEdit(editHost(call, call.verify().model.buildContext.projectId), input);
}

export function commitCandidate(call: ToolCall, input: EditTarget) {
  const workspace = call.verify();
  const authority = agentAuthority(call, workspace.model.buildContext.projectId);
  return workspace.tools.commitCandidate(call.session, authority, input);
}

export function discardCandidate(call: ToolCall, input: EditTarget) {
  return discardEdit(editHost(call, call.verify().model.buildContext.projectId), input);
}

export function lookupReceipt(call: ToolCall, input: { opId: string }) {
  return readEditReceipt(agentAuthority(call, call.verify().model.buildContext.projectId), input);
}

export function programHost(call: ToolCall): AgentProgramHost {
  const host = editHost(call, call.verify().model.buildContext.projectId);
  return { ...host, signal: call.signal };
}

export function runKeyedProject(call: ToolCall, name: KeyedProjectTool, args: GuardedInput) {
  const workspace = call.verify();
  const authority = agentAuthority(call, workspace.model.buildContext.projectId);
  return workspace.tools.runProjectTool(call.session, name, args, call.transferTo, authority);
}

const durableActions = {
  "construction.set_components": "construction.set_components",
  "navigation.set_spawn": "navigation.set_spawn",
  "navigation.set_tour": "navigation.set_tour",
} as const;

export function runKeyedSceneWrite(call: ToolCall, name: keyof typeof durableActions, input: GuardedInput) {
  const host = editHost(call, call.verify().model.buildContext.projectId);
  const { opId, guards, ...params } = structuredClone(input);
  const args = { ...params, expectedProjectId: guards.projectId, expectedRevision: guards.revision, expectedContextRevision: guards.contextRevision };
  return runAgentOperation(host, { opId, action: durableActions[name], args: input }, async operation => {
    checkEditGuards(guards, liveEditGuards(host.read()));
    const { tools } = call.verify();
    const result = name === "construction.set_components" ? await tools.runStructureTool(call.session, name, args, operation)
      : await tools.runNavigationTool(call.session, name, args, operation);
    return { result, receipt: { ...operation.receipt, scope: "durable", status: "committed" } };
  });
}

const sessionActions = {
  "construction.set_selection": "construction.set_selection",
  "construction.set_view": "construction.set_view",
  "navigation.walk": "navigation.walk",
  "navigation.play_tour": "navigation.play_tour",
  "navigation.redstone": "navigation.redstone",
  "inbox.post": "inbox.post",
  "inbox.complete": "inbox.complete",
  "inbox.suggest_publish": "inbox.suggest_publish",
} as const;

function runSessionEffect(route: Route, name: keyof typeof sessionActions, args: Record<string, unknown>) {
  const { call } = route;
  const { tools } = call.verify();
  if (name === "construction.set_selection" || name === "construction.set_view") {
    const change = () => tools.runStructureTool(call.session, name, args);
    return route.applyScopedChange ? route.applyScopedChange(change) : change();
  }
  if (name === "navigation.walk" || name === "navigation.play_tour" || name === "navigation.redstone") {
    return tools.runNavigationTool(call.session, name, args);
  }
  const run = () => tools.runInboxTool(call.session, name, args, call.signal);
  return name === "inbox.complete" && call.local ? route.captureInbox(call, run) : run();
}

export function runKeyedSessionWrite(route: Route, name: keyof typeof sessionActions, input: GuardedInput) {
  const { call } = route;
  const host = editHost(call, call.verify().model.buildContext.projectId);
  const { opId, guards, ...params } = structuredClone(input);
  const args = { ...params, expectedProjectId: guards.projectId, expectedRevision: guards.revision, expectedContextRevision: guards.contextRevision };
  const mode = route.leaf.effect === "external" ? "external" : "session";
  return runSessionAgentAction(host, { opId, action: sessionActions[name], args: input }, mode,
    () => runSessionEffect(route, name, args), () => checkEditGuards(guards, liveEditGuards(host.read())));
}

type SavedRender = Awaited<ReturnType<PreparedPng["save"]>> & { replayed?: true };

export async function renderDownload(route: Route,
  input: Record<string, unknown> & { opId: string; revision?: number; source: "scene" | "viewport"; download: true }) {
  const { opId, revision, source, ...opts } = structuredClone(input);
  const { call } = route;
  const authority = editHost(call, call.verify().model.buildContext.projectId);
  let pin: ReadPin;
  let prepared: PreparedPng | undefined;
  let started = false;
  // Once the dialog opens, its outcome belongs to the authorized operation even if the transport expires.
  const effect = { ...authority, verify() { if (!started) authority.verify(); } };
  async function prepare() {
    await readyRender(call);
    const { build } = authority.read();
    checkEditGuards({ projectId: authority.projectId, revision: downloadRevision(input, build.revision), contextRevision: build.contextRevision }, liveEditGuards({ build }));
    pin = capturePin(route);
    const capture = { ...route, pin };
    prepared = source === "scene" ? await prepareScene(capture, { ...opts, expectedRevision: revision })
      : await prepareViewport(capture, revision);
    await prepared.verify();
  }
  function begin() {
    authority.verify();
    started = true;
  }
  try {
    const result = await runSessionAgentAction<SavedRender>(effect, { opId, action: "scene_render", args: input }, "external", {
      save: claim => prepared!.save(() => claim(pin.snapshot.head), begin),
      started: () => started,
    }, prepare);
    const receipt = await readEditReceipt(authority, { opId });
    return { ...await prepared?.read(), ...result, receipt: { ...receipt, replayed: result.replayed === true } };
  } finally {
    prepared?.release();
  }
}

export function exportDownload({ call }: Route, input: Record<string, unknown> & { opId: string; revision: number }) {
  const { opId, revision, ...opts } = structuredClone(input);
  const host = editHost(call, call.verify().model.buildContext.projectId);
  return runSessionAgentAction(host, { opId, action: "project.export", args: input }, "external", () => {
    return call.verify().tools.runProjectTool(call.session, "project.export", { ...opts, expectedRevision: revision }, call.transferTo);
  }, () => {
    const { build } = host.read();
    checkEditGuards({ projectId: host.projectId, revision, contextRevision: build.contextRevision }, liveEditGuards({ build }));
  });
}
