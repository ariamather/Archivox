import { checkEditGuards, editError, type EditGuards, type EditReceipt } from "../../../../../packages/agent-tools/src/edit-transaction.ts";
import { normalizeSiteName } from "../../../../../packages/masterplan/src/siteView.ts";
import type { SiteStore } from "../../../../../packages/masterplan/src/siteStore.ts";
import { checkCapture } from "../../agentCapture.ts";
import { agentOperationKey, registerSiteCreation, runAgentOperation, siteCreationProof,
  type AgentAuthority, type AgentEffectScope, type OperationContext } from "../../agentOperations.ts";
import { getNativeBridge } from "../../nativeBridge.ts";
import { isIdentifier, type ProjectHead } from "../../projectStore/records.ts";
import { studioProjectScope, type ProjectLiveScope } from "../../projectStore/scope.ts";
import { listSites, readSiteCreation, readSiteHead, siteDisplayName, SiteOperation, SitePublicationUnconfirmed } from "../../projectStore/sites.ts";
import type { AgentOperationResult } from "../../projectStore/agentWrites.ts";
import { requireSiteHost, type SiteHost, type SiteTarget } from "../../site/session.ts";
import { agentAuthority } from "../router/edits.ts";
import type { ReadPin } from "../router/readBinding.ts";
import type { ToolCall } from "../router/types.ts";

type WriteArgs = { opId: string; guards: EditGuards };
type CreateArgs = WriteArgs & { name: string };
type OpenArgs = WriteArgs & { id: string };
type SiteWrite<T> = (host: SiteHost, scope: ProjectLiveScope, head: ProjectHead, verify: () => void) => Promise<T>;

function readId(value: unknown) {
  if (!isIdentifier(value)) throw editError("invalid_arguments", "Supply a complete Site ID.");
  return value;
}

function selection(call: ToolCall) {
  checkCapture(call.signal);
  call.verify();
  const host = requireSiteHost();
  const current = host.current();
  const store = current?.store;
  const frame = store?.frame;
  const focus = current?.focus;
  return {
    host, store, frame, focus, panelOpen: host.panelOpen(),
    verify() {
      checkCapture(call.signal);
      call.verify();
      const live = host.current();
      if (requireSiteHost() !== host || live?.store !== store || live?.store.frame !== frame || live?.focus !== focus) {
        throw editError("site_unavailable", "The active Site changed. Read its current layout.");
      }
    },
  };
}

function siteOperation(call: ToolCall) {
  return new SiteOperation(call.signal, () => { call.verify(); });
}

export async function listAgentSites(call: ToolCall, args: { after?: string; limit?: number }, beforeDelivery: ReadPin["beforeDelivery"]) {
  const after = args.after === undefined ? "" : readId(args.after);
  const limit = args.limit ?? 32;
  const selected = selection(call);
  const sites = await listSites(siteOperation(call));
  const page = sites.filter(site => site.id > after).sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id));
  const items = page.slice(0, limit);
  const { frame, focus, panelOpen } = selected;
  const active = frame ? { id: frame.plan.id, siteRev: frame.siteRev, panelOpen, ...(focus && { focusUnitId: focus }) } : null;
  beforeDelivery(async () => {
    selected.verify();
    if (selected.host.panelOpen() !== panelOpen) throw editError("site_unavailable", "The Site panel changed. Refresh the list.");
  });
  return { items, ...(page.length > limit && { nextAfter: items.at(-1)!.id }), active };
}

function writer(call: ToolCall, authority: AgentAuthority, input: WriteArgs) {
  const start = selection(call);
  return <T>(target: SiteTarget, use: SiteWrite<T>) => useWriter(call, authority, use, (build, head) => {
    start.verify();
    authority.verify();
    if (build.finished) throw editError("collaboration_finished", "Wait for a new user request.");
    checkEditGuards(input.guards, build);
    if (head.summary.archived || head.id !== authority.projectId || head.generation !== build.revision) {
      throw editError("stale_guards", "Use the current writable project to change Sites.");
    }
    if (getNativeBridge() && (!authority.desktopEvent?.editorScope || authority.desktopEvent.contextRevision !== build.contextRevision)) {
      throw editError("stale_guards", "The native Agent request is missing or expired.");
    }
    if ((start.focus || build.unitScope) && (target.kind !== "open" || target.id !== start.frame?.plan.id)) {
      throw editError("site_unavailable", "End the current Unit association in Studio before changing Sites.");
    }
    start.host.checkEnter(target, "mcp");
    return start.host;
  });
}

function useWriter<T>(call: ToolCall, authority: AgentAuthority, use: SiteWrite<T>,
  check: (build: ReturnType<AgentEffectScope["readBuild"]>, head: ProjectHead) => SiteHost) {
  return call.verify().tools.withAgentEffectWriter(call.session, call.signal, (writerScope, readHead) => {
    const head = readHead();
    const host = check(writerScope.readBuild(), head);
    const scope = studioProjectScope(writerScope, { signal: call.signal ?? writerScope.signal, verifyCurrent: authority.verify });
    const verify = () => { scope.verifyCurrent(); check(writerScope.readBuild(), readHead()); };
    return use(host, scope, head, verify);
  });
}

function authorityFor(call: ToolCall) {
  return { ...agentAuthority(call, call.verify().model.buildContext.projectId), signal: call.signal };
}

async function resultFor(call: ToolCall, receipt: EditReceipt, replayed: boolean, beforeDelivery: ReadPin["beforeDelivery"]) {
  const id = readId(receipt.resultRef);
  const head = await readSiteHead(id, siteOperation(call));
  if (!head) throw editError("result_unknown", "The resulting Site head is unavailable.");
  const selected = selection(call);
  beforeDelivery(async () => selected.verify());
  return { id, name: head.name, siteRev: head.siteRev, unitCount: head.unitCount, active: selected.frame?.plan.id === id,
    replayed, receipt: { ...receipt, replayed } };
}

function activated(call: ToolCall, store: SiteStore, receipt: EditReceipt,
  beforeDelivery: ReadPin["beforeDelivery"]) {
  const selected = selection(call);
  if (selected.store !== store || !selected.panelOpen) throw editError("site_unavailable", "The Site activation did not complete.");
  beforeDelivery(async () => selected.verify());
  const { plan, name, siteRev } = store.frame;
  return { id: plan.id, name: siteDisplayName(plan.id, name), siteRev, unitCount: plan.units.length, active: true, replayed: false, receipt };
}

export function openAgentSite(call: ToolCall, args: OpenArgs, beforeDelivery: ReadPin["beforeDelivery"]) {
  const target = { kind: "open", id: readId(args.id) } as const;
  const authority = authorityFor(call);
  const withWriter = writer(call, authority, args);
  return runAgentOperation(authority, { action: "site.open", opId: args.opId, args }, async ({ receipt }) => {
    return withWriter(target, async (host, scope) => {
      const { store } = await host.enter(target, scope, "mcp");
      const committed = { ...receipt, scope: "session", status: "committed", resultRef: target.id } as const;
      return { receipt: committed, result: activated(call, store, committed, beforeDelivery) };
    });
  }, saved => resultFor(call, saved.receipt, true, beforeDelivery));
}

function createArgs(args: CreateArgs) {
  try { return { ...args, name: normalizeSiteName(args.name) }; }
  catch { throw editError("invalid_arguments", "Supply a Site name of 1–80 UTF-16 code units without control characters."); }
}

async function activateCreation(call: ToolCall, authority: AgentAuthority, args: CreateArgs, key: string, saved: AgentOperationResult,
  host: SiteHost, scope: ProjectLiveScope, verify: () => void, beforeDelivery: ReadPin["beforeDelivery"]) {
  const id = readId(saved.receipt.resultRef);
  const proof = await siteCreationProof(key, saved.digest, id);
  const creation = { id, proof, opId: args.opId, eventId: authority.desktopEvent?.id };
  const committed = { ...saved.receipt, status: "committed" } as const;
  try {
    const existing = await readSiteCreation(id, proof, new SiteOperation(scope.signal, scope.verifyCurrent))
      .catch(cause => { throw new SitePublicationUnconfirmed(cause); });
    if (existing) return { receipt: committed, result: await resultFor(call, committed, true, beforeDelivery) };
    verify();
    const { store } = await host.enter({ kind: "new", name: args.name, creation }, scope, "mcp");
    return { receipt: committed, result: activated(call, store, committed, beforeDelivery) };
  } catch (error) {
    if (error instanceof SitePublicationUnconfirmed) throw editError("result_unknown", "Check the receipt for the registered Site creation.");
    throw error;
  }
}

export function createAgentSite(call: ToolCall, input: CreateArgs, beforeDelivery: ReadPin["beforeDelivery"]) {
  const args = createArgs(input);
  const authority = authorityFor(call);
  const withWriter = writer(call, authority, args);
  const target = { kind: "new", name: args.name } as const;
  const activate = (key: string, saved: AgentOperationResult, host: SiteHost, scope: ProjectLiveScope, verify: () => void) =>
    activateCreation(call, authority, args, key, saved, host, scope, verify, beforeDelivery);
  function perform(request: OperationContext) {
    return withWriter(target, async (host, scope, head, verify) => {
      const saved = await registerSiteCreation(authority, request, crypto.randomUUID(), head, scope);
      return activate(request.key, saved, host, scope, verify);
    });
  }
  return runAgentOperation(authority, { action: "site.create", opId: args.opId, args }, perform,
    saved => resultFor(call, saved.receipt, true, beforeDelivery),
    saved => withWriter(target, async (host, scope, _head, verify) =>
      (await activate(await agentOperationKey(authority, args.opId), saved, host, scope, verify)).result));
}
