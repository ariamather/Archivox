import type { SiteUnitInput, UnitActivation, UnitTransitionHooks } from "./unitTransition.ts";
import type { ProjectHead } from "../projectStore/records.ts";
import { SiteStore, onlyRunChanged, contains, add, type Box, type Proposal, type SiteManifest, type UnitBinding, type XYZ } from "../../../../packages/masterplan/src/index.ts";
import { unitRun } from "./workflow.ts";
import { covers } from "../../../../packages/core/src/workflowGeometry.ts";
import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { sameUnitContract } from "../../../../packages/agent-tools/src/unit-binding.ts";
import type { PinnedProject } from "../../../../packages/project-file/src/v6Project.ts";
import { isScopeCurrent, type ProjectLiveScope } from "../projectStore/scope.ts";
import { SiteOperation, SiteRevisionConflict, type SiteCreation } from "../projectStore/sites.ts";

export interface SiteSession {
  store: SiteStore;
  focus?: string;
  linked?: boolean;
  /** Reserve the review synchronously or throw if a selection change or another review owns it. */
  propose(proposal: Proposal): void;
}

export type SiteTarget =
  | { kind: "open"; id: string }
  | { kind: "new"; name: string; creation?: SiteCreation }
  | { kind: "import"; file: File }
  | { kind: "branch"; store: SiteStore };

export type SiteActivation = { store: SiteStore; changed: boolean };
export type LayoutSelection = { store?: SiteStore; frame?: SiteStore["frame"]; manual: boolean; confirmed: boolean };
export type LayoutPreparation = (candidate: Proposal, head: ProjectHead, scope: ProjectLiveScope) =>
  Promise<{ next: SiteStore; inactive: string[]; additions: string[] }>;
export type LayoutAttempt = ProjectLiveScope & {
  verifyWriter(): void;
  prepare: LayoutPreparation;
  activate(store: SiteStore, head: ProjectHead): Promise<void>;
  unconfirmed(error: unknown): void;
};

export type SiteHost = {
  current(): SiteSession | undefined;
  panelOpen(): boolean;
  /** Use the same admission checks as enter before registering a creation intent. */
  checkEnter(target: SiteTarget, source: "ui" | "mcp"): void;
  enter(target: SiteTarget, route: ProjectLiveScope, source: "ui" | "mcp"): Promise<SiteActivation>;
  checkUnit(input: SiteUnitInput): void;
  transitionUnit<T>(input: SiteUnitInput, route: ProjectLiveScope, hooks: Omit<UnitTransitionHooks, "published">,
    confirm: (activation: UnitActivation) => Promise<T>): Promise<T>;
  layoutSelection(): LayoutSelection;
  checkLayout(selected: LayoutSelection): void;
  stageLayout(selected: LayoutSelection, candidate: Proposal): void;
  publishLayout<T>(selected: LayoutSelection, route: ProjectLiveScope, use: (attempt: LayoutAttempt) => Promise<T>): Promise<T>;
};

let host: SiteHost | undefined;
export function activeSite() { return host?.current(); }
export function activeSiteHost() { return host; }

export function requireSiteHost() {
  if (!host) throw editError("site_unavailable", "The Site workspace is unavailable.");
  return host;
}

export function bindSiteHost(next: SiteHost) {
  host = next;
  return () => { if (host === next) host = undefined; };
}

export function flatSite(id: string = crypto.randomUUID()): SiteManifest {
  return { id, format: "voxel-site", version: 1, terrain: { base: { kind: "flat", preset: "raised63" }, ops: [] },
    parcels: [], units: [], instances: [], links: [], ports: [], keepouts: [], kits: [], style: {}, checklist: [] };
}

type Point = { x: number; y: number; z: number };
const xyz = ({ x, y, z }: Point): XYZ => [x, y, z];

/** Check the entire stroke, including unchanged cells and pasted air, before creating a draft. */
export function acceptsStroke(site: SiteSession | undefined, range: { min: Point; max: Point }, mask?: ReadonlySet<string>) {
  if (!site?.focus) return true;
  const unit = site.store.frame.plan.units.find(u => u.id === site.focus)!;
  const min = add(xyz(range.min), unit.origin), max = add(xyz(range.max), unit.origin);
  const owns = (p: XYZ) => unit.territory.some(box => contains(box, p));
  if (mask) {
    for (const key of mask) if (!owns(add(key.split(",").map(Number) as XYZ, unit.origin))) return false;
    return true;
  }
  const point = ([x,y,z]: XYZ) => ({ x,y,z });
  return covers({ min:point(min), max:point(max) }, unit.territory.map(box => ({ min:point(box.min), max:point(box.max) })));
}

export interface SiteRepository {
  saveSite(store: SiteStore, expectedSiteRev: number | null, inactiveProjects?: readonly string[], operation?: SiteOperation): Promise<void>;
  loadSite(id: string, operation?: SiteOperation): Promise<SiteStore>;
}

export type SiteAction = (scope: ProjectLiveScope, operation: SiteOperation) => Promise<void | (() => void)>;

/** The original selection still owns a settled publication after its operation is cancelled. */
export async function runSiteAction(route: ProjectLiveScope, selection: AbortSignal, stop: AbortSignal,
  work: SiteAction, onError: (error: unknown) => void) {
  const signal = AbortSignal.any([route.signal, selection, stop]);
  const scope = { signal, verifyCurrent: route.verifyCurrent };
  const operation = new SiteOperation(signal, route.verifyCurrent);
  const ownsResult = () => !selection.aborted && isScopeCurrent(route);
  let apply: void | (() => void);
  try {
    operation.check();
    apply = await work(scope, operation);
  } catch (error) {
    if (ownsResult()) onError(error);
    return;
  }
  if (apply && ownsResult()) apply();
}

type Publication = { operation?: SiteOperation; strict?: boolean; verifyRetry?(): Promise<void> };

export function sameUnitPin(current: PinnedProject | undefined, local: PinnedProject) {
  return current?.manifest.sourceProjectId === local.manifest.sourceProjectId &&
    current.manifest.sourceRevision === local.manifest.sourceRevision && current.manifestRef.hash === local.manifestRef.hash;
}

function confirmedUnitPin(store: SiteStore, binding: UnitBinding, local: PinnedProject) {
  const { unitId } = binding;
  if (!sameUnitPin(store.frame.heads[unitId]?.project, local)) return false;
  if (!sameUnitContract(store.binding(unitId), binding)) throw new Error("Stale Unit " + unitId);
  return true;
}

/** Reconcile both broadcast orders against the editor's pinned graph, including no-patch workflow progress. */
export async function syncUnit(repo: SiteRepository, store: SiteStore, id: string, local: PinnedProject, latest = store,
  { operation = new SiteOperation(), verifyRetry }: Publication = {}) {
  const previous = store.frame.heads[id].project;
  const binding = store.binding(id);
  return publishUnit(repo, latest, operation, verifyRetry, async base => {
    const expected = await syncBinding(base, binding, previous, local, operation.signal);
    if (!expected) return;
    const next = base.copy();
    await next.commit(expected, local);
    return next;
  });
}

async function syncBinding(latest: SiteStore, expected: UnitBinding, previous: PinnedProject, local: PinnedProject, signal?: AbortSignal) {
  if (confirmedUnitPin(latest, expected, local)) return;
  const id = expected.unitId;
  const current = latest.frame.heads[id]?.project;
  if (sameUnitPin(previous,local) && current?.manifest.sourceProjectId !== local.manifest.sourceProjectId) {
    return; // A clean checkout was removed or replaced. Detach it.
  }
  if (!current || current.manifest.sourceProjectId !== local.manifest.sourceProjectId ||
      current.manifest.sourceRevision > local.manifest.sourceRevision ||
      current.manifest.sourceRevision === local.manifest.sourceRevision && !onlyRunChanged(current,local)) {
    throw new Error("单元版本冲突 " + id);
  }
  if (current.manifest.sourceRevision === local.manifest.sourceRevision) {
    const published = await unitRun(current, signal), incoming = await unitRun(local, signal);
    if (published && incoming) {
      if (published.run.runVersion >= incoming.run.runVersion) throw new Error("工作流版本冲突 " + id);
      // An intermediate workflow-only publication can arrive before the editor's newer one.
      // Keep the original contract and revision guards even when advancing the manifest CAS.
      if (published.run.runId === incoming.run.runId && onlyRunChanged(previous,current)) {
        const original = await unitRun(previous, signal);
        if (!original || original.run.runId === published.run.runId && original.run.runVersion < published.run.runVersion) {
          return { ...expected, root:current.manifestRef.hash };
        }
      }
    }
  }
  return expected;
}

export async function saveUnit(repo: SiteRepository, store: SiteStore, binding: UnitBinding, project: PinnedProject, checkout = false,
  { operation = new SiteOperation(), strict, verifyRetry }: Publication = {}) {
  return publishUnit(repo, store, operation, verifyRetry, async base => {
    if (confirmedUnitPin(base, binding, project)) return;
    const next = base.copy();
    if (checkout) await next.checkout(binding, project);
    else await next.commit(binding, project);
    return next;
  }, strict);
}

/** Rebuild from the newly published frame using the original Unit binding. */
async function publishUnit(repo: SiteRepository, base: SiteStore, operation: SiteOperation, verifyRetry: Publication["verifyRetry"],
  prepare: (base: SiteStore) => Promise<SiteStore | undefined>, strict?: boolean) {
  let conflict: SiteRevisionConflict | undefined;
  while (!conflict || operation.retry()) {
    operation.check();
    if (conflict) {
      const latest = await repo.loadSite(base.frame.plan.id, operation);
      if (latest.frame.siteRev <= base.frame.siteRev) throw conflict;
      base = latest;
    }
    const next = await prepare(base);
    operation.check();
    if (!next) return base;
    if (strict || conflict) await verifyRetry?.();
    operation.check();
    try {
      await repo.saveSite(next, base.frame.siteRev, [], operation);
      return next;
    } catch (error) {
      if (strict || !(error instanceof SiteRevisionConflict)) throw error;
      conflict = error;
    }
  }
  throw conflict;
}

export function localRange(origin: XYZ, size: { width: number; height: number; length: number }): Box {
  return { min: origin, max: add(origin, [size.width - 1, size.height - 1, size.length - 1]) };
}
