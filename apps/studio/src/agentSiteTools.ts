import { runSiteUnit } from "./agent/commands/siteUnit.ts";
import { proposeAgentSite } from "./agent/commands/siteProposal.ts";
import { isSiteUnitAction } from "./projectStore/siteUnitEvidence.ts";
import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { exactSiteCrop, exactSiteView, siteReads, siteRenderBounds, siteRevision } from "@voxel/agent-tools/site-tools";
import type { Box, Sample, TreeCache } from "../../../packages/masterplan/src/index.ts";
import type { HandlerKey } from "../../relay/catalog.mjs";
import { checkCapture } from "./agentCapture.ts";
import { createAgentSite, listAgentSites, openAgentSite } from "./agent/commands/site.ts";
import type { ResolvedCall } from "./agent/router/resolve.ts";
import type { ReadPin } from "./confirmedReadPin.ts";
import { activeSite } from "./site/session.ts";
import type { SiteCamera } from "./workflowSiteRender.ts";

export type SiteTool = Extract<HandlerKey, `site.${string}`>;
const treeCache: TreeCache = new Map();

export function isSiteTool(key: HandlerKey): key is SiteTool {
  return key.startsWith("site.");
}

function requireSite() {
  const site = activeSite();
  if (!site) throw editError("site_unavailable", "Open a Site in Studio first.");
  return site;
}

export async function runSiteTool(key: SiteTool, { call, args }: Pick<ResolvedCall, "call" | "args">, beforeDelivery: ReadPin["beforeDelivery"]) {
  if (isSiteUnitAction(key)) return runSiteUnit(key, call, args, beforeDelivery);
  if (key === "site.propose") return proposeAgentSite(call, args as Parameters<typeof proposeAgentSite>[1], beforeDelivery);
  if (key === "site.list") return listAgentSites(call, args, beforeDelivery);
  if (key === "site.create") return createAgentSite(call, args as Parameters<typeof createAgentSite>[1], beforeDelivery);
  if (key === "site.open") return openAgentSite(call, args as Parameters<typeof openAgentSite>[1], beforeDelivery);
  const site = requireSite();
  const frame = site.store.frame;
  function verify() {
    checkCapture(call.signal);
    if (activeSite()?.store !== site.store || site.store.frame !== frame) {
      throw editError("site_unavailable", "The active Site changed. Read its current layout.");
    }
    call.verify();
  }
  beforeDelivery(async () => verify());
  if (key === "site.render") {
    const { target, views } = args as { target: string | Box; views: SiteCamera[] };
    const bounds = siteRenderBounds(frame, treeCache, target);
    const crop = exactSiteCrop(exactSiteView(frame), bounds, call.signal);
    const { siteRenderResources } = call.verify().tools;
    const [{ renderSiteViews }, { previews }] = await Promise.all([import("./workflowSiteRender.ts"), siteRenderResources(call.signal)]);
    verify();
    const images = await renderSiteViews(crop, views, previews, call.signal);
    return { ...siteRevision(frame), target, bounds, views, exact: true, images };
  }
  const query = siteReads(frame, treeCache);
  if (key === "site.tree") return query.tree(args);
  if (key === "site.inspect") return query.inspect(args as { id: string });
  if (key === "site.sample") return query.sample({ unitId: typeof args.target === "string" ? undefined : site.focus, ...args } as Sample);
  throw editError("invalid_arguments", "Unknown Site action.");
}
