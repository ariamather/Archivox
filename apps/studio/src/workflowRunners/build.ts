import { siteInputHash } from "../../../../packages/masterplan/src/siteStyle.ts";
import { workflowArtifactWith } from "../../../../packages/core/src/workflowRunArtifacts.ts";
import { booleanField, list, optionalFields } from "../../../../packages/core/src/workflowGeometry.ts";
import type { NodeConfigMap } from "../../../../packages/core/src/workflowModules/types.ts";
import type { SceneBlock } from "../../../../packages/core/src/index.ts";
import { preflightToolRows, readForTool, sceneToolBudget, SceneToolMeter, workflowToolQuery } from "../sceneToolRead.ts";
import { type PartOwnershipRecord, type WorkflowBuildNode,
  type WorkflowCandidate, type WorkflowRun, type WorkflowSceneState } from "../../../../packages/core/src/workflow.ts";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";
import { WorkflowCompileError } from "@voxel/workflow-kernel/agentProgramsV2Model";
import type { BuildContext } from "../buildContext.ts";
import { candidateCapacity, type HistoryUsage } from "../project/capacity.ts";
import { fields, integer, record, string, verifyConstructionScope } from "../workflowArtifacts.ts";
import { compileWorkflowBatch, finalizeShellConflict, foldDraft, materializeWorkflowBlocks, type WorkflowJob } from "@voxel/workflow-kernel/workflowCandidateBatch";
import { workflowConstructionBaseline } from "../workflowConstructionBaseline.ts";
import { importedInteriorJobs, interiorShellReview, workflowBuildScopeAt, type WorkflowShellGeometry } from "../workflowExecutionInterior.ts";
import { workflowDigest } from "../workflowRunState.ts";
import { buildUsesPlot, workflowInputSource, workflowRunConfig } from "../workflowRunGraph.ts";
import { starterJobs, starterJobSource } from "../workflowStarterProgram.ts";
import { assertStrictInteriorScene, inGuideSelection } from "./interior.ts";
import { activePalette } from "./palette.ts";
import type { WorkflowExecutionSnapshot, WorkflowRunner, WorkflowRunnerContext } from "./types.ts";

type BuildPreviewCandidate = WorkflowCandidate & { capacity: ReturnType<typeof candidateCapacity> };
type BuildConfig = NodeConfigMap["build"];
type BuildUsage = Pick<HistoryUsage, "rows" | "steps">;
type BuildRunnerContext = WorkflowRunnerContext<WorkflowBuildNode> & { history: { readonly retainedUsage?: BuildUsage } };
type ConstructionCompiler = NonNullable<WorkflowExecutionSnapshot["compileConstruction"]>;

export function getCandidate(run: WorkflowRun, producer: WorkflowBuildNode) {
  return workflowArtifactWith(run, producer, "candidate")?.candidate;
}

// A job can replace visible shell cells. Keep its buried spans under existing
// exterior and room work, including the host floors required by new permits.
const heldShellOwner = "\0workflow-buried-shell";
function exchangeBuriedOwner(ownership: PartOwnershipRecord[], jobId: string, from: string, to: string) {
  return ownership.map(part => {
    if (part.partId === jobId) return part;
    return { ...part, spans: part.spans.map(span => span.under.some(layer => layer.partId === from)
      ? { ...span, under: span.under.map(layer => layer.partId === from ? { ...layer, partId: to } : layer) } : span) };
  });
}

const replaceField = { replacePart: booleanField };
const buildFields = { ...replaceField, seed: (raw: unknown, path: string) => integer(raw, path, 0, 0xffffffff),
  autoConnect: booleanField, roomId: string, roomIds: (raw: unknown, path: string) => list(raw, path, 64, 1).map(id => string(id, path)) };

function readJob(input: Record<string, unknown>, sharedReplace: boolean | undefined, path = "input",
  defaultGuide?: string): WorkflowJob {
  fields(input, ["code", "partId", "guideId", "replacePart", "rotate"], path);
  let code = string(input.code, path + ".code", programLimits.maxSourceCharacters);
  const { guideId: guide = defaultGuide } = input;
  const partId = string(input.partId, path + ".partId"), guideId = string(guide, path + ".guideId");
  const options = optionalFields(input, path, { ...replaceField, rotate: (raw, at) => integer(raw, at, 0, 3) });
  const { rotate, replacePart = sharedReplace } = options;
  code = scopedJobCode(code, guideId, defaultGuide, rotate);
  return { partId, guideId, code, replacePart };
}

function scopedJobCode(code: string, guideId: string, defaultGuide?: string, rotate?: number) {
  if (rotate === undefined && (guideId !== defaultGuide || defaultGuide === "plot")) return code;
  return `voxel.scope(${JSON.stringify(guideId)}, { rotate: ${rotate ?? 0} }, () => {\n${code}\n});`;
}

function readJobs(input: Record<string, unknown>, replacePart: boolean | undefined, defaultGuide?: string) {
  fields(input, ["jobs", "seed", "autoConnect", "replacePart", "roomId", "roomIds"]);
  const jobs = list(input.jobs, "input.jobs", programLimits.maxParts, 1);
  return jobs.map((job, index) => {
    const path = "input.jobs[" + index + "]";
    return readJob(record(job, path), replacePart, path, defaultGuide);
  });
}

function authoredJobs(input: Record<string, unknown>, config: BuildConfig, plot: boolean, replacePart: boolean | undefined, defaultGuide?: string) {
  if (plot || Object.hasOwn(input, "jobs") || config.materials === "catalog" && !Object.hasOwn(input, "code")) {
    return readJobs(input, replacePart, defaultGuide);
  }
  if (["code", "partId", "guideId"].some(key => Object.hasOwn(input, key))) {
    const { seed, autoConnect, roomId, roomIds, ...job } = input;
    return [readJob(job, undefined, "input", defaultGuide)];
  }
  fields(input, ["seed", "autoConnect", "replacePart"]);
}

/** Authored source and its bound target use the same node-specific input shape in preview and execute. */
export function exteriorProgramJob(run: WorkflowRun, node: WorkflowBuildNode, source: {
  code: string; seed: number; autoConnect: boolean; target: { partId: string; guideId: string };
}) {
  const { seed, autoConnect, code, target } = source;
  const job = { code, ...target };
  return { seed, autoConnect, ...(buildUsesPlot(run, node) ? { jobs: [job] } : job) };
}

function checkBuildEngine(run: WorkflowRun, node: WorkflowBuildNode) {
  if (run.nodes[node].engine !== "scoped_v2") throw new Error("This workflow requires scoped_v2 construction.");
}

function prepareConstruction(node: WorkflowBuildNode, input: Record<string, unknown>, run: WorkflowRun, config: BuildConfig,
  scope: Awaited<ReturnType<typeof workflowBuildScopeAt>>) {
  checkBuildEngine(run, node);
  const { seed = 0, autoConnect, roomId, roomIds = [], replacePart } = optionalFields(input, "input", buildFields);
  const authored = authoredJobs(input, config, scope.plot, replacePart, scope.defaultGuideId);
  const selected = new Set(roomIds);
  if (roomId !== undefined) selected.add(roomId);
  return { seed, autoConnect, authored, plot: scope.plot, replacePart, selected };
}

function requireJobGuide(job: WorkflowJob, guides: ReadonlyMap<string, import("../../../../packages/core/src/workflow.ts").WorkflowGuide>,
  prior?: WorkflowCandidate) {
  const guide = guides.get(job.guideId);
  if (!guide) throw new Error("导引不属于本阶段：" + job.guideId);
  const original = prior?.ownership.find(part => part.partId === job.partId);
  if (original && original.guideId !== job.guideId) throw new Error(`Part ${job.partId} does not belong to the approved guide ${job.guideId}. Rebuild it on ${original.guideId}.`);
  return guide;
}

export async function executeConstructionWithCompiler(nodeId: WorkflowBuildNode, input: Record<string, unknown>, run: WorkflowRun,
  context: BuildContext, scene: WorkflowSceneState, blocks: readonly SceneBlock[], signal: AbortSignal | undefined,
  compile: ConstructionCompiler): Promise<BuildPreviewCandidate> {
  preflightToolRows(blocks, sceneToolBudget("workflow construction", { signal }));
  const config = workflowRunConfig(run, nodeId, "build")!;
  const geometry: WorkflowShellGeometry = { blockCount: blocks.length, forEachBlock: visit => blocks.forEach(visit) };
  const scope = await workflowBuildScopeAt(run, nodeId, scene, context, geometry);
  const prepared = prepareConstruction(nodeId, input, run, config, scope);
  return compileConstruction(nodeId, prepared, config, run, context, scope, blocks, signal, compile);
}

async function compileConstruction(nodeId: WorkflowBuildNode, input: ReturnType<typeof prepareConstruction>, config: BuildConfig,
  run: WorkflowRun, context: BuildContext, scope: Awaited<ReturnType<typeof workflowBuildScopeAt>>,
  blocks: readonly SceneBlock[], signal: AbortSignal | undefined, compile: ConstructionCompiler,
  retained: BuildUsage = { steps: context.timeline?.position }): Promise<BuildPreviewCandidate> {
  const { scene, guides } = scope;
  const { phase, materials, partPrefix } = config;
  const interior = phase === "interior", catalog = materials === "catalog";
  const { authored, seed, autoConnect, plot, replacePart, selected } = input;
  if (interior) assertStrictInteriorScene(run, nodeId, scene);
  const palette = await activePalette(run, context, nodeId);
  const guideIndex = new Map(guides.map(guide => [guide.guideId, guide]));
  const requested = run.nodes[nodeId].stalePartIds;
  const old = getCandidate(run, nodeId);
  const { draft, ownership, repairError } = workflowConstructionBaseline(run, nodeId, scene,
    { generation: context.revision, catalogHash: palette.catalogHash });
  if (repairError) throw new Error(repairError);
  const owners = new Set(ownership.map(part => part.partId));
  const existingShell = !interior && scene.shellLock;
  const priorStage = workflowInputSource(run, nodeId, "SHELL_LOCK");
  const exterior = new Set(priorStage ? old?.affectedPartIds : existingShell ? existingShell.partIds : []);
  if (existingShell && draft && !priorStage) for (const part of draft.ownership) {
    if (guideIndex.has(part.guideId)) exterior.add(part.partId);
  }
  const protectedParts = new Set(existingShell ? ownership.filter(part => !exterior.has(part.partId)).map(part => part.partId) : []);
  const inputs = context.unitScope?.inputs;
  const reads = new Map<string, Set<string>>();
  function starter(): WorkflowJob[] {
    const recipes = interior && scope.shell?.source === "imported_shell" ? importedInteriorJobs(scene.interior!, palette)
      : starterJobs(phase, scene, palette, run.preset);
    for (const job of recipes) reads.set((partPrefix ?? "") + job.partId, job.roles);
    return recipes.map(job => ({ partId: job.partId, guideId: job.guideId, ...starterJobSource(job, scene), replacePart }));
  }
  let jobs = (authored ?? starter()).map(job => ({ ...job, partId: (partPrefix ?? "") + job.partId }));
  if (!authored && requested) jobs = jobs.filter(job => requested.includes(job.partId));
  const ids = new Set(jobs.map(job => job.partId));
  if (requested && (jobs.length !== requested.length || !requested.every(part => ids.has(part)))) {
    throw new Error("The jobs must cover exactly the selected parts for this rerun.");
  }
  if (selected.size && (!interior || [...selected].some(id => guideIndex.get(id)?.kind !== "room"))) {
    throw new Error("Select a room from the approved interior layout.");
  }
  for (const job of jobs) {
    string(job.partId, "partId");
    const guide = requireJobGuide(job, guideIndex, requested ? old : undefined);
    if (existingShell) {
      if (protectedParts.has(job.partId)) throw new Error("Part " + job.partId + " belongs to another stage.");
      if (job.replacePart === false) throw new Error("Replacing an approved shell requires protected part replacement.");
      job.replacePart = true;
    }
    if (interior && authored) {
      // A room guide is itself an explicit selection. Service guides can be assigned to an explicit parent room.
      if (selected.size) {
        if (!inGuideSelection(job.guideId, guideIndex, selected)) throw new Error("Construction lies outside the selected interior room.");
      }
      else if (!["room", "stair", "mechanical", "opening", "corridor"].includes(guide.kind)) {
        throw new Error("Select an approved room or circulation/service guide for this construction instance.");
      }
    }
    if (owners.has(job.partId) && (requested || !authored && interior)) job.replacePart = true;
  }
  if (draft) {
    const budget = sceneToolBudget("workflow construction", { signal });
    const meter = new SceneToolMeter(budget);
    preflightToolRows(blocks, budget, meter);
    preflightToolRows(draft.changes, budget, meter);
  }
  const scopeBlocks = draft ? materializeWorkflowBlocks(blocks, draft.changes) : blocks;
  const baseline = interiorShellReview(run, nodeId, scene)?.baseline;
  const candidate = await compileWorkflowBatch({ projectId: context.projectId, baseMarker: run.baseMarker,
    baseGeneration: context.revision, nodeId, engine: "scoped_v2", phase,
    seed, autoConnect, palette, jobs, trackPaletteReads: !!inputs?.palette,
    shellBaseline: baseline,
    scene: { ...scene, ownership, ...(!interior && { shellLock: undefined, scopeLock: undefined, interior: undefined }) },
    scope: { ...context, blocks: scopeBlocks, expandable: false } }, signal, async (job, jobSignal) => {
      try {
        const compilePart = async (request: typeof job) => {
          const { paletteReads, ...candidate } = await compile(request, jobSignal);
          const roles = reads.get(job.partId) ?? new Set<string>();
          for (const role of paletteReads ?? []) roles.add(role);
          reads.set(job.partId, roles);
          return candidate;
        };
        if (!existingShell) return await compilePart(job);
        const { partId, scene } = job;
        const ownership = exchangeBuriedOwner(scene.ownership, partId, partId, heldShellOwner);
        const rebuilt = await compilePart({ ...job, scene: { ...scene, ownership } });
        return { ...rebuilt, ownership: exchangeBuriedOwner(rebuilt.ownership, partId, heldShellOwner, partId),
          affectedPartIds: rebuilt.affectedPartIds.filter(id => !protectedParts.has(id)) };
      }
      catch (error) {
        jobSignal?.throwIfAborted();
        throw constructionJobError(job, error);
      }
    });
  signal?.throwIfAborted();
  if (inputs && (inputs.palette || inputs.layout.grid || inputs.layout.floorElevations)) {
    const shared = inputs.palette?.roles.filter(r=>palette.roles.some(p=>p.roleId===r.roleId && p.state===r.state)) ?? [];
    candidate.ownership = candidate.ownership.map(record=>{
      const referenced = reads.get(record.partId);
      if (!referenced || !ids.has(record.partId)) return record;
      const roles = shared.filter(r => referenced.has(r.roleId)).map(r => r.roleId);
      return { ...record,inputHash:siteInputHash(inputs,record.inputHash,roles) };
    });
  }
  const candidateId = await workflowDigest([candidate.candidateId, draft?.candidateId, run.runId, run.nodes[nodeId].attempt,
    ...(inputs ? [inputs] : [])]);
  const final = { ...candidate, candidateId, ...(catalog && { catalogHash: palette.catalogHash }) };
  let result: WorkflowCandidate;
  if (draft) result = baseline ? await foldDraft(blocks, draft, final, { scene, baseline }) : foldDraft(blocks, draft, final);
  else result = await finalizeShellConflict(final, blocks, scene, phase, baseline);
  verifyConstructionScope(context, scene, result, plot);
  return { ...result, capacity: candidateCapacity(blocks.length, context.size, result, retained) };
}

function constructionJobError(job: Pick<WorkflowJob, "partId" | "guideId">, error: unknown) {
  const message = `Part ${job.partId} (${job.guideId}): ${error instanceof Error ? error.message : String(error)}`;
  return error instanceof WorkflowCompileError ? new WorkflowCompileError(message, error.details) : new Error(message);
}

function requirePreparedScope(scope?: Awaited<ReturnType<typeof workflowBuildScopeAt>>) {
  if (!scope) throw new Error("Construction requires a resolved build scope.");
  return scope;
}

export const buildRunner: WorkflowRunner<"build", WorkflowBuildNode> = {
  prepare({ input, node, run, context, history, buildScope }: BuildRunnerContext, config) {
    const scope = requirePreparedScope(buildScope);
    const prepared = prepareConstruction(node, input, run, config, scope);
    return async ({ run, signal, compileConstruction: compile }) => {
      if (!compile) throw new Error("Construction requires a workflow compiler.");
      const blocks = readForTool(workflowToolQuery(context.query), null, sceneToolBudget("workflow construction", { signal }));
      const candidate = await compileConstruction(node, prepared, config, run, context, scope, blocks,
        signal, compile, history.retainedUsage);
      return { artifact: { nodeId: node, candidate } };
    };
  },
};
