import { integerInRange } from "../../../../../packages/core/src/workflowNumbers";
import { emptyInspection } from "../../../../../packages/project-file/src/inspection";
import type { AgentNavigationCommand, AgentNavigationTool, AutoTour } from "../../agentNavigation";
import type { AgentEditor, ConfirmedBuildContext } from "../buildSnapshot";
import type { AgentBuildBinding } from "../useAgentScope";
import { matchesBuildGuards } from "./guards";
import {
  bindAgentSceneWrite, commitAgentOperation, emptyAgentDiff, AgentProjectWriteUnknown,
} from "../../projectStore/agentWrites.ts";
import { stageProjectAttachmentChanges } from "../../projectStore/assets.ts";
import type { AgentEffectScope, OperationContext } from "../../agentOperations";
import { readAgentSettlement } from "./settlement.ts";
import { ProjectWriteSupersededError } from "../../projectWriteSet.ts";

type Navigation = typeof import("../../agentNavigation");
type NavigationScene = Parameters<Navigation["checkAgentTour"]>[0];
type Inspection = typeof emptyInspection;
type NavigationEditor = {
  agent: Pick<AgentEditor["agent"], "setView">;
  circuit: AgentEditor["circuit"];
  viewport: Pick<AgentEditor["viewport"], "agentNavigation">;
};

function formatTour(navigation: Navigation, scene: NavigationScene, route: NonNullable<Inspection["route"]>) {
  const { legs, seconds } = navigation.tourTiming(route);
  const { collisions } = navigation.checkAgentTour(scene, route);
  return { route: { stops: route.length, seconds: Math.ceil(seconds), legs: legs.map(leg => ({
    label: leg.stop.label ?? null, travelSeconds: Math.round(leg.travel * 10) / 10, holdSeconds: leg.hold,
    departure: leg.departure, arrival: leg.arrival, end: leg.end,
  })) }, ...(collisions.length && { collisions: collisions.slice(0, 16) }) };
}

async function saveNavigation(build: AgentBuildBinding, context: ConfirmedBuildContext, navigation: Navigation,
  scene: NavigationScene, saved: Inspection, name: "navigation.set_spawn" | "navigation.set_tour", args: Record<string, unknown>, locked: () => boolean,
  keyed?: OperationContext) {
  if (locked() || !matchesBuildGuards(args, context)) throw new Error("工程或协作范围已改变，请重新读取。");
  if (context.finished) throw new Error("协作已结束，请等待用户提交新请求。");
  const entry = name === "navigation.set_spawn" && args.spawn !== null ? navigation.resolveAgentSpawn(scene, args.spawn) : null;
  const route = name === "navigation.set_tour" && args.stops !== null ? navigation.agentTourPlan(args.stops, scene.size) : undefined;
  const inspection = name === "navigation.set_spawn" ? { ...saved, spawn: entry?.spawn } : { ...saved, route };
  const operation = build.handle.beginOperation("正在保存漫游设置", { saving: true });
  let committed = false;
  try {
    const payload = name === "navigation.set_spawn" ? { spawn: entry?.spawn ?? null, ...(entry && { feet: entry.feet }) } :
      route ? formatTour(navigation, scene, route) : { route: null };
    if (!keyed?.authority) throw new Error("Saving navigation requires a keyed Agent operation.");
    const { head } = context.projectScene;
    const result = { projectId: head.id, revision: head.generation + 1, contextRevision: context.contextRevision, ...payload };
    const authority = bindAgentSceneWrite(keyed.authority, operation.scope, build.handle.id, context, () => build.readBuild(true));
    const durable = await commitAgentOperation(head, keyed.authority.owner, keyed.key, context,
      { diff: emptyAgentDiff(head, keyed.key), operation: { kind: "update", updated: Date.now(), size: { kind: "keep" },
        stageAttachments: (session, signal) => stageProjectAttachmentChanges(session, { inspection }, { signal }) } },
      { digest: keyed.digest, receipt: { ...keyed.receipt, scope: "durable", status: "committed" }, result }, authority);
    committed = true;
    if (!durable.replayed) {
      const settlement = await readAgentSettlement(keyed.authority, operation.scope, durable);
      if (settlement.superseded) throw new ProjectWriteSupersededError(null);
      await operation.refresh(undefined, { signal: keyed.authority.signal ?? build.handle.signal,
        expected: settlement.expected, verifyCurrent: keyed.authority.verify });
    }
    operation.verify();
    keyed.authority.beforeDelivery?.(async () => build.verify());
    return durable.operation?.result ?? result;
  } catch (error) {
    if (committed || error instanceof AgentProjectWriteUnknown || error instanceof ProjectWriteSupersededError) operation.refreshAfterRelease();
    throw error;
  } finally { operation.release(); }
}

function savedTour(navigation: Navigation, context: ConfirmedBuildContext, route: Inspection["route"]) {
  const measured = route ? navigation.tourTiming(route) : undefined;
  return { projectId: context.projectId, revision: context.revision, schemaVersion: 1, stops: route ?? null,
    seconds: measured?.seconds ?? 0, timeline: measured?.legs.map((leg, index) => ({
      index, label: leg.stop.label ?? null, departure: leg.departure, arrival: leg.arrival, end: leg.end,
    })) ?? [] };
}

function navigationCommand(session: string, navigation: Navigation, scene: NavigationScene, saved: Inspection,
  name: "navigation.walk" | "navigation.play_tour", args: Record<string, unknown>): AgentNavigationCommand {
  const ticket = { id: crypto.randomUUID(), session };
  if (name === "navigation.walk") return { ...ticket, kind: "walk", walk: navigation.chooseAgentWalk(scene, saved.spawn) };
  const kind = args.kind ?? "route";
  if (kind !== "route" && !["orbit", "flyover", "reveal", "cutaway"].includes(String(kind))) throw new Error("未知导览类型。");
  const seconds = args.seconds ?? 14;
  if (!integerInRange(seconds, 4, 60)) throw new Error("自动导览需为 4 至 60 秒。");
  if (kind === "route" && !saved.route) throw new Error("尚无已保存的导览路线。");
  const motion = kind === "route" ? navigation.authoredTourMotion(saved.route!) : navigation.automaticTour(scene, kind as AutoTour, seconds);
  return { ...ticket, kind: "tour", motion, record: args.record === true, offscreen: kind === "route" };
}

async function playNavigation(build: AgentBuildBinding, revision: number, editor: NavigationEditor, command: AgentNavigationCommand,
  saved: Inspection, args: Record<string, unknown>, writer?: AgentEffectScope) {
  if (command.kind === "tour" && command.record && !writer) throw new Error("Recording requires the guarded file operation.");
  const { agentNavigation } = editor.viewport;
  if (!agentNavigation.current) {
    editor.agent.setView("3d");
    const until = performance.now() + 4500;
    while (!agentNavigation.current && performance.now() < until) {
      await new Promise<void>(resolve => setTimeout(resolve, 30));
      build.verify();
    }
  }
  const live = writer ? writer.readBuild() : build.readBuild();
  if (live.revision !== revision || !matchesBuildGuards(args, live)) throw new Error("工程已改变，请重新检查路线。");
  if (!agentNavigation.current) throw new Error("三维视图未能打开。");
  agentNavigation.current(command);
  if (command.kind === "walk") return { status: "walking", source: command.walk.source, feet: command.walk.feet, spawn: saved.spawn ?? null,
    note: "The camera enters walk mode. Click the viewport to capture the mouse; Escape exits." };
  return command.record && command.offscreen ? { status: "rendering", note: "The cancellable offline export downloads a 1920 × 1080 MP4 at 30 fps." }
    : { status: "playing", tour: { kind: args.kind ?? "route", record: command.record, seconds: args.seconds ?? 14, nonce: 0 },
      note: "The tour plays in the viewport. Click the view, press Escape, or use Stop to end it." };
}

export async function runNavigationCommand(build: AgentBuildBinding, name: AgentNavigationTool, args: Record<string, unknown>,
  editor: NavigationEditor, locked: () => boolean, keyed?: OperationContext, writer?: AgentEffectScope): Promise<unknown> {
  const read = () => writer ? writer.readBuild() : build.readBuild();
  const initial = read();
  if (name === "navigation.redstone") {
    const result = await editor.circuit.command(args);
    build.verify();
    return result;
  }
  const navigation = await import("../../agentNavigation");
  const context = read();
  if (context.revision !== initial.revision) throw new Error("工程已改变，请重新检查路线。");
  const saved = build.handle.readProject()?.inspection ?? emptyInspection;
  const scene = { size: context.size, query: context.query };
  if (name === "navigation.set_spawn" || name === "navigation.set_tour") {
    return saveNavigation(build, context, navigation, scene, saved, name, args, locked, keyed);
  }
  if (name === "navigation.tour") return savedTour(navigation, context, saved.route);
  if (name === "navigation.check_tour") {
    const route = args.stops === undefined ? saved.route : navigation.agentTourPlan(args.stops, scene.size);
    if (!route) throw new Error("尚无导览，请提供镜头点或先保存一条路线。");
    return { revision: context.revision, ...navigation.checkAgentTour(scene, route) };
  }
  const command = navigationCommand(build.handle.id, navigation, scene, saved, name, args);
  return playNavigation(build, context.revision, editor, command, saved, args, writer);
}
