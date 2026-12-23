import { checkEditGuards, editError, EditOperationError, readOpId, type EditGuards } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { axes, boxSpan, containsPoint, intersects, mapPosition } from "../../../../../packages/core/src/workflowGeometry.ts";
import { sameUnitVersion } from "../../../../../packages/agent-tools/src/unit-binding.ts";
import { checkCapture } from "../../agentCapture.ts";
import { readUnitOperationEvidence, runAgentOperation, writeUnitOperation, type AgentAuthority, type OperationContext } from "../../agentOperations.ts";
import { buildWireBox, type BuildContext } from "../../buildContext.ts";
import { getNativeBridge } from "../../nativeBridge.ts";
import { hasFields, isCounter, isIdentifier, projectHeadToken, type ProjectHead } from "../../projectStore/records.ts";
import { studioProjectScope, type ProjectLiveScope } from "../../projectStore/scope.ts";
import { checkedUnitReceipt, isUnitId, publicUnitReceipt, type SiteUnitAction, type SiteUnitGrant, type UnitReceipt, type UnitReservation } from "../../projectStore/siteUnitEvidence.ts";
import { readSiteUnitHead, SiteOperation, SiteRevisionConflict } from "../../projectStore/sites.ts";
import { activeSite, requireSiteHost } from "../../site/session.ts";
import { requireSavedUnitPin, verifyUnitSiteHead } from "../../site/unitTransition.ts";
import { agentAuthority } from "../router/edits.ts";
import type { ReadPin } from "../router/readBinding.ts";
import type { ToolCall } from "../router/types.ts";
import type { SiteUnitWriter } from "../useAgentHost.ts";

type UnitArguments = { siteId: string; unitId: string; siteRev: number; guards: EditGuards; opId: string };

function readUnitArguments(args: Record<string, unknown>): UnitArguments {
  const { siteId, unitId, siteRev, guards } = args;
  if (!hasFields(args, ["siteId", "unitId", "siteRev", "guards", "opId"]) ||
      !isIdentifier(siteId) || !isUnitId(unitId) || !isCounter(siteRev) ||
      !hasFields(guards, ["projectId", "revision", "contextRevision"]) || !isIdentifier(guards.projectId, 80) ||
      !isCounter(guards.revision) || !isCounter(guards.contextRevision)) {
    throw editError("invalid_arguments", "Supply the exact Site and Unit IDs, saved Site revision and scene guards.");
  }
  return { siteId, unitId, siteRev, guards: { projectId: guards.projectId, revision: guards.revision,
    contextRevision: guards.contextRevision }, opId: readOpId(args.opId) };
}

function effectiveWrite(build: BuildContext) {
  const { projectBounds, writeRange, writeMask } = build;
  const empty = writeRange && !intersects(writeRange, projectBounds);
  const range = writeRange && !empty ? {
    min: mapPosition(axis => Math.max(writeRange.min[axis], projectBounds.min[axis])),
    max: mapPosition(axis => Math.min(writeRange.max[axis], projectBounds.max[axis])),
  } : projectBounds;
  let cells = 0;
  if (!empty && writeMask) {
    for (const key of writeMask) {
      const [x, y, z] = key.split(",").map(Number);
      if (containsPoint(range, { x, y, z })) cells++;
    }
  } else if (!empty) cells = axes.reduce((count, axis) => count * boxSpan(range, axis), 1);
  return { range: buildWireBox(range), masked: Boolean(writeMask || empty), cells,
    maskLimited: build.unitScope?.maskLimited ?? false, expandable: build.expandable === true };
}

function replayUnit(call: ToolCall, row: UnitReceipt, beforeDelivery: ReadPin["beforeDelivery"]) {
  const { siteId, unitId, siteRev: committedSiteRev, resultRef: targetProjectId } = row;
  const activeNow = () => {
    const { buildContext } = call.verify().model;
    const site = activeSite();
    if (buildContext.projectId !== targetProjectId || site?.store.frame.plan.id !== siteId ||
        site.store.frame.siteRev !== committedSiteRev) return false;
    return row.action === "site.focus_unit"
      ? site.focus === unitId && sameUnitVersion(buildContext.unitScope, site.store.binding(unitId))
      : !site.linked && !site.focus && !buildContext.unitScope;
  };
  const active = activeNow();
  beforeDelivery(async () => {
    checkCapture(call.signal);
    if (active !== activeNow()) throw editError("stale_site", "The active Unit changed. Read the current Site.");
  });
  return { siteId, unitId, targetProjectId, committedSiteRev, active, switched: false, changed: false, replayed: true,
    receipt: publicUnitReceipt(row, true) };
}

function checkSource(call: ToolCall, args: UnitArguments, unit: SiteUnitWriter, action: SiteUnitAction, head: ProjectHead) {
  checkCapture(call.signal);
  const build = unit.route.readBuild();
  checkEditGuards(args.guards, build);
  if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
  if (head.id !== build.projectId || head.generation !== build.revision || head.summary.archived) {
    throw editError("stale_guards", "Use the confirmed writable project to change Units.");
  }
  if (getNativeBridge() && (!call.desktopEvent?.editorScope || call.desktopEvent.contextRevision !== build.contextRevision)) {
    throw editError("stale_guards", "The native Agent event is missing or expired.");
  }
  const site = activeSite();
  if (action === "site.unfocus_unit" && !sameUnitVersion(build.unitScope, site?.store.binding(args.unitId))) {
    throw editError("unit_link_mismatch", "Read the published Unit association before ending it.");
  }
}

function createClaim(authority: AgentAuthority, request: OperationContext, action: SiteUnitAction, head: ProjectHead,
  route: ProjectLiveScope) {
  let grant: SiteUnitGrant | undefined;
  let receipt: UnitReceipt | undefined;
  return {
    async register(reservation: UnitReservation) {
      const proof = { action, owner: authority.owner, source: head.id, opId: request.receipt.opId,
        eventId: authority.desktopEvent?.id, digest: request.digest, reservation };
      const { siteId, unitId, siteRev, targetId } = reservation;
      const intent: UnitReceipt = { ...request.receipt, scope: "durable", siteId, unitId, siteRev, resultRef: targetId };
      const recorded = await writeUnitOperation(authority, request, intent, head, route,
        { ...proof, phase: "register", verifyCurrent: route.verifyCurrent });
      if (recorded.replayed || !recorded.operation) {
        throw editError("result_unknown", "Check the Unit operation receipt before making another request.");
      }
      grant = proof;
      receipt = checkedUnitReceipt(recorded.operation.receipt, "unknown");
      return proof;
    },
    async settle(delivery: Awaited<ReturnType<SiteUnitWriter["confirm"]>>, activation: Parameters<SiteUnitWriter["confirm"]>[1]) {
      const { store: { frame: { siteRev } }, head: target, targetWorkflow } = activation;
      if (!grant || !receipt) throw editError("result_unknown", "The Unit intent was not registered.");
      const proof = { ...grant, phase: "settle" as const, target: projectHeadToken(target), targetWorkflow, siteRev, siteRoot: activation.siteRoot,
        contextRevision: delivery.value.contextRevision, editorScope: delivery.scopeId, verifyCurrent: delivery.verifyCurrent };
      const completion = { ...receipt, siteRev, status: "committed" as const };
      const settled = await writeUnitOperation({ ...authority, verify: delivery.verifyCurrent, signal: delivery.signal }, request,
        completion, head, delivery, proof);
      if (!settled.operation) throw editError("result_unknown", "Check the receipt for the Unit completion.");
      return checkedUnitReceipt(settled.operation.receipt, "committed");
    },
    registered: () => Boolean(grant),
  };
}

async function finishUnit(call: ToolCall, unit: SiteUnitWriter, target: Parameters<SiteUnitWriter["confirm"]>[0],
  activation: Parameters<SiteUnitWriter["confirm"]>[1], input: UnitArguments, claim: ReturnType<typeof createClaim>,
  beforeDelivery: ReadPin["beforeDelivery"]) {
  const delivery = await unit.confirm(target, activation, () => {
    checkCapture(call.signal);
    if (activation.switched) call.transferred();
    else call.verify();
  });
  const siteRev = activation.store.frame.siteRev;
  const verify = async () => {
    delivery.verifyCurrent();
    const operation = new SiteOperation(delivery.signal, delivery.verifyCurrent);
    const root = verifyUnitSiteHead(await readSiteUnitHead(input.siteId, operation), siteRev, activation.siteRoot);
    if (activation.verifyRetainedUnit) await activation.verifyRetainedUnit(activation.store, root, delivery);
    else await requireSavedUnitPin(activation.store, input.unitId, activation.head, delivery);
    verifyUnitSiteHead(await readSiteUnitHead(input.siteId, operation), siteRev, activation.siteRoot);
  };
  await verify();
  const value = delivery.value;
  if (activation.changed && value.contextRevision <= input.guards.contextRevision ||
      !sameUnitVersion(value.unitScope, activation.focus ? activation.store.binding(activation.focus) : undefined)) {
    throw editError("stale_guards", "The confirmed editor has a different Unit scope.");
  }
  const saved = await claim.settle(delivery, activation);
  const receipt = publicUnitReceipt(saved, false);
  const { projectId, title: name, revision, contextRevision, selectionRevision } = value;
  beforeDelivery(verify);
  const result = { siteId: input.siteId, unitId: input.unitId, siteRev, projectId, name, revision, contextRevision,
    selectionRevision, guards: { projectId, revision, contextRevision }, focusUnitId: activation.focus ?? null,
    unitScope: value.unitScope ?? null, effectiveWrite: effectiveWrite(value), sync: "published", active: true,
    changed: activation.changed, switched: activation.switched, localCopy: activation.localCopy, replayed: false, receipt };
  return { result, receipt: saved, cachedResult: receipt };
}

async function transitionUnit(call: ToolCall, args: UnitArguments, action: SiteUnitAction, request: OperationContext,
  authority: AgentAuthority, unit: SiteUnitWriter, beforeDelivery: ReadPin["beforeDelivery"]) {
  const head = unit.readHead();
  const input = { action, siteId: args.siteId, unitId: args.unitId, siteRev: args.siteRev, projectId: head.id };
  const verify = () => { authority.verify(); checkSource(call, args, unit, action, unit.readHead()); };
  const route = studioProjectScope(unit.route, { signal: call.signal ?? unit.route.signal, verifyCurrent: verify });
  verify();
  const claim = createClaim(authority, request, action, head, route);
  try {
    let target: ReturnType<SiteUnitWriter["activate"]> | undefined;
    return await requireSiteHost().transitionUnit(input, route, {
      head, signal: call.signal, register: claim.register,
      preflight: (store, candidate) => unit.preflight(store, input.unitId, candidate),
      activate: opened => { target = unit.activate(opened, call.transferTo); },
    }, activation => finishUnit(call, unit, target!, activation, args, claim, beforeDelivery));
  } catch (error) {
    if (claim.registered()) {
      const reason = error instanceof Error ? error.message : String(error);
      throw editError("result_unknown", reason + " The intent is recorded and a local copy may be saved. Check edit_receipt.");
    }
    if (error instanceof SiteRevisionConflict) throw editError("stale_site", "Read the latest Site revision.");
    throw error;
  }
}

export function runSiteUnit(action: SiteUnitAction, call: ToolCall, raw: Record<string, unknown>, beforeDelivery: ReadPin["beforeDelivery"]) {
  const args = readUnitArguments(raw);
  const { tools, model } = call.verify();
  if (call.intent.kind !== "mcp" || call.local || getNativeBridge() && !call.desktopEvent) {
    throw editError("owner_mismatch", "This action requires a live MCP authorization.");
  }
  const authority = { ...agentAuthority(call, model.buildContext.projectId), signal: call.signal };
  return runAgentOperation<unknown>(authority, { action, args, opId: args.opId }, async request => {
    if (call.verify().model.buildContext.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    const input = { ...args, action, projectId: authority.projectId };
    try {
      requireSiteHost().checkUnit(input);
      return await tools.withSiteUnitWriter(call.session, call.signal, unit => transitionUnit(call, args, action, request, authority, unit, beforeDelivery));
    } catch (error) {
      checkCapture(call.signal);
      try { authority.verify(); }
      catch { throw error; }
      const winner = await readUnitOperationEvidence(authority, args.opId);
      if (winner && (winner.digest !== request.digest || winner.receipt.action !== action)) {
        throw editError("op_id_conflict", "This opId already names a different request.");
      }
      if (winner?.receipt.status === "committed") return { result: replayUnit(call, winner.receipt, beforeDelivery),
        receipt: winner.receipt, cachedResult: publicUnitReceipt(winner.receipt, true) };
      if (winner) throw editError("result_unknown", "The Unit intent is already recorded. Check edit_receipt.");
      if (error instanceof EditOperationError) throw error;
      throw editError("operation_busy", error instanceof Error ? error.message : String(error));
    }
  }, saved => replayUnit(call, checkedUnitReceipt(saved.receipt, "committed"), beforeDelivery));
}
