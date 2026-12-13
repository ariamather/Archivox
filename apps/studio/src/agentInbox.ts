import type { BuildRequestSummary } from "./buildRequests.ts";

export const inboxTools = ["inbox.images", "inbox.post", "inbox.complete", "inbox.wait", "inbox.suggest_publish"] as const;
export type InboxTool = (typeof inboxTools)[number];

export function isInboxTool(name: string): name is InboxTool {
  return inboxTools.some(tool => tool === name);
}

type WaitContext = { contextRevision: number; live: boolean; finished: boolean };
type WaitStatus = "waiting" | "changed" | "idle" | "finished" | "cancelled" | "project_changed";

export function waitForInboxInput(after: number, timeoutMs: number, current: () => WaitContext | undefined,
  subscribe: (listener: () => void) => () => void, signal?: AbortSignal) {
  return new Promise<WaitStatus>(resolve => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (status: WaitStatus) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancelled);
      resolve(status);
    };
    const cancelled = () => finish("cancelled");
    const check = () => {
      const context = current();
      if (!context) return finish("project_changed");
      if (context.finished) return finish("finished");
      if (!context.live) return finish("idle");
      if (context.contextRevision !== after) finish("changed");
    };
    const timer = setTimeout(() => finish("waiting"), timeoutMs);
    unsubscribe = subscribe(check);
    if (settled) { unsubscribe(); return; }
    signal?.addEventListener("abort", cancelled, { once: true });
    if (signal?.aborted) cancelled();
    else check();
  });
}

export function unreadRequestExcerpt({ id, text, photoCount, referenceCells }: BuildRequestSummary) {
  return { id, text: text.slice(0, 300), ...(photoCount ? { photos: photoCount } : {}),
    ...(referenceCells ? { markedCells: referenceCells } : {}) };
}

export type BuildPublishOffer = { projectId: string; revision: number; name: string; reason?: string };
export type BuildPublishHost = {
  origin: string;
  signedIn: () => boolean | Promise<boolean>;
  openPublishDialog: (offer: BuildPublishOffer) => void | Promise<void>;
};

declare global {
  interface Window { voxelStudioPublishHost?: BuildPublishHost }
}

/** A hosted deployment can provide its own same-origin gallery adapter. */
export function buildPublishHost() {
  if (typeof window === "undefined") return;
  const host = window.voxelStudioPublishHost;
  if (host?.origin !== window.location.origin || typeof host.signedIn !== "function" ||
      typeof host.openPublishDialog !== "function") return;
  return host;
}

export function inboxToolError(code: string, message: string) {
  return { error: { code, message } };
}
