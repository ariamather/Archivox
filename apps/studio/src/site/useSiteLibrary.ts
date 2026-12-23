import { useLayoutEffect, useRef, useState } from "react";
import type { SiteStore } from "../../../../packages/masterplan/src/siteStore.ts";
import { listenForProjectUpdates } from "../project/useProjectSession.ts";
import { listSites, SiteOperation, type SiteSummary } from "../projectStore/sites.ts";

export const siteHeadChannel = "voxel-site-head";

export function broadcastSiteHead(store: SiteStore) {
  const { plan: { id }, siteRev } = store.frame;
  const channel = listenForProjectUpdates(siteHeadChannel, () => {});
  if (!channel) window.dispatchEvent(new Event(siteHeadChannel));
  else {
    channel.postMessage({ id, siteRev });
    channel.close();
  }
}

type SiteList = { status: "loading" } | { status: "ready"; rows: SiteSummary[] } | { status: "error"; message: string };

function newestFirst(a: SiteSummary, b: SiteSummary) {
  if (a.updatedAt !== b.updatedAt) {
    if (a.updatedAt === null) return 1;
    if (b.updatedAt === null) return -1;
    return b.updatedAt - a.updatedAt;
  }
  return a.id < b.id ? -1 : Number(a.id > b.id);
}

export function useSiteLibrary() {
  const [list, setList] = useState<SiteList>({ status: "loading" });
  const refresh = useRef<(onLoaded?: () => void) => void>(undefined);

  useLayoutEffect(() => {
    let request: AbortController | undefined;
    function read(onLoaded?: () => void) {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      setList({ status: "loading" });
      void listSites(new SiteOperation(signal)).then(rows => {
        if (signal.aborted) return;
        setList({ status: "ready", rows: rows.sort(newestFirst) });
        onLoaded?.();
      }, error => {
        if (!signal.aborted) setList({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    }
    refresh.current = read;
    const invalidate = () => read();
    const channel = listenForProjectUpdates(siteHeadChannel, invalidate);
    window.addEventListener(siteHeadChannel, invalidate);
    read();
    return () => {
      request?.abort();
      channel?.close();
      window.removeEventListener(siteHeadChannel, invalidate);
      refresh.current = undefined;
    };
  }, []);

  return { list, reload: (onLoaded?: () => void) => refresh.current?.(onLoaded) };
}
