import { lazy, Suspense, useContext, useEffect, useState } from "react";
import { type WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { workflowReviewPair, type WorkflowProjectionContext } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { shellCandidateApproved, type ShellConflictDiff } from "../../../packages/core/src/workflowShellConflict.ts";
import { FloorSceneContext } from "./WorkflowFloorPicker.tsx";
import { workflowCandidateSource, workflowHasFeedback } from "./workflowRunGraph.ts";
import "./workflow-shell-conflict.css";

const ShellSection = lazy(() => import("./WorkflowShellSection.tsx"));
type Props = {
  nodeId: string; run: WorkflowRun; context?: WorkflowProjectionContext; revision: number; busy: boolean; stale: boolean;
  change: (node: string, action: "configure", input: Record<string, unknown>) => Promise<boolean>;
};

export function WorkflowShellConflictReview({ nodeId, run, context, revision, busy, stale, change }: Props) {
  const producer = workflowCandidateSource(run, nodeId);
  if (!producer) return null;
  const artifact = run.artifacts[producer];
  const candidate = artifact && "candidate" in artifact ? artifact.candidate : undefined;
  const diff = candidate?.shellConflictDiff;
  if (!diff?.cells.length || !diff.clusters.length) return null;
  const pair = workflowReviewPair(run, nodeId, { ...context, revision });
  const current = !stale && !!context?.resourceFingerprint && pair?.report?.candidateId === diff.candidateId &&
    (run.currentInstance) === nodeId && run.shellSource === diff.shellSource && run.nodes[nodeId].status === "awaiting_review" &&
    pair.candidate.baseMarker === diff.baseMarker && revision === diff.baseGeneration;
  const approved = shellCandidateApproved(candidate, run);
  const canRepair = run.nodes[producer].attempt <= run.nodes[producer].maxRetries && workflowHasFeedback(run, nodeId, producer);
  return <ShellConfirmation key={JSON.stringify([run.runId, diff.candidateId, diff.baseMarker, diff.baseGeneration, diff.diffDigest])}
    diff={diff} approved={approved} current={current} canRepair={canRepair} busy={busy} change={input => change(nodeId, "configure", input)} />;
}

function ShellConfirmation({ diff, approved, current, canRepair, busy, change }: {
  diff: ShellConflictDiff; approved: boolean; current: boolean; canRepair: boolean; busy: boolean;
  change: (input: Record<string, unknown>) => Promise<boolean>;
}) {
  const source = useContext(FloorSceneContext);
  const [open, setOpen] = useState(false);
  const disabled = busy || !current;
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  function decide(operation: "approveShellDiff" | "rejectShellDiff") {
    const { candidateId, baseMarker, baseGeneration, diffDigest } = diff;
    void change({ operation, candidateId, baseMarker, baseGeneration, diffDigest });
  }
  return <section className="workflow-shell-confirmation" aria-label="外壳改动确认">
    <strong>{approved ? "已批准外壳改动" : "本次室内施工需改动外壳"} {diff.clusters.length} 处（共 {diff.cells.length} 格）</strong>
    {diff.clusters.some(cluster => cluster.touchesEntity) && <span className="workflow-shell-entity"
      title="应用改动可能替换或移除原有方块实体数据。">含方块实体 NBT</span>}
    <div className="workflow-shell-actions">
      <button type="button" disabled={disabled || !source} onClick={() => setOpen(true)}>查看剖面/定位</button>
      {!approved && <>
        <button type="button" disabled={disabled} onClick={() => decide("approveShellDiff")}>批准这 {diff.clusters.length} 处改动</button>
        <button type="button" disabled={disabled || !canRepair} onClick={() => decide("rejectShellDiff")}>拒绝并让 Agent 绕开外壳</button>
      </>}
    </div>
    {!approved && current && !canRepair && <p>返修需要通往施工模块的反馈线和剩余重试次数。</p>}
    {open && !disabled && source && <Suspense fallback={<p role="status">正在加载外壳剖面…</p>}>
      <ShellSection diff={diff} source={source} close={() => setOpen(false)} />
    </Suspense>}
  </section>;
}
