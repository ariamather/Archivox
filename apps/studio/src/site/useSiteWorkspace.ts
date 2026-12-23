import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { checkProjectLiveScope, isScopeCurrent } from "../projectStore/scope.ts";
import { projectHeadToken, sameProjectGuard, type ProjectHead } from "../projectStore/records.ts";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { proposeLayout, SiteStore, type Proposal, type UnitEntry } from "../../../../packages/masterplan/src/index.ts";
import type { PinnedProject } from "../../../../packages/project-file/src/v6Project.ts";
import type { ProjectSession } from "../project/useProjectLibrary.ts";
import { listenForProjectUpdates, type OpenProject } from "../project/useProjectSession.ts";
import { pageSceneFromRoot, type PageScene } from "../projectSceneProjection.ts";
import { readProjectHead } from "../projectStore/session.ts";
import { matchesSavedHead } from "../projectWriteSet.ts";
import { withUnitProject } from "../projectStore/projectExport.ts";
import type { ProjectLiveScope } from "../projectStore/scope.ts";
import * as repo from "../projectStore/sites.ts";
import { applySiteProposal, prepareLayoutCopy } from "./layoutProposal.ts";
import { readWorkflowRun } from "../workflowStorage.ts";
import { unitRun } from "./workflow.ts";
import { nearScene, withHalo } from "./nearScene.ts";
import { runSiteAction, sameUnitPin, saveUnit, syncUnit, type SiteAction } from "./session.ts";
import { broadcastSiteHead, siteHeadChannel } from "./useSiteLibrary.ts";
import { useSiteSelection, type SiteNavigation } from "./useSiteSelection.ts";

import { detachUnit, openUnit, prepareAgentUnit, publishCheckout, requireSavedUnitPin, stationaryUnitProject, verifyLocal, verifyUnitSiteHead,
  type UnitLink as Focus, type SiteUnitInput, type UnitTransitionHooks, type UnitActivation } from "./unitTransition.ts";

type Workspace = { store: SiteStore; link?: Focus };
type Confirmation = "local" | "published";
function syncRequest(store: SiteStore, focus: string | undefined, projectId: string | undefined,
  generation: number | undefined, workflowEpoch: number, incoming?: number) {
  return JSON.stringify([store.frame.plan.id, store.frame.siteRev, focus, projectId, generation, workflowEpoch, incoming]);
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function projectHalo(store: SiteStore, focus: string) {
  try { return nearScene(store.frame, focus, true); }
  catch (error) { return { error: message(error) }; }
}

export function useSiteWorkspace(session: ProjectSession, activate: (project: OpenProject) => void, navigation: SiteNavigation) {
  const [workspace, setWorkspace] = useState<Workspace>();
  const [pending, setPending] = useState<Proposal>();
  const [manualLayout, setManualLayout] = useState(false);
  const review = useRef<Proposal>(undefined);
  const [incoming, receive] = useState<SiteStore>();
  const [issue, setIssue] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [workflowEpoch, refreshWorkflow] = useState(0);
  const [syncError, setSyncError] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const { project, handle, dirty, actions } = session;
  const { store, link } = workspace ?? {};
  const focus = link && link.projectId === project?.id ? link.unitId : undefined;
  const publishedFocus = link?.checkout ? undefined : focus;
  const generation = project?.generation;
  const checked = useRef<string | undefined>(undefined);
  const committedIncoming = useRef(incoming);
  const lifetime = useRef(new AbortController());
  const active = useRef<AbortController>(undefined);
  const selection = useSiteSelection({
    navigation, store, focus: publishedFocus, linked: Boolean(link), selectionSignal: () => lifetime.current.signal,
    actions, isWorking: () => Boolean(active.current) || publishing, hasPending: () => Boolean(review.current),
    stage: setProposal, confirmation, syncError, uncertain, replace: replaceSelection, reconcile, adopt: adoptPublished, setIssue,
    checkUnit, transitionUnit, manualLayout, incomingRev: incoming?.frame.plan.id === store?.frame.plan.id ? incoming?.frame.siteRev : undefined,
    prepareLayout: (candidate, head, scope) => prepareLayoutCopy(store!, candidate, link, head, scope),
    adoptLayout, layoutUnconfirmed: syncFailed,
  });
  const { selecting, enterFromUI, propose, selectionInProgress, cancelSelection } = selection;
  const busy = !!session.busy || dirty || publishing || selecting;
  const layoutToggleDisabled = busy || Boolean(pending || syncError || uncertain || selection.publicationUnconfirmed) || confirmation !== "published";

  function toggleLayoutApproval(value: boolean) {
    const { busy, dirty, edit } = actions.readBlocked();
    if (!layoutToggleDisabled && !busy && !dirty && !edit && !active.current && !selectionInProgress() && !review.current) setManualLayout(value);
  }

  useLayoutEffect(() => {
    return () => {
      lifetime.current.abort();
      lifetime.current = new AbortController();
      active.current?.abort();
      active.current = undefined;
    };
  }, []);
  useLayoutEffect(() => { committedIncoming.current = incoming; }, [incoming]);

  useEffect(() => {
    if (!focus || !link) return;
    const selected = lifetime.current.signal;
    function update(data: { projectId?: string }) {
      if (!selected.aborted && data?.projectId === link!.projectId) refreshWorkflow(n => n + 1);
    }
    const channel = listenForProjectUpdates("voxel-workflow-update", ({ data }) => update(data));
    const local = (event: Event) => update((event as CustomEvent).detail);
    window.addEventListener("voxel-workflow-update", local);
    return () => { channel?.close(); window.removeEventListener("voxel-workflow-update", local); };
  }, [focus, link]);

  useEffect(() => {
    if (!store) return;
    const stop = new AbortController();
    const selected = lifetime.current.signal;
    let reading: AbortController | undefined;
    const { plan: { id }, siteRev } = store.frame;
    const updates = listenForProjectUpdates(siteHeadChannel, ({ data }) => {
      if (selected.aborted || data?.id !== id || data.siteRev <= siteRev) return;
      reading?.abort();
      reading = new AbortController();
      const signal = AbortSignal.any([stop.signal, selected, reading.signal]);
      void repo.loadSite(id, new repo.SiteOperation(signal)).then(next => {
        if (!signal.aborted) receive(old => signal.aborted || old && old.frame.siteRev > next.frame.siteRev ? old : next);
      }, error => { if (!signal.aborted) setIssue(message(error)); });
    });
    return () => { stop.abort(); updates?.close(); };
  }, [store]);
  function setProposal(next?: Proposal) {
    review.current = next;
    setPending(next);
  }
  function adopt(next: SiteStore) {
    const owner = link && next.frame.heads[link.unitId]?.project.manifest.sourceProjectId;
    setWorkspace({ store: next, link: link && owner === link.projectId ? { unitId: link.unitId, projectId: link.projectId } : undefined });
    receive(old => old?.frame.plan.id === next.frame.plan.id && old.frame.siteRev > next.frame.siteRev ? old : undefined);
  }
  function published() {
    setConfirmation("published");
    setUncertain(false);
    setSyncError("");
  }
  function syncFailed(error: unknown) {
    setUncertain(error instanceof repo.SitePublicationUnconfirmed);
    setSyncError("本地工程已保留，总装导出已暂停。 " + message(error));
  }
  function adoptPublished(next: SiteStore) {
    adopt(next);
    published();
  }
  function adoptLayout(next: SiteStore, head: ProjectHead) {
    if (link) checked.current = syncRequest(next, focus, head.id, head.generation, workflowEpoch);
    adoptPublished(next);
  }
  async function reconcile(base: SiteStore, scope: ProjectLiveScope, operation: repo.SiteOperation,
    confirmPin?: (head: OpenProject["head"]) => void) {
    const head = focus && handle?.readHistory()?.head;
    const unitId = link?.checkout ? link.unitId : focus;
    const local = link?.checkout && !head ? await readProjectHead(link.projectId, scope) : head;
    if (link?.checkout && (!local || local.summary.archived)) throw new Error("请在工程库中恢复本地工程。");
    if (!local || !unitId) return base;
    const next = await withUnitProject(local, scope, async pin => {
      const publication = { operation, verifyRetry: () => verifyLocal(local, pin, scope) };
      if (link?.checkout) return saveUnit(repo, base, store!.binding(unitId), pin, true, publication);
      const synced = await syncUnit(repo, store!, unitId, pin, base, publication);
      // A conflict rebase starts from a newer revision, even if it publishes the same local pin.
      if (confirmPin && operation.publishedRoot && synced.frame.siteRev === base.frame.siteRev + 1 &&
          repo.publishedSiteRoot(synced) === operation.publishedRoot && sameUnitPin(synced.frame.heads[unitId]?.project, pin)) {
        confirmPin(local);
      }
      return synced;
    });
    if (next !== base) broadcastSiteHead(next);
    return next;
  }
  function synchronize(reload = false) {
    if (busy || !store || selectionInProgress() || actions.readBlocked().busy || (reload ? uncertain : !!syncError)) return;
    const latest = incoming?.frame.plan.id === store.frame.plan.id && incoming.frame.siteRev > store.frame.siteRev ? incoming : undefined;
    const head = focus && handle?.readHistory()?.head;
    if (!reload && !head) {
      if (latest) adoptPublished(latest);
      return;
    }
    if (head && head.generation !== generation) return;
    const request = syncRequest(store, focus, project?.id, generation, workflowEpoch, latest?.frame.siteRev);
    if (!reload && checked.current === request) return;
    run(async (scope, operation) => {
      checked.current = request;
      if (head) setConfirmation("local");
      const base = reload ? await repo.loadSite(store.frame.plan.id, operation) : latest ?? store;
      let confirmed = false;
      const confirmPin = !reload && !latest && !link?.checkout && focus && head ?
        (local: OpenProject["head"]) => { confirmed = matchesSavedHead(local, head); } : undefined;
      const next = await reconcile(base, scope, operation, confirmPin);
      return () => {
        if (confirmed && !scope.signal.aborted && committedIncoming.current === incoming) {
          checked.current = syncRequest(next, focus, project?.id, generation, workflowEpoch);
        }
        if (next !== store) adopt(next);
        published();
      };
    }, true);
  }
  useEffect(() => { synchronize(); }, [store, focus, handle, busy, generation, workflowEpoch, incoming]);
  const selectionSignal = lifetime.current.signal;
  async function verifyDelivery(operation = new repo.SiteOperation(selectionSignal)) {
    if (syncError || confirmation === "local") throw new Error("请先确认总装同步结果。");
    const { plan: { id }, siteRev } = store!.frame;
    if ((await repo.readSiteHead(id, operation))?.siteRev === siteRev) return;
    const next = await repo.loadSite(id, operation);
    operation.check();
    receive(old => selectionSignal.aborted || old && old.frame.siteRev > next.frame.siteRev ? old : next);
    throw new Error("另一窗口已更新总装，请确认最新版本后重新导出。");
  }
  function run(action: SiteAction, syncing = false) {
    if (busy || active.current || selectionInProgress() || actions.readBlocked().busy) return;
    const selected = lifetime.current.signal;
    const stop = new AbortController();
    active.current = stop;
    setIssue("");
    void actions.run(syncing ? "正在同步总装" : "正在处理总装", route => {
      if (syncing) setPublishing(true);
      return runSiteAction(route, selected, stop.signal, action, error => {
        if (syncing) {
          actions.refreshActive();
          syncFailed(error);
          if (!stop.signal.aborted) session.setError("总装同步待处理，请打开总装。");
        } else if (error instanceof repo.SitePublicationUnconfirmed) {
          setUncertain(true);
          setSyncError(message(error));
        } else if (!stop.signal.aborted) setIssue(message(error));
      });
    }, { saving: true }).finally(() => {
      if (active.current !== stop) return;
      active.current = undefined;
      if (syncing) setPublishing(false);
    });
  }
  function replaceSelection(next: SiteStore) {
    lifetime.current.abort();
    lifetime.current = new AbortController();
    checked.current = undefined;
    published();
    receive(undefined);
    setWorkspace({ store: next });
    setProposal(undefined);
  }
  function openFromLibrary(id: string) {
    // Recovery can return to the selected workspace even when entry is blocked.
    if (id === store?.frame.plan.id && (review.current || syncError || confirmation === "local")) {
      setIssue("");
      navigation.showSite();
    } else enterFromUI({ kind: "open", id });
  }
  function openEntry(trigger: HTMLElement) {
    setIssue("");
    if (store) navigation.showSite(trigger);
    else navigation.showSites(trigger);
  }
  function checkUnit(input: SiteUnitInput) {
    if (!store || store.frame.plan.id !== input.siteId) throw editError("site_unavailable", "Open the requested Site first.");
    if (store.frame.siteRev !== input.siteRev || incoming && incoming.frame.siteRev > input.siteRev) {
      throw editError("stale_site", "Refresh the Site revision before changing Units.");
    }
    const matches = link && link.unitId === input.unitId && link.projectId === input.projectId && publishedFocus === input.unitId;
    if (link?.checkout) throw editError("site_sync_required", "Confirm the outstanding Unit checkout in Studio.");
    if (link && !matches || input.action === "site.unfocus_unit" && !matches) {
      throw editError("unit_link_mismatch", "Return to the associated Unit project before ending its association.");
    }
  }

  async function transitionUnit(input: SiteUnitInput, scope: ProjectLiveScope, hooks: UnitTransitionHooks): Promise<UnitActivation> {
    const base = store!;
    const operation = new repo.SiteOperation(scope.signal, scope.verifyCurrent);
    const verifySite = async (expected: number, root?: string) =>
      verifyUnitSiteHead(await repo.readSiteUnitHead(input.siteId, operation), expected, root);
    const siteRoot = await verifySite(input.siteRev, repo.publishedSiteRoot(base));
    const prepared = await prepareAgentUnit(base, input, hooks.head, scope, Boolean(link), siteRoot, head => hooks.preflight(base, head));
    const { verifyRetainedUnit } = prepared;
    await verifySite(input.siteRev, siteRoot);
    const grant = await hooks.register(prepared.reservation);
    const opened = await prepared.open(session, grant);
    const target = opened?.head ?? hooks.head;
    let next = base;
    const checkout = Boolean(grant.reservation.importOpId);
    const targetWorkflow = verifyRetainedUnit ? prepared.reservation.sourceWorkflow : await stationaryUnitProject(target, scope);
    if (verifyRetainedUnit) await verifyRetainedUnit(base, await verifySite(input.siteRev, siteRoot), scope);
    else await prepared.verifySource();
    let targetSiteRoot: string = siteRoot;
    if (checkout) {
      const proof = { ...grant, phase: "checkout" as const, target: projectHeadToken(target), targetWorkflow, verifyCurrent: scope.verifyCurrent };
      try {
        const publication = new repo.SiteOperation(scope.signal, scope.verifyCurrent, proof);
        next = await publishCheckout(repo, base, input.unitId, opened!, scope, publication, true);
        if (next !== base) {
          hooks.published(next);
          if (!publication.publishedRoot) throw new Error("The Unit checkout root was not confirmed.");
          targetSiteRoot = publication.publishedRoot;
        }
      } catch (error) {
        if (isScopeCurrent(scope)) {
          syncFailed(error);
          setWorkspace({ store: base, link: { unitId: input.unitId, projectId: target.id, checkout: true } });
        }
        throw error;
      }
    }
    const verifiedRoot = await verifySite(next.frame.siteRev, targetSiteRoot);
    if (verifyRetainedUnit) await verifyRetainedUnit(next, verifiedRoot, scope);
    else {
      await prepared.verifySource();
      await requireSavedUnitPin(next, input.unitId, target, scope);
      if (!sameProjectGuard(targetWorkflow, await stationaryUnitProject(target, scope))) {
        throw editError("stale_guards", "The target workflow changed.");
      }
    }
    await verifySite(next.frame.siteRev, targetSiteRoot);
    operation.check();
    const retain = input.action === "site.unfocus_unit";
    const result: UnitActivation = {
      store: next, head: target, focus: retain ? undefined : input.unitId, changed: retain || !link,
      switched: Boolean(opened), targetWorkflow, verifyRetainedUnit, siteRoot: targetSiteRoot,
      localCopy: retain ? "retained" : checkout ? "created" : "reused",
    };
    hooks.activate(opened);
    checked.current = syncRequest(next, result.focus, target.id, target.generation, workflowEpoch);
    if (retain) setWorkspace(detachUnit(base));
    else if (!link) {
      adoptPublished(next);
      setWorkspace({ store: next, link: { unitId: input.unitId, projectId: target.id } });
      navigation.close();
    }
    return result;
  }

  function detach() {
    if (!link || review.current || active.current || selectionInProgress() || actions.readBlocked().busy || dirty) return;
    setWorkspace(detachUnit(store!));
  }
  function detachAfterSyncError() {
    run(async (_, operation) => {
      const next = await repo.loadSite(store!.frame.plan.id, operation);
      return () => {
        checked.current = undefined;
        setWorkspace({ store: next });
        receive(old => old && old.frame.siteRev > next.frame.siteRev ? old : undefined);
        published();
      };
    });
  }
  function change(update: (copy: SiteStore, scope: ProjectLiveScope) => void | Promise<void>, activate?: Focus, candidate?: Proposal) {
    if (review.current !== candidate) return;
    run(async (scope, operation) => {
      const next = store!.copy();
      await update(next, scope);
      if (next.frame.siteRev === store!.frame.siteRev) return;
      await repo.saveSite(next, store!.frame.siteRev, [], operation);
      broadcastSiteHead(next);
      return () => {
        const keep = focus && next.frame.heads[focus] === store!.frame.heads[focus];
        setWorkspace({ store: next, link: activate ?? (keep ? link : undefined) });
        setProposal(undefined);
        published();
      };
    });
  }
  function offline(ids: string[], operation: (store: SiteStore, active: Set<string>) => Promise<{ store: SiteStore }>) {
    if (review.current) return;
    run(async (scope, persistence) => {
      const current = store!;
      const projects = ids.map(id => current.frame.heads[id].project.manifest.sourceProjectId);
      const active = new Set<string>();
      for (const [i, project] of projects.entries()) {
        if (await readWorkflowRun(project, scope) || await unitRun(current.frame.heads[ids[i]].project, scope.signal)) active.add(ids[i]);
      }
      const { store: next } = await operation(current, active);
      await repo.saveSite(next, current.frame.siteRev, projects, persistence);
      broadcastSiteHead(next);
      return () => {
        setWorkspace({ store:next,link:link && !ids.includes(link.unitId) ? link : undefined });
        setProposal(undefined);
        published();
      };
    });
  }
  function approve(candidate: Proposal) {
    change((next, scope) => applySiteProposal(next, candidate, () => checkProjectLiveScope(scope)), undefined, candidate);
  }
  function edit(unit: UnitEntry, runId?: string) {
    if (review.current) return;
    run(async (scope, operation) => {
      const base = store!;
      if (runId) {
        const row = await unitRun(base.frame.heads[unit.id].project, scope.signal);
        if (row && row.run.runId !== runId) throw new Error("该清单项与当前活动工作流不一致，请检查运行 ID。");
      }
      const { opened, checkout } = await openUnit(session, base, unit, scope);
      operation.check();
      const link = { unitId: unit.id, projectId: opened.id };
      let next = base;
      if (checkout) {
        actions.savedList(opened.head);
        setConfirmation("local");
        try {
          next = await publishCheckout(repo, base, unit.id, opened, scope, operation);
          if (next !== base) broadcastSiteHead(next);
        } catch (error) {
          return () => {
            syncFailed(error);
            setWorkspace({ store: base, link: { ...link, checkout: true } });
            if (!scope.signal.aborted) activate(opened);
          };
        }
      }
      return () => {
        setWorkspace({ store: next, link });
        published();
        if (!scope.signal.aborted) {
          activate(opened);
          navigation.close();
        }
      };
    });
  }
  function attach(unit: UnitEntry) {
    change(async (next, scope) => {
      const head = handle?.readHistory()?.head;
      if (!head || head.id !== unit.projectId) throw new Error("请先打开待接入的工程。");
      const plan = next.frame.plan;
      await withUnitProject(head, scope, pin => next.approve(proposeLayout(next.frame, {
        ...plan, units: [...plan.units, unit],
      }), { [unit.projectId]: pin }));
    }, { unitId: unit.id, projectId: unit.projectId });
  }
  const halo = useMemo(() => store && publishedFocus ? projectHalo(store, publishedFocus) : undefined, [store, publishedFocus]);
  return { store, focus, linked: Boolean(link), busy, dirty, publishing, issue, setIssue, pending, propose: (next?: Proposal) => {
    if (next) propose(next);
    else if (!active.current && !selectionInProgress()) setProposal();
  }, edit, change, approve, offline, enterFromUI, openFromLibrary, openEntry,
    attach, run, project, halo, verifyDelivery, syncError, uncertain, confirmation, selecting, cancelSelection,
    manualLayout, layoutToggleDisabled, toggleLayoutApproval,
    publicationUnconfirmed: selection.publicationUnconfirmed, clearUnconfirmedPublication: selection.clearUnconfirmedPublication,
    showPublicationLibrary: selection.showPublicationLibrary,
    canCancel: !!active.current && !active.current.signal.aborted,
    cancel: () => active.current?.abort(), detach, detachAfterSyncError, retry: () => synchronize(true) };
}
export type SiteWorkspace = ReturnType<typeof useSiteWorkspace>;

export function useHaloScene(scene: PageScene, { halo, focus }: SiteWorkspace): PageScene {
  return useMemo(() => {
    if (!focus || !halo || "error" in halo || !halo.root.blockCount) return scene;
    const root = withHalo(scene.pageRoot, halo.root);
    if (!root) return scene;
    const pages = new Map(halo.pages);
    for (const key of scene.pageRoot.pageKeys()) pages.set(key, JSON.stringify([focus, pages.get(key)]));
    return { ...pageSceneFromRoot(root), sitePages: pages };
  }, [scene, halo, focus]);
}
