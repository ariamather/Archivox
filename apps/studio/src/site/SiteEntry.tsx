import { lazy, Suspense } from "react";
import type { ViewportMaterials } from "../BuildViewport.tsx";
import type { SiteWorkspace } from "./useSiteWorkspace.ts";
import { CARVE, KEEP } from "../../../../packages/masterplan/src/heads.ts";
import { Modal } from "../project/ProjectDialogs.tsx";
import { siteDisplayName } from "./siteAccess.ts";
import type { SiteNavigation } from "./useSiteSelection.ts";

const Panel = lazy(async () => ({ default: (await import("./SitePanel.tsx")).SitePanel }));

export function SiteEntry({ site, materials, brush, navigation, opener, restoreFocus }: {
  site: SiteWorkspace; materials: ViewportMaterials; brush(state: string): void; navigation: SiteNavigation;
  opener: HTMLElement | null; restoreFocus(opener: HTMLElement): void;
}) {
  const frame = site.store?.frame;
  const focus = frame?.plan.units.find(unit => unit.id === site.focus);
  const name = frame ? siteDisplayName(frame.plan.id, frame.name) : "总装";
  const fullName = focus ? name + " · " + focus.name : name;
  const status = site.syncError ? "同步待处理" : site.publishing || site.confirmation === "local" ? "同步中" : site.pending ? "待审批" : "";
  const label = status ? "总装 · " + status : fullName;
  const title = status ? fullName + " · " + status : fullName;
  return <>
    <button type="button" className="site-entry" aria-pressed={Boolean(frame)} aria-label={title} title={title}
      onClick={event => site.openEntry(event.currentTarget)}>{label}</button>
    {focus && <select aria-label="单元三态笔刷" value="" onChange={e => brush(e.target.value)}>
      <option value="" disabled>三态笔刷</option><option value={KEEP}>保留基底</option><option value={CARVE}>显式挖空</option>
    </select>}
    {navigation.dialog === "site" && <Suspense fallback={<Modal title="总装工作区" className="site-loading-modal"
      opener={opener} restoreFocus={restoreFocus} close={navigation.close} focusClose><p role="status">加载总装…</p></Modal>}>
      <Panel site={site} materials={materials} navigation={navigation} opener={opener} restoreFocus={restoreFocus} />
    </Suspense>}
  </>;
}
