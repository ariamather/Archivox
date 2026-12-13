import { useMemo, useState } from "react";
import { projectRunToProtocol } from "../../../packages/core/src/workflowProtocolProjection.ts";
import type { WorkflowProjectionContext } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { workflowCurrentInstance } from "../../../packages/core/src/workflowRunProjection.ts";
import type { WorkflowRun } from "../../../packages/core/src/workflow.ts";
import { inspectionReasonText } from "./WorkflowBoardReport.tsx";

type Props = { run: WorkflowRun; context?: WorkflowProjectionContext; stale: boolean };

function Summary({ run, context, stale }: Props) {
  const [selected, setSelected] = useState("");
  const current = useMemo(() => projectRunToProtocol(run, context, {
    currentInstance: run.currentInstance === undefined ? workflowCurrentInstance(run) : run.currentInstance,
  }), [run, context]);
  const projection = useMemo(() => current.selectableNodeIds?.includes(selected)
    ? projectRunToProtocol(run, context, { projectionNodeId: selected }) : current, [run, context, current, selected]);
  const { brief, base, candidate, review, planSourceId, projectionStatus } = projection;
  return <>
    {!!current.selectableNodeIds?.length && <label>摘要视角 <select value={projection === current ? "" : selected}
      onChange={event => setSelected(event.currentTarget.value)}>
      <option value="">选择节点</option>
      {current.selectableNodeIds.map(id => <option key={id} value={id}>{id}</option>)}
    </select></label>}
    <dl>
      <dt>规划</dt><dd>{brief.plan?.brief ?? "尚无总体规划"}{planSourceId && <> · <code>{planSourceId}</code></>}
        {brief.delivery && (brief.delivery.kind === "walkable" ? ` · 要求通行至 ${brief.delivery.targets.length} 个目的地` : " · 结构交付")}</dd>
      <dt>基线</dt><dd>{base.projectId} · 修订 {base.revision} · <code>{base.baseMarker}</code></dd>
      <dt>施工候选</dt><dd>{candidate ? <><code>{candidate.candidateId}</code> · {candidate.affectedPartIds.length} 个受影响部件</> : "尚无当前候选"}</dd>
      <dt>审查</dt><dd>{projectionStatus === "historical" ? "历史检查" : stale ? "工程已改变，请重新检查" : review ? <>
        {review.accepted ? "已提交" : review.verdict.eligible ? "可提交" : inspectionReasonText(review.verdict.reasons)}
        {review.waivers.length > 0 && ` · 已人工豁免 ${review.waivers.length} 项`}</> : "等待当前候选的检查结果"}</dd>
    </dl>
  </>;
}

export function WorkflowProtocolSummary({ label, ...props }: Props & { label: string }) {
  const [open, setOpen] = useState(false);
  return <details className="workflow-protocol-summary" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-label={"运行摘要 · " + label}>{label}</summary>{open && <Summary {...props} />}
  </details>;
}
