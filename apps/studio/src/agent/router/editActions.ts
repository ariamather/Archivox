import { capturePin } from "./readBinding.ts";
import { downloadRevision } from "../pinnedCapture.ts";
import { checkEditGuards, editError, type EditGuards, type EditReceipt, type EditTarget } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { discardEdit, liveEditGuards, prepareEdit, type PrepareEditInput } from "../../agentEditCandidates.ts";
import { readEditReceipt, runAgentOperation, runSessionAgentAction, type AgentEffectScope, type AgentEffectWriter } from "../../agentOperations.ts";
import type { AgentProgramHost } from "../../agentPrograms.ts";
import type { KeyedProjectTool } from "../../agentProjectOperations.ts";
import { agentAuthority, editHost } from "./edits.ts";
import { prepareScene, prepareViewport } from "./inspection.ts";
import type { PreparedPng } from "../../agentCapture.ts";
import type { FileSaveBoundary } from "../../projectFiles.ts";
import type { ProjectHead } from "../../projectStore/records.ts";
import { checkProjectLiveScope } from "../../projectStore/scope.ts";
import { matchesSavedHead } from "../../projectWriteSet.ts";
import type { Handler, ToolCall } from "./types.ts";

type Route = Parameters<Handler>[0];
type GuardedInput = Record<string, unknown> & { opId: string; guards: EditGuards };

export function prepareCandidate(call: ToolCall, input: PrepareEditInput) {
  return prepareEdit({ ...editHost(call, call.verify().model.buildContext.projectId), signal: call.signal }, input);
}

export function commitCandidate(call: ToolCall, input: EditTarget, beforeDelivery: Route["beforeDelivery"]) {
  const workspace = call.verify();
  const authority = { ...agentAuthority(call, workspace.model.buildContext.projectId), signal: call.signal, beforeDelivery };
  return workspace.tools.commitCandidate(call.session, authority, input);
}

export async function discardCandidate(call: ToolCall, input: EditTarget) {
  return discardEdit({ ...editHost(call, call.verify().model.buildContext.projectId), signal: call.signal }, input);
}

export function lookupReceipt(call: ToolCall, input: { opId: string }) {
  return readEditReceipt({ ...agentAuthority(call, call.verify().model.buildContext.projectId), signal: call.signal }, input);
}

export function programHost(call: ToolCall): AgentProgramHost {
  const host = editHost(call, call.verify().model.buildContext.projectId);
  return { ...host, signal: call.signal };
}

export function runKeyedProject(call: ToolCall, name: KeyedProjectTool, args: GuardedInput, beforeDelivery: Route["beforeDelivery"]) {
  const workspace = call.verify();
  const authority = { ...agentAuthority(call, workspace.model.buildContext.projectId), signal: call.signal, beforeDelivery };
  return workspace.tools.runProjectTool(call.session, name, args, call.transferTo, authority);
}

const durableActions = {
  "construction.set_components": "construction.set_components",
  "navigation.set_spawn": "navigation.set_spawn",
  "navigation.set_tour": "navigation.set_tour",
} as const;

export function runKeyedSceneWrite(call: ToolCall, name: keyof typeof durableActions, input: GuardedInput, beforeDelivery: Route["beforeDelivery"]) {
  const host = { ...programHost(call), beforeDelivery };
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

function runSessionEffect(route: Route, name: keyof typeof sessionActions, args: Record<string, unknown>,
  selectionRevision: number | undefined, writer?: AgentEffectScope) {
  const { call } = route;
  const { tools } = call.verify();
  if (name === "construction.set_selection" || name === "construction.set_view") {
    const change = () => tools.runStructureTool(call.session, name, args);
    return route.applyScopedChange ? route.applyScopedChange(change) : change();
  }
  if (name === "navigation.walk" || name === "navigation.play_tour" || name === "navigation.redstone") {
    return tools.runNavigationTool(call.session, name, args, undefined, writer);
  }
  const run = () => tools.runInboxTool(call.session, name, { ...args, expectedSelectionRevision: selectionRevision }, call.signal, writer);
  return name === "inbox.complete" && call.local ? route.captureInbox(call, run) : run();
}

export function runKeyedSessionWrite(route: Route, name: keyof typeof sessionActions, input: GuardedInput) {
  const { call } = route;
  const host = programHost(call);
  const { opId, guards, ...params } = structuredClone(input);
  const args = { ...params, expectedProjectId: guards.projectId, expectedRevision: guards.revision, expectedContextRevision: guards.contextRevision };
  const mode = route.leaf.effect === "external" ? "external" : "session";
  return runSessionAgentAction(host, { opId, action: sessionActions[name], args: input }, mode,
    (_key, writer) => runSessionEffect(route, name, args, guards.selectionRevision, writer),
    () => checkEditGuards(guards, liveEditGuards(host.read())), effectWriter(call));
}

function effectWriter(call: ToolCall, purpose?: "render"): AgentEffectWriter {
  return use => call.verify().tools.withAgentEffectWriter(call.session, call.signal, use, purpose);
}

type SavedRender = Awaited<ReturnType<PreparedPng["save"]>> & { replayed?: true };

export async function renderDownload(route: Route,
  input: Record<string, unknown> & { opId: string; revision?: number; source: "scene" | "viewport"; download: true }) {
  const { opId, revision, source, ...opts } = structuredClone(input);
  const { call } = route;
  const pin = capturePin(route);
  const authority = { ...agentAuthority(call, pin.scope.projectId), signal: call.signal };
  let prepared: PreparedPng | undefined;
  let receipt: EditReceipt | undefined;
  let readHeldHead: (() => ProjectHead) | undefined;
  let started = false;
  async function prepare() {
    const { model: { buildContext: build } } = pin;
    pin.verify();
    checkEditGuards({ projectId: authority.projectId, revision: downloadRevision(input, build.revision), contextRevision: build.contextRevision }, liveEditGuards({ build }));
    const capture = { ...route, pin };
    prepared = source === "scene" ? await prepareScene(capture, { ...opts, expectedRevision: revision })
      : await prepareViewport(capture, revision);
    await prepared.verify();
  }
  function heldHead() {
    const head = readHeldHead?.();
    if (!head || !matchesSavedHead(head, pin.snapshot.head)) {
      throw editError("stale_guards", "The export project changed.");
    }
    return head;
  }
  function begin() {
    authority.verify();
    heldHead();
    started = true;
  }
  const withWriter: AgentEffectWriter = use => effectWriter(call, "render")(async (scope, readHead) => {
    readHeldHead = readHead;
    try { return await use(scope, readHead); }
    finally { readHeldHead = undefined; }
  });
  try {
    const result = await runSessionAgentAction<SavedRender>(authority, { opId, action: "scene_render", args: input }, "external", {
      save: (claim, scope) => prepared!.save(() => claim(heldHead()), begin,
        authority.desktopEvent && { event: authority.desktopEvent, scope }),
      started: () => started,
    }, prepare, withWriter, saved => { receipt = saved; });
    return { ...await prepared?.read(), ...result, receipt: { ...receipt, replayed: result.replayed === true } };
  } finally {
    prepared?.release();
  }
}

export async function exportDownload({ call }: Route, input: Record<string, unknown> & { opId: string; revision: number }) {
  const { opId, revision, ...opts } = structuredClone(input);
  const host = programHost(call);
  const operation = { opId, action: "project.export", args: input };
  const writer = effectWriter(call);
  const run = (fileSave: FileSaveBoundary) => call.verify().tools.runProjectTool(call.session, "project.export",
    { ...opts, expectedRevision: revision }, call.transferTo, { ...host, fileSave });
  const check = () => {
    const { build } = host.read();
    checkEditGuards({ projectId: host.projectId, revision, contextRevision: build.contextRevision }, liveEditGuards({ build }));
  };
  if (opts.format !== "voxelproj") return runSessionAgentAction(host, operation, "external", (_, scope) => {
    if (!scope) throw new Error("The file export requires the original held writer.");
    return run({ async prepare() { scope.verifyCurrent(); host.verify(); }, begin() { scope.verifyCurrent(); host.verify(); },
      agent: host.desktopEvent && { event: host.desktopEvent, scope } });
  }, check, writer);

  let heldHead: (() => ProjectHead) | undefined;
  let receipt: EditReceipt | undefined;
  let started = false;
  const withWriter: AgentEffectWriter = use => writer(async (scope, readHead) => {
    heldHead = readHead;
    try { return await use(scope, readHead); }
    finally { heldHead = undefined; }
  });
  const result = await runSessionAgentAction(host, operation, "external", {
    save(claim, scope) {
      function verify() {
        checkProjectLiveScope(scope);
        host.verify();
        if (!heldHead) throw editError("stale_guards", "The file export requires the original held writer.");
        return heldHead();
      }
      return run({
        prepare: () => claim(verify()),
        begin() { verify(); started = true; },
        agent: host.desktopEvent && { event: host.desktopEvent, scope },
      });
    },
    started: () => started,
  }, check, withWriter, saved => { receipt = saved; });
  return { ...result as Record<string, unknown>, receipt };
}
