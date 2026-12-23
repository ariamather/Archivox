import type { ByteSink, ByteSource } from "../../project-file/src/v6Container.ts";
import { writeProject, type OpenedV6Project, type PinnedProject } from "../../project-file/src/v6Project.ts";
import { writeProjectSlots } from "../../project-file/src/v6ProjectSlots.ts";
import { freezeHistoryValue } from "../../core/src/historySteps.ts";
import { designAssets, type DesignAssets } from "./designAssets.ts";
import { contentOf, RecordPool, type FrozenContent, type UnitHead } from "./heads.ts";
import { digest, envelope, normalizeManifest, sub, type SiteManifest, type UnitEntry } from "./manifest.ts";
import { binding, checkTerritory, normalizeSiteName, pin, SiteView, type SiteFrame, type UnitBinding } from "./siteView.ts";

export function onlyRunChanged(original: PinnedProject, project: PinnedProject) {
  const { workflowRun: before, ...old } = original.manifest;
  const { workflowRun: after, ...next } = project.manifest;
  return before?.hash !== after?.hash && digest(old) === digest(next);
}

export function proposeLayout(frame: SiteFrame, input: SiteManifest) {
  const plan = normalizeManifest(input);
  if (plan.id !== frame.plan.id) throw new Error("Cannot change Site identity");
  const changed = (Object.keys(plan) as (keyof SiteManifest)[]).filter(key => digest(frame.plan[key] ?? null) !== digest(plan[key] ?? null));
  if (frame.plan.route && !plan.route) changed.push("route");
  if (frame.plan.checklist && !plan.checklist) changed.push("checklist");
  return freezeHistoryValue({base:pin(frame), plan, diff:changed.map(field => ({
    field,before:frame.plan[field] ?? null,after:plan[field] ?? null,
  }))});
}
export type Proposal = ReturnType<typeof proposeLayout>;

export function checkedFrame(frame: SiteFrame): SiteFrame {
  const { name, ...rest } = frame;
  const named = Object.hasOwn(frame, "name") ? { name: normalizeSiteName(name) } : {};
  const plan = normalizeManifest(frame.plan);
  const heads = Object.create(null), content = Object.create(null);
  for (const item of [...plan.units,...plan.instances]) {
    checkTerritory(item,frame);
    if ("content" in item) content[item.content.snapshot] = frame.content[item.content.snapshot];
    else heads[item.id] = frame.heads[item.id];
  }
  return Object.freeze({...rest,...named,plan,heightfields:undefined,palettes:undefined,...designAssets(plan,frame),
    heads:Object.freeze(heads),content:Object.freeze(content)});
}

export type LayoutHistory = DesignAssets & {
  layouts: SiteManifest[]; cursor: number;
  projects: Map<string, UnitHead>; content: Map<string, FrozenContent>;
};

/** Layout history stores no Unit revisions. Removed projects stay available for layout undo. */
export class SiteStore {
  readonly pool: RecordPool;
  readonly #snapshots: Map<string,SiteFrame>;
  readonly #projects: Map<string,UnitHead>;
  readonly #content: Map<string,FrozenContent>;
  readonly #design: DesignAssets;
  readonly #layouts: SiteManifest[];
  #cursor = 0;
  #frame: SiteFrame;

  constructor(frame: SiteFrame | SiteStore, pool: RecordPool, snapshots = new Map<string,SiteFrame>(), history?: LayoutHistory) {
    this.pool = pool;
    if (frame instanceof SiteStore) {
      this.#frame = frame.#frame;
      this.#design = {heightfields:{...frame.#design.heightfields},palettes:{...frame.#design.palettes}};
      this.#layouts = frame.#layouts.slice();
      this.#cursor = frame.#cursor;
      this.#snapshots = frame.snapshots();
      this.#projects = new Map(frame.#projects);
      this.#content = new Map(frame.#content);
      return;
    }
    this.#frame = checkedFrame(frame);
    this.#layouts = history?.layouts.map(normalizeManifest) ?? [this.#frame.plan];
    this.#cursor = history?.cursor ?? 0;
    this.#projects = new Map(history?.projects);
    this.#content = new Map(history?.content);
    this.#design = {heightfields:{...history?.heightfields,...this.#frame.heightfields},palettes:{...history?.palettes,...this.#frame.palettes}};
    this.#snapshots = new Map(snapshots);
    for (const unit of frame.plan.units) this.#projects.set(unit.projectId,frame.heads[unit.id]);
    for (const asset of Object.values(frame.content)) this.#content.set(asset.snapshot,asset);
  }
  static async create(plan: SiteManifest, projects: Record<string,PinnedProject>, content: FrozenContent[] = [],
    initial: DesignAssets & { name?: string } = {}) {
    const pool = new RecordPool();
    const heads: Record<string,UnitHead> = Object.create(null);
    for (const unit of plan.units) heads[unit.id] = await pool.head(projects[unit.projectId]);
    return new SiteStore({...initial,plan,heads,siteRev:0,content:Object.fromEntries(content.map(asset => [asset.snapshot,asset]))},pool);
  }
  get frame() { return this.#frame; }
  /** Stage a durable write without publishing a candidate to readers. Only the small head maps are copied. */
  copy() { return new SiteStore(this, this.pool); }
  /** Keep only the heads needed to undo a removal. Current heads always win. */
  layoutHistory(): LayoutHistory {
    const projects = new Map<string,UnitHead>(), content = new Map<string,FrozenContent>();
    const live = new Set(this.#frame.plan.units.map(u => u.projectId));
    for (const plan of this.#layouts) {
      for (const {projectId} of plan.units) if (!live.has(projectId)) projects.set(projectId,this.#projects.get(projectId)!);
      for (const {content:{snapshot}} of plan.instances) if (!this.#frame.content[snapshot]) content.set(snapshot,this.#content.get(snapshot)!);
    }
    return { ...this.#design, layouts:this.#layouts.slice(), cursor:this.#cursor, projects, content };
  }
  view() { return new SiteView(this.#frame); }
  binding(id: string) { return binding(this.#frame,id); }
  snapshots() { return new Map(this.#snapshots); }
  snapshot(name: string) {
    if (!name.trim() || this.#snapshots.has(name)) throw new Error("Invalid or duplicate snapshot " + name);
    this.#snapshots.set(name,this.#frame);
    this.#frame = Object.freeze({...this.#frame,siteRev:this.#frame.siteRev+1});
  }
  branch(name: string) {
    const frame = this.#snapshots.get(name);
    if (!frame) throw new Error("Unknown snapshot " + name);
    return new SiteStore(frame,this.pool,this.#snapshots);
  }
  freezeUnit(id: string) {
    const content = contentOf(this.#frame.heads[id]);
    this.#content.set(content.snapshot,content);
    return content;
  }
  async commit(expected: UnitBinding, project: PinnedProject) {
    const original = this.#frame.heads[expected.unitId]?.project;
    const owner = this.#frame.plan.units.find(unit => unit.id === expected.unitId);
    const sourceId = project.manifest.sourceProjectId;
    if (original?.manifest.sourceProjectId !== sourceId && owner?.projectId !== sourceId) throw new Error("Wrong Unit project " + expected.unitId);
    // A workflow-only publication changes the manifest CAS but not the scene revision
    // against which the active editor validated its pending candidate.
    return this.#publish(expected,project,!!original && onlyRunChanged(original,project));
  }
  /** An independent v6 import can re-key the project, but opening it must preserve the exact confirmed root. */
  async checkout(expected: UnitBinding, project: PinnedProject) {
    if (project.manifest.currentRoot.hash !== this.#frame.heads[expected.unitId]?.project.manifest.currentRoot.hash) {
      throw new Error("Changed checkout " + expected.unitId);
    }
    return this.#publish(expected,project);
  }
  async #publish(expected: UnitBinding, project: PinnedProject, progressOnly = false) {
    const head = await this.pool.head(project,expected.revision+Number(!progressOnly));
    const {unitId} = expected, current = this.binding(unitId);
    if (expected.siteId !== current.siteId || expected.revision !== current.revision ||
        expected.root !== current.root || expected.contractHash !== current.contractHash) {
      throw new Error("Stale Unit " + unitId);
    }
    const frame = this.#frame, unit = frame.plan.units.find(u => u.id === unitId)!;
    const heads = Object.freeze({...frame.heads,[unitId]:head});
    checkTerritory(unit,{...frame,heads});
    this.#projects.set(unit.projectId,head);
    this.#frame = Object.freeze({...frame,siteRev:frame.siteRev+1,heads});
  }
  #layout(plan: SiteManifest, assets?: DesignAssets) {
    const heads = Object.fromEntries(plan.units.map(u => [u.id,this.#projects.get(u.projectId)!]));
    this.#frame = checkedFrame({...this.#frame,plan,heads,siteRev:this.#frame.siteRev+1,content:Object.fromEntries(this.#content),
      heightfields:{...this.#design.heightfields,...assets?.heightfields},palettes:{...this.#design.palettes,...assets?.palettes}});
    Object.assign(this.#design.heightfields!,this.#frame.heightfields);
    Object.assign(this.#design.palettes!,this.#frame.palettes);
  }
  async approve(proposal: Proposal, additions: Record<string,PinnedProject> = {}, assets?: DesignAssets) {
    const added = new Map<string,UnitHead>();
    for (const [id,project] of Object.entries(additions)) added.set(id,await this.pool.head(project));
    const {plan,base} = proposal;
    if (base.siteRev !== this.#frame.siteRev || base.manifest !== digest(this.#frame.plan) || plan.id !== this.#frame.plan.id) {
      throw new Error("Stale layout proposal");
    }
    for (const unit of plan.units) {
      const before = this.#frame.plan.units.find(u => u.id === unit.id);
      if (before && before.projectId !== unit.projectId) throw new Error("Cannot swap project for " + unit.id);
    }
    for (const id of added.keys()) if (this.#projects.has(id)) throw new Error("Existing project " + id);
    for (const [id,head] of added) this.#projects.set(id,head);
    try { this.#layout(plan,assets); }
    catch (error) {
      for (const id of added.keys()) this.#projects.delete(id);
      throw error;
    }
    this.#layouts.splice(++this.#cursor,Infinity,this.#frame.plan);
    if (this.#layouts.length > 64) { this.#layouts.shift(); this.#cursor--; }
  }
  undo() { if (this.#cursor) { this.#layout(this.#layouts[this.#cursor-1]); this.#cursor--; } }
  redo() { if (this.#cursor+1 < this.#layouts.length) { this.#layout(this.#layouts[this.#cursor+1]); this.#cursor++; } }

  async extract(unitId: string, sink: ByteSink, context?: {source: ByteSource; hash: string}) {
    const {plan,heads,siteRev} = this.#frame;
    const {origin,territory} = plan.units.find(u => u.id === unitId)!;
    const {min,max} = envelope(territory);
    const slots = await writeProjectSlots({
      "site.json": {version:1,siteId:plan.id,unitId,planRev:siteRev,sourceHash:null,terrainDigest:digest(plan.terrain),
        frame:{worldOrigin:origin,rotation:0},envelope:{min:sub(min,origin),max:sub(max,origin)},contextHash:context?.hash ?? digest(null)},
      ...(context && {"context.vpage":context.source}),
    },this.pool.intern);
    const {siteLink,contextBundle,...manifest} = heads[unitId].project.manifest;
    const linked = await this.pool.withManifest({...manifest,siteLink:slots["site.json"],
      ...(context && {contextBundle:slots["context.vpage"]})});
    return writeProject(linked,manifest.mode,sink);
  }
  async reimport(project: OpenedV6Project, action: {fork: UnitEntry} | {replace: UnitBinding}) {
    const link = project.slots["site.json"];
    const frame = this.#frame;
    if (!link || link.siteId !== frame.plan.id) throw new Error("Wrong SiteLink");
    const {siteLink,contextBundle,...manifest} = project.manifest;
    // Keep the detached head on its own lease until commit copies its reachable records.
    const head = await this.pool.withManifest("fork" in action ? {...manifest,sourceProjectId:action.fork.projectId} : manifest);
    const detached = {...project,manifest:head.manifest,manifestRef:head.manifestRef};
    if ("replace" in action) {
      if (link.unitId !== action.replace.unitId) throw new Error("Wrong replacement Unit");
      return this.#publish(action.replace,detached);
    }
    const plan = {...frame.plan,units:[...frame.plan.units,action.fork]};
    return this.approve(proposeLayout(frame,plan),{[action.fork.projectId]:detached});
  }
}
