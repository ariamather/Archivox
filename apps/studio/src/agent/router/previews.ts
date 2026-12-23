import type { EditGuards, EditTarget } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { releaseEditCandidate, type PrepareEditInput, type VoxelEdit } from "../../agentEditCandidates.ts";
import type { PreparedAgentScene } from "../../projectStore/agentWrites.ts";
import { commitCandidate, prepareCandidate, programHost } from "./editActions.ts";
import { agentAuthority } from "./edits.ts";
import { buildKey } from "./scope.ts";
import type { Handler, Preview, RouteModel, ToolCall } from "./types.ts";

type Route = Parameters<Handler>[0];
type Draft = { previewId: string; diff: PreparedAgentScene["diff"] };
type Guarded = Record<string, unknown> & { opId: string; guards: EditGuards };

export function previewKey(item: Pick<Preview, "selectionBound">, model: RouteModel) {
  return item.selectionBound ? model.scopeKey : buildKey(model.buildContext);
}

export function forgetPreview(item: Preview) {
  // The staged item owns this in-memory candidate even after its connection has retired.
  try { releaseEditCandidate({ ...item.authority, verify() {} }, item.previewId); }
  catch { /* The candidate was already invalidated or committed. */ }
}

export function ownsPreview(item: Preview, call: ToolCall) {
  return item.owner === call.owner && item.connection === call.connection && item.authority.windowId === call.operationWindowId;
}

function show(route: Route, draft: Draft, kind: Preview["kind"], selectionBound: boolean, reviewOperations = false) {
  const { call, previews, workspace } = route;
  const { previewId, diff } = draft;
  expectPreviewSlot(route);
  const previous = previews.staged.current;
  const item = {
    previewId, kind, diff, selectionBound, owner: call.owner, connection: call.connection,
    commitId: previous?.previewId === previewId ? previous.commitId : crypto.randomUUID(),
    authority: agentAuthority(call, workspace.model.buildContext.projectId),
    scopeKey: previewKey({ selectionBound }, workspace.model),
    review: reviewOperations && call.intent.kind === "proposal" ? call.intent.review : undefined,
  } as Preview;
  previews.staged.current = item;
  previews.show(item);
  const { operationId, ...review } = diff;
  return { ...draft, diff: review };
}

function expectPreviewSlot({ call, previews }: Route) {
  if (previews.staged.current && !ownsPreview(previews.staged.current, call)) {
    throw new Error("另一个协作入口已有待处理的预览。");
  }
}

function voxelEdit(kind: VoxelEdit["kind"], input: Guarded): VoxelEdit {
  const { opId, guards, ...payload } = input;
  if (kind === "material" || kind === "cells") return payload.edit as VoxelEdit;
  return { kind, ...payload } as VoxelEdit;
}

export function preparePreview(kind: VoxelEdit["kind"]): Handler {
  return async (route, args) => {
    expectPreviewSlot(route);
    const { opId, guards } = args as Guarded;
    const input: PrepareEditInput = { opId, guards, edit: voxelEdit(kind, args as Guarded) };
    const draft = await prepareCandidate(route.call, input);
    route.call.verify();
    return show(route, draft, kind === "cells" || kind === "operations" ? "build" : kind, kind !== "operations", kind === "operations");
  };
}

export function prepareProgramPreview(kind: "program" | "import"): Handler {
  return async (route, args) => {
    expectPreviewSlot(route);
    const host = programHost(route.call);
    const { prepareAgentProgram, prepareAgentImport } = await import("../../agentPrograms.ts");
    const draft = kind === "program" ? await prepareAgentProgram(host, args as Parameters<typeof prepareAgentProgram>[1])
      : await prepareAgentImport(host, args as Parameters<typeof prepareAgentImport>[1]);
    route.call.verify();
    return show(route, draft, "build", false);
  };
}

export const commitPreview: Handler = async ({ call, previews, beforeDelivery }, args) => {
  const input: EditTarget = { opId: args.opId as string, previewId: args.previewId as string };
  const staged = previews.staged.current;
  const item = staged && ownsPreview(staged, call) && staged.previewId === input.previewId ? staged : undefined;
  const publish = item && previews.beginApply();
  try {
    const invocation = call.intent.kind === "applyPreview" && item ? { ...call, owner: item.authority.owner } : call;
    const result = await commitCandidate(invocation, input, beforeDelivery);
    call.verify();
    if (item && previews.staged.current === item) previews.discard();
    if (item && publish && result.legacy) publish(item, result.legacy, result.receipt.opId);
    return { ...result.program, receipt: result.receipt };
  } finally {
    if (publish) previews.finishApply();
  }
};
