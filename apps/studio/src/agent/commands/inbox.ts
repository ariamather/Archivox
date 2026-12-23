import { clipBoundsFromBox, type SceneBlock } from "../../../../../packages/core/src/index";
import { integerInRange } from "../../../../../packages/core/src/workflowNumbers";
import { buildPublishHost, inboxToolError, unreadRequestExcerpt, waitForInboxInput, type InboxTool } from "../../agentInbox";
import { inboxImageResult, prepareInboxPhotos } from "../../agentInboxMedia";
import { acknowledgeInboxRequests, appendInboxCard, completeInboxRequests, finishInbox, type InboxCard, type InboxState } from "../../agentInboxStorage";
import type { AgentEffectScope } from "../../agentOperations.ts";
import { agentRequestUpdates, announceAgentUpdate } from "../../agentNotes";
import { buildSelectionBounds, displayedBuildRequests, readBuildContextTool } from "../../buildContext";
import { addBuildRequest, captureBuildRequest, readBuildRequest, readBuildRequestPhotos, readBuildRequests,
  type BuildRequestCursor, type BuildRequestSummary } from "../../buildRequests";
import type { BuildSelection } from "@voxel/workflow-kernel/buildInspection";
import type { ConfirmedBuildContext } from "../buildSnapshot";
import type { useAgentInbox } from "../useAgentInbox";
import type { AgentBuildBinding, useAgentScope } from "../useAgentScope";
import { matchesBuildGuards } from "./guards";

type Inbox = Pick<ReturnType<typeof useAgentInbox>, "read" | "publish" | "refresh" | "seen">;
type Scope = Pick<ReturnType<typeof useAgentScope>, "advance" | "subscribe">;
type InboxCommand = { build: AgentBuildBinding; inbox: Inbox; scope: Scope; signal?: AbortSignal };
type InboxWriteCommand = InboxCommand & { writer: AgentEffectScope; verifyWrite: () => void };
const changed = () => inboxToolError("project_changed", "The paired project changed.");

async function refreshRequests({ build, inbox }: Pick<InboxCommand, "build" | "inbox">, projectId: string) {
  if (build.isCurrent()) await inbox.refresh(projectId, build.handle);
  announceAgentUpdate(agentRequestUpdates, projectId);
}

export async function loadBuildRequest(build: AgentBuildBinding, requestId: string) {
  const { projectId } = build.readEdit();
  const request = await readBuildRequest(projectId, requestId);
  build.verify();
  return request;
}

export async function loadOlderBuildRequests(build: AgentBuildBinding, before: BuildRequestCursor) {
  const { projectId } = build.readEdit();
  const page = await readBuildRequests(projectId, before);
  build.verify();
  return page;
}

export async function submitBuildRequest(command: InboxCommand, reference: BuildSelection | null, text: string, files: readonly File[]) {
  const { build, inbox, scope } = command;
  const context = build.readBuild();
  const referenced: SceneBlock[] = [];
  const bounds = buildSelectionBounds(reference);
  if (bounds) context.query.forEachInBounds(clipBoundsFromBox(bounds), block => referenced.push(block));
  const captured = captureBuildRequest(context.projectId, text, reference, { revision: context.revision, blocks: referenced });
  const photos = await prepareInboxPhotos(files);
  build.verify();
  const { summary, inbox: state } = await addBuildRequest(captured, photos);
  if (build.isCurrent()) {
    const previous = inbox.read();
    const requests = [...previous.requests.filter(item => item.id !== summary.id), summary]
      .sort((a, b) => a.created - b.created || a.id.localeCompare(b.id));
    const total = previous.total === undefined ? undefined : previous.total + requests.length - previous.requests.length;
    const pending = [...(previous.pending ?? []), summary].slice(-displayedBuildRequests);
    inbox.publish({ requests: requests.slice(-displayedBuildRequests), total, pending, pendingTotal: pending.length, inbox: state });
    scope.advance(reference);
  }
  void refreshRequests(command, context.projectId);
  build.verify();
}

function updateSettledRequests({ inbox, scope }: InboxCommand, settled: BuildRequestSummary[], state: InboxState) {
  const prior = inbox.read();
  const rows = new Map(settled.map(item => [item.id, item]));
  const pending = prior.pending?.filter(item => !rows.has(item.id));
  inbox.publish({ ...prior, inbox: state, requests: prior.requests.map(item => rows.get(item.id) ?? item), pending,
    pendingTotal: prior.pendingTotal === undefined ? pending?.length : Math.max(0, prior.pendingTotal - settled.length) });
  scope.advance();
}

export async function finishCollaboration(command: InboxCommand) {
  const { projectId } = command.build.readEdit();
  const { inbox, cancelled } = await finishInbox(projectId);
  if (command.build.isCurrent()) updateSettledRequests(command, cancelled, inbox);
  await refreshRequests(command, projectId);
  command.build.verify();
}

export async function openInboxPublish(build: AgentBuildBinding, card: Extract<InboxCard, { kind: "publish" }>) {
  const { projectId, generation } = build.readEdit();
  const host = buildPublishHost();
  if (!host || !await host.signedIn()) throw new Error("请先登录当前工作台的画廊。");
  if (build.readEdit().generation !== generation || generation !== card.revision) {
    throw new Error("建筑已更新，请重新检查后再建议发布。");
  }
  await host.openPublishDialog({ projectId, revision: generation, name: card.name, reason: card.reason });
  build.verify();
}

async function waitForInput({ build, scope, signal }: InboxCommand, args: Record<string, unknown>) {
  if (!integerInRange(args.afterContextRevision, 0) || args.timeoutMs !== undefined && !integerInRange(args.timeoutMs, 1, 10_000)) {
    return inboxToolError("invalid_request", "Invalid collaboration cursor or timeout.");
  }
  const status = await waitForInboxInput(args.afterContextRevision, Number(args.timeoutMs ?? 10_000), build.readInbox, scope.subscribe, signal);
  const latest = build.readInbox();
  if (!latest) return { status: "project_changed" };
  if (status === "project_changed" || status === "cancelled") return { status };
  return { status, ...readBuildContextTool("scene_context", { marks: args.marks }, latest) };
}

async function viewRequestImages({ build, signal }: InboxCommand, projectId: string, requestId: unknown) {
  const result = typeof requestId === "string" && await readBuildRequestPhotos(projectId, requestId);
  if (!build.isCurrent()) return changed();
  signal?.throwIfAborted();
  if (!result) return inboxToolError("request_not_found", "The request does not belong to the active project.");
  if (!result.photos.length) return inboxToolError("request_has_no_photos", "This request has no attached photos.");
  const response = await inboxImageResult(result.request, result.photos, signal);
  signal?.throwIfAborted();
  return build.isCurrent() ? response : changed();
}

function validRequestIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 16 && ids.every(id => typeof id === "string") &&
    new Set(ids).size === ids.length;
}

async function completeRequests(command: InboxWriteCommand, context: ConfirmedBuildContext, args: Record<string, unknown>) {
  const { build, inbox } = command;
  if (context.finished) return inboxToolError("collaboration_finished", "Wait for a new user request before completing work.");
  if (!matchesBuildGuards(args, context)) return inboxToolError("stale_context", "Read fresh state and context before completing requests.");
  const { ids } = args;
  if (!validRequestIds(ids)) return inboxToolError("invalid_requests", "Provide 1–16 distinct request IDs.");
  const prior = inbox.read().inbox;
  const completed = await completeInboxRequests(context.projectId, ids, prior?.version ?? 0, command.verifyWrite);
  if (build.isCurrent() && prior) updateSettledRequests(command, completed, { ...prior, version: prior.version + 1, live: true });
  await refreshRequests(command, context.projectId);
  command.signal?.throwIfAborted();
  const latest = build.readInbox();
  return latest ? readBuildContextTool("scene_state", {}, latest) : changed();
}

async function postCard(command: InboxWriteCommand, projectId: string, card: InboxCard) {
  command.signal?.throwIfAborted();
  if (!command.build.isCurrent()) return changed();
  const shown = await appendInboxCard(projectId, card, command.verifyWrite);
  if (shown) await refreshRequests(command, projectId);
  command.signal?.throwIfAborted();
  if (!command.build.isCurrent()) return changed();
  return shown ? { shown } : { shown, reason: "already_offered" };
}

function postUpdate(command: InboxWriteCommand, projectId: string, args: Record<string, unknown>) {
  const text = args.text;
  const next = args.next ?? [];
  if (typeof text !== "string" || !text.trim() || text.length > 600 || !Array.isArray(next) ||
      next.length > 5 || next.some(item => typeof item !== "string" || !item.trim() || item.length > 120)) {
    return inboxToolError("invalid_update", "Use a short progress update and up to five short next steps.");
  }
  return postCard(command, projectId, { kind: "update", id: crypto.randomUUID(), created: Date.now(), text, next });
}

async function suggestPublish(command: InboxWriteCommand, context: ConfirmedBuildContext, args: Record<string, unknown>) {
  if (context.query.blockCount < 30) return inboxToolError("build_too_small", "The gallery takes builds of at least 30 blocks.");
  const host = buildPublishHost();
  if (!host) return { shown: false, reason: "gallery_unavailable" };
  const signedIn = await host.signedIn();
  command.signal?.throwIfAborted();
  if (!command.build.isCurrent()) return changed();
  if (!signedIn) return { shown: false, reason: "not_signed_in" };
  if (command.writer.readBuild().revision !== context.revision) {
    return inboxToolError("stale_revision", "The build changed. Check it again before suggesting publication.");
  }
  const name = typeof args.name === "string" ? args.name.trim() : context.title.slice(0, 80);
  const reason = typeof args.reason === "string" ? args.reason.trim() : undefined;
  if (!name || name.length > 80 || reason !== undefined && (!reason || reason.length > 240)) {
    return inboxToolError("invalid_publish_suggestion", "Use a name of at most 80 characters and a short reason.");
  }
  return postCard(command, context.projectId, { kind: "publish", id: crypto.randomUUID(), created: Date.now(), name, reason,
    revision: context.revision });
}

export async function runInboxCommand(command: InboxCommand, name: InboxTool, args: Record<string, unknown>, writer?: AgentEffectScope): Promise<unknown> {
  const context = writer ? writer.readBuild() : command.build.readBuild();
  command.signal?.throwIfAborted();
  if (name === "inbox.wait") return waitForInput(command, args);
  if (name === "inbox.images") return viewRequestImages(command, context.projectId, args.requestId);
  if (!writer) throw new Error("The inbox effect requires the original held project writer.");
  const write = { ...command, writer, verifyWrite() {
    const live = writer.readBuild();
    if (!matchesBuildGuards(args, live) || args.expectedSelectionRevision !== undefined && args.expectedSelectionRevision !== live.selectionRevision) {
      throw new Error("协作上下文已更改，请重新读取。");
    }
  } };
  switch (name) {
    case "inbox.complete": return completeRequests(write, context, args);
    case "inbox.post": return postUpdate(write, context.projectId, args);
    case "inbox.suggest_publish": return suggestPublish(write, context, args);
  }
}

export async function decorateInboxResult(command: InboxCommand, name: string, result: unknown, owner: string) {
  const context = command.build.readInbox();
  const value = result && typeof result === "object" && !Array.isArray(result) ? result as Record<string, unknown> : { result: result ?? null };
  if (!context || "error" in value || name === "inbox.complete") return result;
  const seen = command.inbox.seen(owner);
  const pending = (context.requests ?? []).filter(request => !seen.has(request.id));
  const explicit = name === "scene_context" || name === "inbox.wait" || name === "inbox.images";
  const delivered = explicit ? pending.filter(request =>
    request.id === value.requestId || Array.isArray(value.requests) && value.requests.some(item => item?.id === request.id)) : pending;
  if (!delivered.length) return result;
  for (const request of delivered) seen.add(request.id);
  try {
    await acknowledgeInboxRequests(context.projectId, delivered.map(request => request.id));
    void refreshRequests(command, context.projectId);
  } catch {
    for (const request of delivered) seen.delete(request.id);
  }
  const latest = command.build.readInbox();
  if (!latest || latest.projectId !== context.projectId || explicit) return result;
  return { ...value, newRequests: delivered.map(unreadRequestExcerpt),
    newRequestsHint: "Read the requests and their references with scene_context before adapting the work." };
}
