import { digestWorkflowJson } from "./workflowDigest.ts";
import type { SceneBlock } from "../../core/src/index.ts";
import { sameEntity } from "../../core/src/sceneOverlay.ts";
import { list } from "../../core/src/workflowGeometry.ts";
import type { WorkflowCandidate, WorkflowSceneState } from "../../core/src/workflow.ts";
import { comparableBuildState } from "../../agent-tools/src/build-operations.ts";
import { AIR } from "../../schematic/src/exchange-common.ts";
import { buildPositionKey, compareBuildPositions } from "./buildInspection.ts";
import { programBlockMap, programLimits } from "./agentProgramsModel.ts";
import { netBaseTemplateEntities } from "./workflowTemplateEntities.ts";
import { workflowBudget, type CompileWorkflowCandidateRequest, type WorkflowShellBaseline } from "./agentProgramsV2Model.ts";
import { finalizeShellConflict, restoreShellUnderlays } from "./workflowShellDiff.ts";

export { finalizeShellConflict, protectedShellAt } from "./workflowShellDiff.ts";

export type WorkflowJob = Pick<CompileWorkflowCandidateRequest, "partId" | "guideId" | "code" | "replacePart">;
export type WorkflowBatchRequest<Id extends string = string> = Omit<CompileWorkflowCandidateRequest<Id>, keyof WorkflowJob> & { jobs: WorkflowJob[] };
type CompileJob<Id extends string> = (request: CompileWorkflowCandidateRequest<Id>, signal?: AbortSignal) => Promise<WorkflowCandidate<Id>>;

function applyChanges(blocks: Map<string, SceneBlock>, changes: readonly SceneBlock[]) {
  for (const block of changes) {
    const key = buildPositionKey(block);
    if (block.state === AIR) blocks.delete(key);
    else blocks.set(key, block);
  }
}

export function materializeWorkflowBlocks(base: readonly SceneBlock[], changes: readonly SceneBlock[]) {
  const blocks = programBlockMap(base);
  applyChanges(blocks, changes);
  return [...blocks.values()];
}

/** All component jobs run against successive isolated overlays. Only the final net delta is eligible for a single history write. */
export async function compileWorkflowBatch<Id extends string>(input: WorkflowBatchRequest<Id>, signal: AbortSignal | undefined,
  compileJob: CompileJob<Id>, batchTimeoutMs = 90_000): Promise<WorkflowCandidate<Id>> {
  const { jobs, ...request } = input;
  signal?.throwIfAborted();
  list(jobs, "jobs", programLimits.maxParts, 1);
  if (jobs.reduce((length, job) => length + job.code.length, 0) > programLimits.maxSourceCharacters) throw new RangeError("施工程序总长度超出限制。");
  if (new Set(jobs.map(job => job.partId)).size !== jobs.length) throw new Error("一次施工不能重复指定同一个部件。");
  const approved = request.phase === "interior" ? request.scene.interior?.guides : request.scene.macro?.guides;
  const guides = new Set(approved?.map(guide => guide.guideId));
  const originalOwners = new Map(request.scene.ownership.map(owner => [owner.partId, owner.guideId]));
  for (const job of jobs) {
    if (!guides.has(job.guideId)) throw new Error("导引不属于本阶段：" + job.guideId);
    if (originalOwners.has(job.partId) && originalOwners.get(job.partId) !== job.guideId) {
      throw new Error("Part " + job.partId + " does not belong to the approved guide " + job.guideId + ".");
    }
  }
  const deadline = Date.now() + batchTimeoutMs;
  const reviewBudget = workflowBudget(deadline, signal);
  if (jobs.length === 1) {
    const candidate = await compileJob({ ...request, ...jobs[0] }, signal);
    return finalizeShellConflict(candidate, request.scope.blocks, request.scene, request.phase, request.shellBaseline, reviewBudget);
  }
  const timeout = AbortSignal.timeout(batchTimeoutMs);
  const batchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const original = programBlockMap(request.scope.blocks);
  const overlay = new Map(original);
  const observed: NonNullable<WorkflowCandidate["baseTemplateEntities"]> = {};
  const touched = new Map<string, SceneBlock>();
  const affected = new Set<string>();
  const ids: string[] = [];
  let ownership = request.scene.ownership;
  let last: WorkflowCandidate<Id> | undefined;
  for (const job of jobs) {
    batchSignal.throwIfAborted();
    const candidate = await compileJob({ ...request, ...job, scene: { ...request.scene, ownership },
      scope: { ...request.scope, blocks: last ? [...overlay.values()] : request.scope.blocks } }, batchSignal);
    batchSignal.throwIfAborted();
    const { changes } = candidate;
    ownership = candidate.ownership;
    applyChanges(overlay, changes);
    for (const [key, initial] of Object.entries(candidate.baseTemplateEntities ?? {})) {
      if (!touched.has(key)) observed[key] ??= initial;
    }
    for (const block of changes) touched.set(buildPositionKey(block), block);
    if (request.shellBaseline && last) {
      ownership = restoreShellUnderlays(original, changes, ownership, request.scene, request.shellBaseline.source, (key, before) => {
        overlay.set(key, before);
        touched.set(key, before);
      });
    }
    if (touched.size > programLimits.maxChanges || overlay.size > programLimits.maxBlocks) throw new RangeError("候选超过工程方块上限。");
    for (const id of candidate.affectedPartIds) affected.add(id);
    ids.push(candidate.candidateId);
    last = candidate;
  }
  if (!last) throw new Error("请至少提交一个施工部件。");
  const delta = netChanges(original, touched, block => comparableBuildState(block, request.scope.blockCatalog));
  const candidateId = await digestWorkflowJson(ids);
  const { baseTemplateEntities: _lastBase, ...result } = last;
  return finalizeShellConflict({ ...result, ...netBaseTemplateEntities(ownership, observed), ...delta, ownership, candidateId,
    affectedPartIds: [...affected].sort() }, original, request.scene, request.phase, request.shellBaseline, reviewBudget);
}

function netChanges(before: Map<string, SceneBlock>, writes: Map<string, SceneBlock>,
  stateOf: (block?: SceneBlock) => string | undefined) {
  const summary = { added: 0, removed: 0, replaced: 0 };
  const changes: SceneBlock[] = [];
  for (const [id, block] of writes) {
    const old = before.get(id), next = block.state === AIR ? undefined : block;
    if (stateOf(old) === stateOf(next) && sameEntity(old?.entity, next?.entity)) continue;
    if (!old) summary.added++;
    else if (!next) summary.removed++;
    else summary.replaced++;
    changes.push(block);
  }
  changes.sort(compareBuildPositions);
  if (changes.length > programLimits.maxChanges) throw new Error("Workflow candidate exceeds the change limit.");
  return { changes, summary };
}

type DraftShellContext = { scene: WorkflowSceneState; baseline: WorkflowShellBaseline };
const draftBaselineFields = ["projectId", "baseMarker", "baseGeneration", "nodeId"] as const;
export function foldDraft<Id extends string>(original: readonly SceneBlock[], previous: WorkflowCandidate<Id>, current: WorkflowCandidate<Id>): WorkflowCandidate<Id>;
export function foldDraft<Id extends string>(original: readonly SceneBlock[], previous: WorkflowCandidate<Id>, current: WorkflowCandidate<Id>,
  review: DraftShellContext): Promise<WorkflowCandidate<Id>>;
export function foldDraft<Id extends string>(original: readonly SceneBlock[], previous: WorkflowCandidate<Id>, current: WorkflowCandidate<Id>, review?: DraftShellContext) {
  if (!review && (previous.shellConflictDiff || current.shellConflictDiff)) throw new Error("Folding a shell proposal requires its original scene.");
  if (draftBaselineFields.some(field => previous[field] !== current[field])) {
    throw new Error("Cannot combine drafts from different construction instances or baselines.");
  }
  const before = programBlockMap(original);
  const writes = programBlockMap([...previous.changes, ...current.changes]);
  const ownership = review ? restoreShellUnderlays(before, writes.values(), current.ownership, review.scene, review.baseline.source,
    (key, block) => writes.set(key, block)) : current.ownership;
  const delta = netChanges(before, writes, block => block?.state);
  const { baseTemplateEntities, releasedDraftTemplates, ...result } = current;
  const observed = { ...baseTemplateEntities };
  const released = { ...previous.releasedDraftTemplates, ...releasedDraftTemplates };
  if (baseTemplateEntities || previous.baseTemplateEntities) {
    for (const block of previous.changes) {
      const key = buildPositionKey(block);
      const restoredOriginal = before.get(key)?.entity && writes.get(key) === before.get(key);
      if (!restoredOriginal && !previous.baseTemplateEntities?.[key] && observed[key]) released[key] = observed[key].partId;
      delete observed[key];
    }
    Object.assign(observed, previous.baseTemplateEntities);
  }
  const folded = { ...result, ...netBaseTemplateEntities(ownership, observed, released), ...delta, ownership,
    affectedPartIds: [...new Set([...previous.affectedPartIds, ...current.affectedPartIds])].sort() };
  return review ? finalizeShellConflict(folded, before, review.scene, "interior", review.baseline) : folded;
}
