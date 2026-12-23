import { EditOperationError, editError, type EditReceipt } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { prepareSiteProposal, siteRevision, type AgentSitePlan } from "@voxel/agent-tools/site-tools";
import type { Proposal, SiteStore } from "../../../../../packages/masterplan/src/index.ts";
import { checkCapture } from "../../agentCapture.ts";
import { commitSiteProposal, recoverSiteProposal, runAgentOperation, type AgentAuthority, type OperationContext } from "../../agentOperations.ts";
import { getNativeBridge } from "../../nativeBridge.ts";
import type { AgentOperationResult } from "../../projectStore/agentWrites.ts";
import { isCounter, isIdentifier, type ProjectHead } from "../../projectStore/records.ts";
import { studioProjectScope, type ProjectLiveScope } from "../../projectStore/scope.ts";
import { checkedSiteProposalResult, proposalUnknown, siteProposalAction } from "../../projectStore/siteProposal.ts";
import { publishedSiteRoot, readSiteUnitHead, saveSite, SiteOperation, SitePublicationUnconfirmed, SiteRevisionConflict } from "../../projectStore/sites.ts";
import { ProjectConflictError } from "../../projectWriteSet.ts";
import { layoutFields, validateLayoutUnitNames } from "../../site/layoutProposal.ts";
import { activeSiteHost, requireSiteHost, type LayoutSelection, type SiteHost } from "../../site/session.ts";
import { broadcastSiteHead } from "../../site/useSiteLibrary.ts";
import { readWorkflowRun } from "../../workflowStorage.ts";
import { agentAuthority } from "../router/edits.ts";
import type { ReadPin } from "../router/readBinding.ts";
import type { ToolCall } from "../router/types.ts";

type Args = { opId: string; siteRev: number; plan: AgentSitePlan };
type Build = ReturnType<ToolCall["verify"]>["model"]["buildContext"];
type Start = { host?: SiteHost; selected?: LayoutSelection; build: Pick<Build, "projectId" | "revision" | "contextRevision"> };
type Reply = ReturnType<typeof siteRevision> & {
  siteId: string; changedFields: string[]; staged: boolean; active?: boolean; replayed: boolean; receipt: EditReceipt;
};
const staleSite = () => editError("stale_site", "Read the current Site layout before proposing changes.");

function candidate(store: SiteStore, args: Args) {
  if (store.frame.siteRev !== args.siteRev) throw staleSite();
  try {
    const review = prepareSiteProposal(store.frame, args.plan, args.siteRev);
    validateLayoutUnitNames(review.plan);
    return review;
  }
  catch (error) {
    throw editError("invalid_arguments", error instanceof Error ? error.message : "Supply a complete Site manifest.");
  }
}

function verifyBuild(call: ToolCall, start: Start, build = call.verify().model.buildContext, head?: ProjectHead) {
  checkCapture(call.signal);
  if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
  if (build.projectId !== start.build.projectId || build.revision !== start.build.revision ||
      build.contextRevision !== start.build.contextRevision || head &&
      (head.id !== build.projectId || head.generation !== build.revision || head.summary.archived)) {
    throw editError("stale_guards", "Use the current saved and writable project to change the Site layout.");
  }
}

function confirmSelection(start: Start, siteId: string) {
  const host = requireSiteHost();
  if (host !== start.host || !start.selected?.store || start.selected.frame?.plan.id !== siteId) {
    throw editError("site_unavailable", "Open the requested Site and read its current layout.");
  }
  host.checkLayout(start.selected);
  return { host, selected: start.selected, store: start.selected.store };
}

async function savedResult(call: ToolCall, saved: AgentOperationResult, replayed: boolean, beforeDelivery: ReadPin["beforeDelivery"]) {
  const { siteId, siteRev, root, units, changedFields } = checkedSiteProposalResult(saved);
  async function checkActive() {
    checkCapture(call.signal);
    call.verify();
    const host = activeSiteHost();
    const current = host?.layoutSelection();
    if (!current?.confirmed || !current.store || current.frame?.plan.id !== siteId || current.frame.siteRev !== siteRev ||
        publishedSiteRoot(current.store) !== root) return false;
    const latest = await readSiteUnitHead(siteId, new SiteOperation(call.signal, () => { call.verify(); }));
    return latest?.siteRev === siteRev && latest?.root === root && host?.layoutSelection().store === current.store;
  }
  async function active() {
    try { return await checkActive(); }
    catch {
      checkCapture(call.signal);
      call.verify();
      return false;
    }
  }
  const isActive = await active();
  const result = { siteId, siteRev, units, changedFields, staged: false, active: isActive, replayed: replayed || !isActive,
    receipt: { ...saved.receipt, replayed: replayed || !isActive } };
  beforeDelivery(async () => {
    if (!await active()) {
      result.active = false;
      result.replayed = true;
      result.receipt.replayed = true;
    }
  });
  return result;
}

function stage(call: ToolCall, host: SiteHost, selected: LayoutSelection, store: SiteStore, review: Proposal,
  request: OperationContext, beforeDelivery: ReadPin["beforeDelivery"]) {
  host.stageLayout(selected, review);
  beforeDelivery(async () => {
    checkCapture(call.signal);
    call.verify();
    if (activeSiteHost() !== host || host.current()?.store !== store || store.frame !== selected.frame) {
      throw editError("site_unavailable", "The active Site changed. Read its current layout.");
    }
  });
  const siteId = store.frame.plan.id;
  const receipt = { ...request.receipt, resultRef: siteId, scope: "session", status: "staged" } as const;
  return { receipt, result: { siteId, ...siteRevision(store.frame), changedFields: layoutFields(review), staged: true, replayed: false, receipt } };
}

async function publish(call: ToolCall, args: Args, start: Start, selected: LayoutSelection, host: SiteHost, base: SiteStore,
  authority: AgentAuthority, request: OperationContext, beforeDelivery: ReadPin["beforeDelivery"]) {
  const callScope: ProjectLiveScope = { signal: call.signal ?? new AbortController().signal, verifyCurrent: authority.verify };
  return host.publishLayout(selected, callScope, layout => call.verify().tools.withAgentEffectWriter(call.session, layout.signal, async (writer, readHead) => {
    const head = readHead();
    const scope = studioProjectScope(writer, { signal: layout.signal, verifyCurrent() {
      layout.verifyWriter();
      verifyBuild(call, start, writer.readBuild(), readHead());
    } });
    scope.verifyCurrent();
    if (getNativeBridge() && (!authority.desktopEvent?.editorScope ||
        authority.desktopEvent.contextRevision !== start.build.contextRevision)) {
      throw editError("stale_guards", "The native layout event is missing or expired.");
    }
    if (head.summary.workflowMode === "strict_replication") throw editError("workflow_active", "Use Studio to change layouts from a strict replication project.");
    const baseRoot = publishedSiteRoot(base);
    const siteId = args.plan.id;
    const live = await readSiteUnitHead(siteId, new SiteOperation(scope.signal, scope.verifyCurrent));
    if (!baseRoot || live?.root !== baseRoot || live.siteRev !== args.siteRev) throw staleSite();
    const review = candidate(base, args);
    const { next, inactive, additions } = await layout.prepare(review, head, scope);
    const operation = new SiteOperation(scope.signal, scope.verifyCurrent, undefined, {
      baseRoot, opId: args.opId, eventId: authority.desktopEvent?.id, additions,
      summary: { units: siteRevision(next.frame).units, changedFields: layoutFields(review) },
      commit: write => commitSiteProposal(authority, request, head, scope, write, callScope),
    });
    try { await saveSite(next, args.siteRev, inactive, operation); }
    catch (error) {
      if (error === "SITE_LAYOUT_WORKFLOW_ACTIVE" || error instanceof ProjectConflictError && await readWorkflowRun(head.id, callScope)) {
        throw editError("workflow_active", "Archive the affected workflow before changing the Site layout.");
      }
      if (error instanceof EditOperationError && error.code === "result_unknown" || operation.proposalSubmitted && scope.signal.aborted) {
        layout.unconfirmed(new SitePublicationUnconfirmed(error));
        throw proposalUnknown();
      }
      throw error;
    }
    const outcome = operation.proposalResult;
    if (!outcome) throw proposalUnknown();
    if (outcome.wrote) broadcastSiteHead(next);
    const current = operation.publishedRoot && await readSiteUnitHead(siteId, new SiteOperation(layout.signal, layout.verifyCurrent)).catch(() => null);
    if (current && current.root === operation.publishedRoot && current.siteRev === next.frame.siteRev) {
      try { await layout.activate(next, head); }
      catch (error) { layout.unconfirmed(new SitePublicationUnconfirmed(error)); }
    } else if (outcome.wrote || operation.publishedRoot) {
      layout.unconfirmed(new SitePublicationUnconfirmed("Site head changed after the layout transaction."));
    }
    const result = await savedResult(call, outcome.saved, outcome.replayed, beforeDelivery).catch(() => { throw proposalUnknown(); });
    return { receipt: outcome.saved.receipt, cachedResult: outcome.saved.result, result };
  }));
}

export function proposeAgentSite(call: ToolCall, args: Args, beforeDelivery: ReadPin["beforeDelivery"]) {
  const provider = call.local && call.intent.kind === "proposal";
  if (!provider && (call.local || call.intent.kind !== "mcp")) throw editError("owner_mismatch", "The caller cannot submit a Site layout.");
  if (!isCounter(args.siteRev) || !isIdentifier(args.plan?.id)) throw editError("invalid_arguments", "Supply a complete Site manifest and saved revision.");
  checkCapture(call.signal);
  const host = activeSiteHost();
  const { projectId, revision, contextRevision } = call.verify().model.buildContext;
  const start = { host, selected: host?.layoutSelection(), build: { projectId, revision, contextRevision } };
  const authority = { ...agentAuthority(call, start.build.projectId), signal: call.signal };
  async function perform(request: OperationContext) {
    try {
      verifyBuild(call, start);
      const { host, selected, store } = confirmSelection(start, args.plan.id);
      if (provider || selected.manual) return stage(call, host, selected, store, candidate(store, args), request, beforeDelivery);
      return await publish(call, args, start, selected, host, store, authority, request, beforeDelivery);
    } catch (error) {
      if (!(error instanceof SiteRevisionConflict || error === "SITE_REV_CONFLICT" ||
          error instanceof EditOperationError && error.code === "stale_site")) throw error;
      const saved = await recoverSiteProposal(authority, request);
      if (!saved) throw staleSite();
      return { receipt: saved.receipt, cachedResult: saved.result, result: await savedResult(call, saved, true, beforeDelivery) };
    }
  }
  return runAgentOperation<Reply>(authority, { action: siteProposalAction, opId: args.opId, args }, perform,
    saved => saved.receipt.status === "staged"
      ? { ...saved.result as Reply, replayed: true, receipt: { ...saved.receipt, replayed: true } }
      : savedResult(call, saved, true, beforeDelivery));
}
