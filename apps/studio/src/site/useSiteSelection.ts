import type { SiteUnitInput, UnitActivation, UnitTransitionHooks } from "./unitTransition.ts";
import { checkProjectLiveScope } from "../projectStore/scope.ts";
import { useLayoutEffect, useRef, useState } from "react";
import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import type { Proposal, SiteStore } from "../../../../packages/masterplan/src/index.ts";
import type { DialogRoute } from "../project/ProjectDialogs.tsx";
import type { ProjectSession } from "../project/useProjectLibrary.ts";
import type { ProjectLiveScope } from "../projectStore/scope.ts";
import type { ProjectHead } from "../projectStore/records.ts";
import { readSiteHead, SiteOperation, SitePublicationUnconfirmed } from "../projectStore/sites.ts";
import { activeSite, bindSiteHost, type LayoutAttempt, type LayoutPreparation, type LayoutSelection,
  type SiteActivation, type SiteHost, type SiteSession, type SiteTarget } from "./session.ts";
import { prepareSiteTarget } from "./siteAccess.ts";
import { broadcastSiteHead } from "./useSiteLibrary.ts";

export type SiteNavigation = {
  dialog?: DialogRoute;
  showSite(trigger?: HTMLElement): void;
  showSites(trigger?: HTMLElement): void;
  close(): void;
};

type SelectionState = {
  navigation: SiteNavigation;
  store?: SiteStore;
  focus?: string;
  linked: boolean;
  manualLayout: boolean;
  incomingRev?: number;
  selectionSignal(): AbortSignal;
  actions: ProjectSession["actions"];
  isWorking(): boolean;
  hasPending(): boolean;
  stage(proposal: Proposal): void;
  confirmation?: "local" | "published";
  syncError: string;
  uncertain: boolean;
  replace(store: SiteStore): void;
  reconcile(store: SiteStore, scope: ProjectLiveScope, operation: SiteOperation): Promise<SiteStore>;
  adopt(store: SiteStore): void;
  setIssue(issue: string): void;
  checkUnit(input: SiteUnitInput): void;
  transitionUnit(input: SiteUnitInput, route: ProjectLiveScope, hooks: UnitTransitionHooks): Promise<UnitActivation>;
  prepareLayout: LayoutPreparation;
  adoptLayout(store: SiteStore, head: ProjectHead): void;
  layoutUnconfirmed(error: unknown): void;
};

type Source = "ui" | "mcp";
type Activation = {
  result: SiteActivation;
  finish(error?: Error): void;
};
type SelectionAttempt = { stop: AbortController; activation?: Activation; layout?: {
  store: SiteStore; focus?: string; linked: boolean; finish(error?: Error): void;
}; unit?: {
  result: UnitActivation; finish(error?: Error): void;
} };

const unavailable = (message: string) => editError("site_unavailable", message);

function checkEnter(state: SelectionState, target: SiteTarget, source: Source, selecting: boolean, beforeLock = false) {
  const { dirty, busy } = state.actions.readBlocked();
  if (dirty) throw unavailable("请先保存当前建筑的改动。");
  if (selecting) throw unavailable("正在切换总装，请稍后重试。");
  if (state.isWorking() || beforeLock && busy) throw unavailable("当前操作尚未完成，请稍后重试。");
  if (state.syncError || state.uncertain || state.confirmation === "local") throw unavailable("请先在当前总装中确认同步结果。");
  if (state.hasPending()) throw unavailable("请先在当前总装中处理待审提案。");
  if (state.linked && (target.kind !== "open" || target.id !== state.store?.frame.plan.id)) {
    throw unavailable("请先结束单元关联，保留本地工程。");
  }
  const { dialog } = state.navigation;
  if (source === "mcp" && dialog && dialog !== "site") throw unavailable("请先关闭当前对话框。");
}

function awaitActivation(attempt: SelectionAttempt, result: SiteActivation, scope: ProjectLiveScope) {
  return new Promise<SiteActivation>((resolve, reject) => {
    const { signal } = scope;
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    attempt.activation = {
      result,
      finish(error) {
        signal.removeEventListener("abort", abort);
        try {
          signal.throwIfAborted();
          scope.verifyCurrent();
          if (error) throw error;
          resolve(result);
        } catch (failure) { reject(failure); }
      },
    };
  });
}

/** A committed checkout is discoverable even if its activation fails. Announce
 * it only after the originating attempt has finished using the former selection. */
export async function withUnitPublication<T>(transition: (published: UnitTransitionHooks["published"]) => Promise<T>,
  broadcast: UnitTransitionHooks["published"]) {
  let store: SiteStore | undefined;
  try { return await transition(next => { store = next; }); }
  finally { if (store) broadcast(store); }
}

export function useSiteSelection(state: SelectionState) {
  const committed = useRef(state);
  const attempt = useRef<SelectionAttempt>(undefined);
  const current = useRef<SiteSession>(undefined);
  const [selection, setSelection] = useState<{ owner: SelectionAttempt; committing: boolean }>();
  const [publicationUnconfirmed, setPublicationUnconfirmed] = useState(false);

  useLayoutEffect(() => {
    committed.current = state;
    const { store, focus } = state;
    current.current = store && { store, focus, linked: state.linked, propose(proposal) {
      if (current.current?.store !== store) throw unavailable("当前总装已变更，请重新读取。");
      const { busy, dirty } = state.actions.readBlocked();
      if (busy || dirty || committed.current.isWorking()) {
        throw unavailable("当前操作尚未完成，请稍后重试。");
      }
      propose(proposal);
    } };
    const owner = attempt.current;
    if (owner?.layout && selection?.owner === owner && selection.committing) {
      const { layout } = owner;
      owner.layout = undefined;
      const correct = store === layout.store && focus === layout.focus && state.linked === layout.linked && state.confirmation === "published";
      layout.finish(correct ? undefined : unavailable("总装布局采用未完成。"));
    }
    if (owner?.unit && selection?.owner === owner && selection.committing) {
      const { unit } = owner;
      owner.unit = undefined;
      const correct = store === unit.result.store && focus === unit.result.focus && state.linked === Boolean(focus);
      unit.finish(correct ? undefined : unavailable("总装单元关联已变更。"));
    }
    if (owner?.activation && selection?.owner === owner && selection.committing) {
      const activation = owner.activation;
      owner.activation = undefined;
      const visible = state.navigation.dialog === "site" && activeSite()?.store === activation.result.store;
      activation.finish(visible ? undefined : unavailable("总装工作区已变更。"));
    }
  });

  function propose(proposal: Proposal) {
    const state = committed.current;
    if (attempt.current || state.hasPending()) throw unavailable("请等待总装切换完成或处理待审提案。");
    if (state.syncError || state.uncertain || state.confirmation === "local") throw unavailable("请先在当前总装中确认同步结果。");
    state.stage(proposal);
  }

  async function enter(target: SiteTarget, route: ProjectLiveScope, source: Source): Promise<SiteActivation> {
    const start = committed.current;
    checkEnter(start, target, source, Boolean(attempt.current));
    const owner: SelectionAttempt = { stop: new AbortController() };
    attempt.current = owner;
    setSelection({ owner, committing: false });
    start.setIssue("");
    const signal = AbortSignal.any([route.signal, owner.stop.signal]);
    const activation = { signal, verifyCurrent: route.verifyCurrent };
    const preparationSignal = AbortSignal.any([signal, start.selectionSignal()]);
    const preparation = new SiteOperation(preparationSignal, () => {
      route.verifyCurrent();
      if (committed.current.navigation.dialog !== start.navigation.dialog) throw unavailable("总装入口已关闭，请重新打开。");
    });
    try {
      preparation.check();
      const previous = start.store;
      const sameSite = previous && target.kind === "open" && target.id === previous.frame.plan.id;
      let next = sameSite && (await readSiteHead(target.id, preparation))?.siteRev === previous.frame.siteRev
        ? previous : await prepareSiteTarget(target, preparation);
      if (target.kind !== "open") broadcastSiteHead(next);
      preparation.check();
      if (sameSite && next !== previous) {
        next = await start.reconcile(next, { signal: preparationSignal, verifyCurrent: () => preparation.check() }, preparation);
        preparation.check();
      }
      const result = awaitActivation(owner, { store: next, changed: previous !== next }, activation);
      if (next !== previous) {
        if (sameSite) {
          start.adopt(next);
          start.setIssue("已载入最新修订，请重新读取总装。");
        } else start.replace(next);
      }
      start.navigation.showSite();
      setSelection({ owner, committing: true });
      const activated = await result;
      signal.throwIfAborted();
      route.verifyCurrent();
      if (activeSite()?.store !== next || committed.current.navigation.dialog !== "site") throw unavailable("总装工作区已变更。");
      return activated;
    } finally {
      if (attempt.current === owner) {
        attempt.current = undefined;
        setSelection(undefined);
      }
    }
  }

  const publicationPending = useRef(publicationUnconfirmed);
  useLayoutEffect(() => { publicationPending.current = publicationUnconfirmed; });

  function layoutSelection(): LayoutSelection {
    const { store, manualLayout, confirmation, syncError, uncertain } = committed.current;
    return { store, frame: store?.frame, manual: manualLayout,
      confirmed: confirmation === "published" && !syncError && !uncertain && !publicationPending.current };
  }

  function checkLayout(selected: LayoutSelection, owner?: SelectionAttempt) {
    const state = committed.current;
    const { busy, dirty, edit } = state.actions.readBlocked();
    if (dirty || edit) throw editError("project_not_saved", "Confirm the current project save in Studio.");
    if (attempt.current !== owner || state.isWorking() || !owner && busy) throw editError("operation_busy", "Wait for the current operation.");
    if (state.hasPending()) throw editError("proposal_pending", "Review the pending Site proposal in Studio.");
    const now = layoutSelection();
    if (!now.store || now.store !== selected.store || now.frame !== selected.frame || now.manual !== selected.manual) {
      throw unavailable("The selected Site or layout approval setting changed. Read the current workspace.");
    }
    if (!now.confirmed) throw editError("site_sync_required", "Confirm the Site synchronization in Studio.");
    if (state.incomingRev !== undefined && state.incomingRev > now.store.frame.siteRev) {
      throw editError("stale_site", "Load the latest Site layout before submitting a proposal.");
    }
    if (state.navigation.dialog && state.navigation.dialog !== "site") throw unavailable("请先关闭当前对话框。");
  }

  function stageLayout(selected: LayoutSelection, candidate: Proposal) {
    checkLayout(selected);
    const state = committed.current;
    state.stage(candidate);
    if (state.navigation.dialog !== "site") state.navigation.showSite();
  }

  async function publishLayout<T>(selected: LayoutSelection, route: ProjectLiveScope, use: (layout: LayoutAttempt) => Promise<T>) {
    checkLayout(selected);
    const start = committed.current;
    const owner: SelectionAttempt = { stop: new AbortController() };
    const lifetime = start.selectionSignal();
    const signal = AbortSignal.any([route.signal, lifetime, owner.stop.signal]);
    attempt.current = owner;
    setSelection({ owner, committing: false });
    start.setIssue("");
    const verifyCurrent = () => checkProjectLiveScope({ ...route, signal });
    const owns = () => attempt.current === owner && !lifetime.aborted;
    try {
      return await use({ signal, verifyCurrent,
        verifyWriter() { verifyCurrent(); checkLayout(selected, owner); },
        prepare: start.prepareLayout,
        unconfirmed(error) { if (owns()) start.layoutUnconfirmed(error); },
        async activate(store, head) {
          verifyCurrent();
          if (!owns() || committed.current.store !== start.store) throw unavailable("总装工作区已变更。");
          await new Promise<void>((resolve, reject) => {
            const abort = () => { owner.layout = undefined; reject(signal.reason); };
            owner.layout = { store, focus: start.focus, linked: start.linked, finish(error) {
              signal.removeEventListener("abort", abort);
              if (error) reject(error);
              else resolve();
            } };
            signal.addEventListener("abort", abort, { once: true });
            start.adoptLayout(store, head);
            setSelection({ owner, committing: true });
          });
          verifyCurrent();
        },
      });
    } finally {
      if (attempt.current === owner) {
        attempt.current = undefined;
        setSelection(undefined);
      }
    }
  }

  function checkUnit(input: SiteUnitInput, beforeLock = false) {
    const state = committed.current;
    const { dirty, busy, edit } = state.actions.readBlocked();
    if (dirty || edit) throw editError("project_not_saved", "Confirm the current project save in Studio.");
    if (attempt.current || state.isWorking() || beforeLock && busy) throw editError("operation_busy", "Wait for the current operation.");
    if (state.hasPending()) throw editError("proposal_pending", "Review the pending Site proposal in Studio.");
    if (!state.store || state.store.frame.plan.id !== input.siteId) throw unavailable("请先打开指定总装。");
    if (publicationPending.current || state.syncError || state.uncertain || state.confirmation !== "published") {
      throw editError("site_sync_required", "Confirm the Site synchronization in Studio.");
    }
    if (state.navigation.dialog && state.navigation.dialog !== "site") throw unavailable("请先关闭当前对话框。");
    state.checkUnit(input);
  }

  async function transitionUnit<T>(input: SiteUnitInput, route: ProjectLiveScope, hooks: Omit<UnitTransitionHooks, "published">,
    confirm: (activation: UnitActivation) => Promise<T>) {
    checkUnit(input);
    const start = committed.current;
    const owner: SelectionAttempt = { stop: new AbortController() };
    attempt.current = owner;
    setSelection({ owner, committing: false });
    const signal = AbortSignal.any([owner.stop.signal, start.selectionSignal(), ...(hooks.signal ? [hooks.signal] : [])]);
    const preparation = { signal: AbortSignal.any([signal, route.signal]), verifyCurrent() {
      checkProjectLiveScope(route);
      signal.throwIfAborted();
      if (attempt.current !== owner || committed.current.store !== start.store ||
          committed.current.navigation.dialog !== start.navigation.dialog) throw unavailable("总装工作区已变更。");
      committed.current.checkUnit(input);
    } };
    return withUnitPublication(async published => {
      try {
        const result = await start.transitionUnit(input, preparation, { ...hooks, published });
        const activated = await new Promise<UnitActivation>((resolve, reject) => {
          const abort = () => { owner.unit = undefined; reject(signal.reason); };
          owner.unit = { result, finish(error) {
            signal.removeEventListener("abort", abort);
            if (error || signal.aborted) reject(error ?? signal.reason);
            else resolve({ ...result, signal });
          } };
          signal.addEventListener("abort", abort, { once: true });
          setSelection({ owner, committing: true });
          if (signal.aborted) abort();
        });
        return await confirm(activated);
      } finally {
        if (attempt.current === owner) {
          attempt.current = undefined;
          setSelection(undefined);
        }
      }
    }, broadcastSiteHead);
  }

  useLayoutEffect(() => {
    const host: SiteHost = {
      current: () => current.current,
      panelOpen: () => committed.current.navigation.dialog === "site",
      checkEnter: (target, source) => checkEnter(committed.current, target, source, Boolean(attempt.current)),
      enter, checkUnit: input => checkUnit(input, true), transitionUnit,
      layoutSelection, checkLayout, stageLayout, publishLayout,
    };
    const unbind = bindSiteHost(host);
    return () => {
      unbind();
      attempt.current?.stop.abort();
      attempt.current = undefined;
    };
  }, []);

  function enterFromUI(target: SiteTarget) {
    const state = committed.current;
    if (publicationUnconfirmed && target.kind !== "open") {
      state.navigation.showSites();
      return;
    }
    try { checkEnter(state, target, "ui", Boolean(attempt.current), true); }
    catch (error) { state.setIssue(error instanceof Error ? error.message : String(error)); return; }
    void state.actions.run("正在打开总装", async route => {
      try { await enter(target, route, "ui"); }
      catch (error) {
        if (route.signal.aborted) return;
        if (error instanceof SitePublicationUnconfirmed && target.kind !== "open") {
          setPublicationUnconfirmed(true);
          state.navigation.showSites();
        } else if (!(error instanceof DOMException && error.name === "AbortError")) {
          state.setIssue(error instanceof Error ? error.message : String(error));
        }
      }
    }, { saving: true });
  }

  return { selecting: Boolean(selection), enterFromUI, propose, selectionInProgress: () => Boolean(attempt.current),
    publicationUnconfirmed, clearUnconfirmedPublication: () => setPublicationUnconfirmed(false),
    showPublicationLibrary: () => committed.current.navigation.showSites(),
    cancelSelection: () => { if (attempt.current && !attempt.current.activation) attempt.current.stop.abort(); } };
}
