import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { projectManifestReadonlyReason, readV6DisplayTitle } from "../../../../packages/project-file/src/v6Manifest.ts";
import { getProjectStorageOperations } from "../projectStore/binding.ts";
import { checkProjectLiveScope, refreshProjectDocumentVisibility, type ProjectLiveScope } from "../projectStore/scope.ts";
import { readWorkflowReadStamp } from "../libraryStorage.ts";
import { projectHeadToken, sameProjectGuard, type ProjectHead, type Commit } from "../projectStore/records.ts";
import type { SiteUnitAction, SiteUnitGrant, UnitReservation } from "../projectStore/siteUnitEvidence.ts";
import { workflowHasRunningStage } from "../workflowRunGraph.ts";
import { writeProject, type PinnedProject } from "../../../../packages/project-file/src/v6Project.ts";
import type { SiteStore, UnitEntry } from "../../../../packages/masterplan/src/index.ts";
import type { ProjectSession } from "../project/useProjectLibrary.ts";
import type { OpenProject } from "../project/useProjectSession.ts";
import { readProjectHead } from "../projectStore/session.ts";
import { settleSelectedProject } from "../projectStore/edits.ts";
import { withUnitProject } from "../projectStore/projectExport.ts";
import { matchesSavedHead } from "../projectWriteSet.ts";
import { readWorkflowExecutionState, type ExecutionRow } from "../workflowExecutionStorage.ts";
import { asSource } from "./exchange.ts";
import { unitRun } from "./workflow.ts";
import { saveUnit, type SiteRepository } from "./session.ts";
import { publishedSiteRoot, type SiteOperation } from "../projectStore/sites.ts";

export type UnitLink = { unitId: string; projectId: string; checkout?: boolean };

export function requireUnitMode(mode: string | undefined) {
  if (mode === "strict_replication") {
    throw editError("unit_unavailable", "Change this Unit association in Studio while strict replication is enabled.");
  }
}

async function matchesUnit(existing: ProjectHead | null, project: PinnedProject, scope: ProjectLiveScope) {
  const { sourceRevision, currentRoot } = project.manifest;
  return Boolean(existing && !existing.summary.archived && existing.generation === sourceRevision &&
    existing.refs.current.hash === currentRoot.hash &&
    await withUnitProject(existing, scope, async pin => pin.manifestRef.hash === project.manifestRef.hash));
}

async function importUnit(session: ProjectSession, store: SiteStore, project: PinnedProject, scope: ProjectLiveScope,
  grant?: SiteUnitGrant) {
  const bytes = await asSource(sink => writeProject(project, project.manifest.mode, sink, scope.signal));
  let opened!: OpenProject;
  // Keep the editor pin on the outer route through activation.
  await settleSelectedProject({ source: { ...bytes, siteId: store.frame.plan.id, siteMode: project.manifest.mode } }, false, scope,
    (id, signal, document) => session.actions.openProject(id, signal, document, scope), next => { opened = next; },
    grant && { grant, saved: session.actions.savedList });
  return opened;
}

export async function openUnit(session: ProjectSession, store: SiteStore, unit: UnitEntry, scope: ProjectLiveScope) {
  const project = store.frame.heads[unit.id].project;
  const existing = await readProjectHead(project.manifest.sourceProjectId, scope);
  if (existing && await matchesUnit(existing, project, scope)) {
    return { opened: await session.actions.openProject(existing.id, scope.signal, undefined, scope), checkout: false };
  }
  return { opened: await importUnit(session, store, project, scope), checkout: true };
}

export async function stationaryUnitProject(head: ProjectHead, scope: ProjectLiveScope): Promise<Commit["guard"]> {
  const { project, run } = await readWorkflowExecutionState(head.id, scope);
  scope.verifyCurrent();
  if (!matchesSavedHead(project, head)) throw editError("stale_guards", "The saved project changed. Read its current state.");
  requireUnitMode(head.summary.workflowMode);
  if (run && !run.archived && ((run as ExecutionRow).execution?.attempt || workflowHasRunningStage(run.run) ||
      Object.values(run.run.nodes).some(node => node.status === "awaiting_review"))) {
    throw editError("workflow_active", "Settle the active workflow or wait for the Studio review.");
  }
  return run ? { runId: run.run.runId, runVersion: run.run.runVersion, ...(run.archived && { archived: true }) } : null;
}

export async function requireSavedUnitPin(store: SiteStore, unitId: string, head: ProjectHead, scope: ProjectLiveScope) {
  if (!await matchesUnit(head, store.frame.heads[unitId].project, scope)) {
    throw editError("site_sync_required", "The Unit pin differs from the saved editor head. Confirm Site synchronization in Studio.");
  }
}

type RetainedUnitCheck = (store: SiteStore, siteRoot: string, scope: ProjectLiveScope) => Promise<void>;

function retainedUnitCheck(head: ProjectHead, { siteId, unitId, siteRev, siteRoot, originalManifestHash, unitRevision,
  contractHash, sourceWorkflow }: UnitReservation): RetainedUnitCheck {
  return async (store, root, scope) => {
    checkProjectLiveScope(scope);
    const stamp = await readWorkflowReadStamp(head.id, scope);
    checkProjectLiveScope(scope);
    const { frame } = store;
    const storedRoot = publishedSiteRoot(store);
    if (frame.plan.id !== siteId || frame.siteRev !== siteRev || root !== siteRoot ||
        storedRoot !== undefined && storedRoot !== siteRoot) {
      throw editError("stale_site", "The published Site head changed.");
    }
    const unit = frame.heads[unitId];
    if (!unit || unit.project.manifestRef.hash !== originalManifestHash || unit.revision !== unitRevision ||
        store.binding(unitId).contractHash !== contractHash) {
      throw editError("site_sync_required", "Confirm the saved Unit pin in Studio.");
    }
    // The slot version changes on every workflow write, including archive and restore.
    if (!stamp || !matchesSavedHead(stamp.head, head) || stamp.runVersion !== sourceWorkflow?.runVersion) {
      throw editError("stale_guards", "The saved project or workflow changed. Read its current state.");
    }
  };
}

async function reuseCandidate(project: PinnedProject, scope: ProjectLiveScope) {
  const { sourceProjectId } = project.manifest;
  await refreshProjectDocumentVisibility(scope, sourceProjectId);
  const ops = await getProjectStorageOperations();
  const local = await ops.openProject(sourceProjectId, scope);
  if (local.status === "missing") return;
  if (local.status !== "ready") throw editError("unit_unavailable", "The saved Unit copy cannot be opened for editing.");
  const guard = local.head.summary.archived ? undefined : await stationaryUnitProject(local.head, scope);
  return { head: local.head, guard };
}

export async function prepareAgentUnit(store: SiteStore, input: SiteUnitInput, source: ProjectHead, scope: ProjectLiveScope,
  linked: boolean, siteRoot: string, preflight: (head: ProjectHead) => void) {
  const unit = store.frame.plan.units.find(unit => unit.id === input.unitId);
  const pinned = unit && store.frame.heads[unit.id]?.project;
  if (!pinned || pinned.readonlyReason || projectManifestReadonlyReason(pinned.manifest)) {
    throw editError("unit_unavailable", "Select an approved, saved and writable Unit.");
  }
  requireUnitMode(pinned.manifest.workflowMode);
  const prior = linked ? undefined : await reuseCandidate(pinned, scope);
  const reuse = linked ? source : prior?.head;
  const retain = linked && input.action === "site.unfocus_unit" && input.projectId === source.id &&
    pinned.manifest.sourceProjectId === source.id;
  const retainedWorkflow = retain ? await stationaryUnitProject(source, scope) : undefined;
  const matches = await matchesUnit(reuse ?? null, pinned, scope);
  if (linked && !matches) throw editError("site_sync_required", "Confirm the saved Unit pin in Studio.");
  const targetId = matches ? reuse!.id : crypto.randomUUID();
  const { sourceProjectId, sourceRevision, currentRoot, mode, size } = pinned.manifest;
  preflight(matches ? reuse! : { ...source, id: targetId, summary: { ...source.summary, size, title: readV6DisplayTitle(pinned.manifest) } });
  const sourceWorkflow = retainedWorkflow === undefined ? await stationaryUnitProject(source, scope) : retainedWorkflow;
  const { revision, contractHash } = store.binding(input.unitId);
  const reservation: UnitReservation = Object.freeze({
    siteId: input.siteId, unitId: input.unitId, siteRev: input.siteRev, siteRoot,
    targetId, ...(!matches && { importOpId: crypto.randomUUID(), updated: Date.now() }),
    mode, originalManifestHash: pinned.manifestRef.hash, originalRoot: currentRoot.hash,
    unitRevision: revision, contractHash, originProjectId: sourceProjectId, originRevision: sourceRevision,
    sourceExpected: projectHeadToken(source), sourceWorkflow,
    ...(matches && { reusedExpected: projectHeadToken(reuse!), reusedWorkflow: linked ? sourceWorkflow : prior?.guard ?? null }),
  });
  const verifyRetainedUnit = retain ? retainedUnitCheck(source, reservation) : undefined;
  await verifyRetainedUnit?.(store, siteRoot, scope);
  return {
    reservation,
    verifyRetainedUnit,
    async open(session: ProjectSession, grant: SiteUnitGrant) {
      if (!matches) return importUnit(session, store, pinned, scope, grant);
      if (targetId === source.id) return;
      const opened = await session.actions.openProject(targetId, scope.signal, undefined, scope);
      if (!matchesSavedHead(opened.head, reuse!)) throw editError("stale_guards", "The local Unit copy changed while it was opening.");
      return opened;
    },
    async verifySource() {
      if (!sameProjectGuard(sourceWorkflow, await stationaryUnitProject(source, scope))) {
        throw editError("stale_guards", "The source workflow changed. Read its current state.");
      }
      if (prior && !prior.head.summary.archived && prior.head.id !== source.id &&
          !sameProjectGuard(prior.guard ?? null, await stationaryUnitProject(prior.head, scope))) {
        throw editError("stale_guards", "The original Unit workflow changed.");
      }
    },
  };
}

export async function verifyLocal(head: OpenProject["head"], pin: PinnedProject, scope: ProjectLiveScope) {
  const captured = await unitRun(pin, scope.signal);
  const { project, run } = await readWorkflowExecutionState(head.id, scope);
  const active = run && !run.archived ? run.run : undefined;
  if (!matchesSavedHead(project, head) || active?.runId !== captured?.run.runId || active?.runVersion !== captured?.run.runVersion) {
    throw new Error("本地已确认版本或活动工作流已更新，请重试同步。");
  }
}

export async function publishCheckout(repo: SiteRepository, base: SiteStore, unitId: string, opened: OpenProject,
  scope: ProjectLiveScope, operation: SiteOperation, strict = false) {
  return withUnitProject(opened.head, scope, pin => {
    if (operation.unitCheckout) operation.bindUnitManifest(pin.manifestRef.hash);
    return saveUnit(repo, base, base.binding(unitId), pin, true,
      { operation, strict, verifyRetry: () => verifyLocal(opened.head, pin, scope) });
  });
}

export function detachUnit(store: SiteStore) {
  return { store };
}

export type SiteUnitInput = Readonly<{
  action: SiteUnitAction;
  siteId: string;
  unitId: string;
  siteRev: number;
  projectId: string;
}>;

export type UnitActivation = {
  signal?: AbortSignal;
  store: SiteStore;
  head: OpenProject["head"];
  focus?: string;
  changed: boolean;
  switched: boolean;
  targetWorkflow: Commit["guard"];
  verifyRetainedUnit?: RetainedUnitCheck;
  siteRoot: string;
  localCopy: "created" | "reused" | "retained";
};


export type UnitTransitionHooks = {
  head: ProjectHead;
  signal?: AbortSignal;
  preflight(store: SiteStore, head: ProjectHead): void;
  register(reservation: UnitReservation): Promise<SiteUnitGrant>;
  published(store: SiteStore): void;
  activate(opened?: OpenProject): void;
};


export function verifyUnitSiteHead(head: { siteRev: number; root: string } | null | undefined, siteRev: number, root?: string) {
  if (head?.siteRev !== siteRev || root !== undefined && head.root !== root) {
    throw editError("stale_site", "The published Site head changed.");
  }
  return head.root;
}
