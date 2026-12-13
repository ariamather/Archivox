import { useEffect, useState, type RefObject } from "react";
import { workflowHumanApproval, workflowReferenceFor, type WorkflowRun, type WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { referenceStage, replicationStages } from "./workflowReplicationStages.ts";
import { workflowCandidateSource } from "./workflowRunGraph.ts";
import type { ReplicationCamera } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { ProjectWorkflowMode, ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";
import { WorkflowCameraReview } from "./WorkflowCameraReview.tsx";
import { WorkflowEvidenceReview, WorkflowSavedEvidence, type EvidenceRender } from "./WorkflowEvidenceReview.tsx";
import { WorkflowReferenceForm, type ReferenceUpload } from "./WorkflowReferenceForm.tsx";
import { errorText } from "./workflowBoardModel.ts";
import { assertWorkflowResult, readFullWorkflowReview, readReviewImage, type ReviewData, type ReviewGate } from "./workflowBoardReview.ts";
import { matchesWorkflowView, type WorkflowCall } from "./workflowEndpoint.ts";
import { replicationGateTitle, type ReferencePreview } from "./WorkflowReviewDrawer.tsx";
import type { BoardReferenceDraft } from "./workflow/workflowBoardAdvance.ts";
import "./workflow-replication.css";

export type WorkflowReviewAction = "execute" | "approve" | "configure" | "rerun" | "rollback";

type WorkbenchProps = {
  selectedNodeId: string;
  selectNode?: (id: string) => void;
  onReferencePreview?: (preview: ReferencePreview) => void;
  referenceIssue?: string;
  referenceDraft?: RefObject<BoardReferenceDraft | null>;
  run: WorkflowRun; revision: number; size: WorkflowSize; call: WorkflowCall; disabled: boolean; mode?: ProjectWorkflowMode;
  change: (node: string, action: WorkflowReviewAction, input?: Record<string, unknown>) => Promise<boolean>;
  lockReference?: (input: Record<string, unknown>) => Promise<boolean>;
  attach: (image: ReferenceUpload) => Promise<boolean>;
  readPhotos: (signal: AbortSignal) => Promise<ReferenceAsset[]>;
};

function WorkflowUnlock({ disabled, unlock }: { disabled: boolean; unlock: () => Promise<boolean> }) {
  const [confirm, setConfirm] = useState(false);
  return <div className="workflow-review-actions">
    <button type="button" disabled={disabled} onClick={() => setConfirm(!confirm)}>{confirm ? "取消解锁" : "解锁工程写入"}</button>
    {confirm && <><p>解锁后，Agent 可通过自由创作工具写入工程。</p>
      <button type="button" disabled={disabled} onClick={async () => { if (await unlock()) setConfirm(false); }}>确认切换到自由模式</button>
    </>}
  </div>;
}
export { WorkflowUnlock };

export function WorkflowReplicationWorkbench({ run, revision, size, call, disabled, mode, change, lockReference, attach, readPhotos, selectedNodeId, selectNode, onReferencePreview, referenceIssue, referenceDraft }: WorkbenchProps) {
  const [snapshot, setSnapshot] = useState<{ data: ReviewData; version: number; revision: number }>();
  const [photos, setPhotos] = useState<ReferenceAsset[]>([]);
  const [revise, setRevise] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [photoError, setPhotoError] = useState("");
  const strict = run.preset === "replication";
  const humanApproval = workflowHumanApproval(run);
  const locked = workflowReferenceFor(run)?.approved === true;
  const { runId, runVersion } = run;
  useEffect(() => {
    if (disabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    setError("");
    setPhotoError("");
    function whileCurrent<T>(update: (value: T) => void) {
      return (value: T) => { if (!signal.aborted) update(value); };
    }
    void readFullWorkflowReview(call, run, revision, signal).then(
      whileCurrent(data => setSnapshot({ data, version: runVersion, revision })),
      whileCurrent(failure => setError(errorText(failure))),
    );
    void readPhotos(signal).then(whileCurrent(setPhotos), whileCurrent(failure => setPhotoError(errorText(failure))));
    return () => controller.abort();
  }, [call, runId, runVersion, revision, refresh, disabled]);

  const data = snapshot?.data;
  useEffect(() => {
    onReferencePreview?.({ runId, photos, p0: data?.pack?.mode === "strict" ? data.pack.checklist.filter(item => item.priority === "P0").length : 0 });
  }, [runId, photos, data?.pack, onReferencePreview]);
  const current = snapshot?.version === runVersion && snapshot?.revision === revision;
  const busy = disabled || !current;
  const refNode = referenceStage(run);
  const gates = strict ? replicationStages(run) : undefined;
  const layoutNode = gates?.layout;
  const commitNode = gates?.review;
  const producer = commitNode && workflowCandidateSource(run, commitNode);
  const stage = selectedNodeId === refNode ? "G0" : selectedNodeId === layoutNode ? "G1" : selectedNodeId === commitNode ? "G2" : undefined;
  const draftKey = JSON.stringify([data?.pack, data?.budgets]);
  const configureReference: Parameters<typeof WorkflowReferenceForm>[0]["update"] = (pack, budgets) =>
    change(refNode, "configure", { operation: "reference", pack, budgets });
  async function approveReference() {
    const ok = await change(refNode, "approve", { operation: "G0" });
    if (ok) setRevise(false);
    return ok;
  }

  async function image(args: Record<string, unknown>, signal: AbortSignal) {
    const request = { runId, ...args };
    const result = await call("workflow.view", request, "user", signal);
    assertWorkflowResult(result);
    signal.throwIfAborted();
    if (!matchesWorkflowView(request, result) || result.runVersion !== undefined && result.runVersion !== runVersion ||
        result.revision !== undefined && result.revision !== revision) throw new Error("对照图已过期，请重新读取。");
    return readReviewImage(result.image, result.baseline, result.panel);
  }
  const preview = (camera: ReplicationCamera, signal: AbortSignal) => image({ stage: "G1", kind: "pair", refId: camera.refId, camera }, signal);
  const evidenceImage: EvidenceRender = (row, kind, signal, packetId) => {
    const guideId = !packetId && row.item.guideIds?.length === 1 ? row.item.guideIds[0] : undefined;
    return image({ stage: "Check-2", kind, refId: row.item.refId, ...(kind === "crop" && { checkId: row.item.checkId }),
      ...(guideId && { guideId }), ...(packetId && { packetId }) }, signal);
  };
  const startRevision = () => { setRevise(true); selectNode?.(refNode); };
  const activeGate = data?.gate;
  const referenceFrozen = locked && !revise;
  const referenceBlocked = busy || Boolean(referenceIssue);
  const reference = data && <>
    {referenceIssue && <p className="workflow-problem">{referenceIssue}</p>}
    <WorkflowReferenceForm key={draftKey} strict={strict} data={data} photos={photos} locked={locked}
      humanApproval={humanApproval} nodeId={refNode} referenceDraft={referenceDraft}
      disabled={referenceBlocked || strict && !revise && activeGate !== "G0"} attach={attach} revise={revise}
      update={configureReference} approve={approveReference} lockCalibration={lockReference && (async (pack, budgets) => {
        const ok = await lockReference({ operation: "reference", pack, budgets });
        if (ok) setRevise(false);
        return ok;
      })} />
  </>;
  const unlock = (mode ?? data?.mode) === "strict_replication" && <WorkflowUnlock disabled={busy}
    unlock={() => change(run.currentInstance ?? refNode, "configure", { operation: "mode", mode: "free" })} />;
  const loadError = error || photoError;
  const messages = <>
    {(!current || loadError) && <div className="workflow-review-actions">
      {loadError ? <p className="workflow-problem" role="alert">{loadError}</p> : <p role="status">正在读取审图数据…</p>}
      {loadError && <button type="button" onClick={() => setRefresh(refresh + 1)}>重新读取审图</button>}
    </div>}
  </>;
  if (!layoutNode || !commitNode) return <div className="workflow-style-reference" hidden={selectedNodeId !== undefined && selectedNodeId !== refNode}>
    {messages}{reference}{unlock}
  </div>;
  const replication = run.replication;
  const frozenCamera = replication?.layoutApproval && replication.camera;
  const workbench = <section className="workflow-review-workbench" aria-label="建筑复刻审图" hidden={!stage}>
    {messages}
    {data && <article className="workflow-review-gate" aria-label={stage ? replicationGateTitle[stage] : undefined}>
      {stage === "G0" && <>
        {referenceFrozen && <p>参考包已锁定。</p>}
        {revise && <div className="workflow-review-actions"><p>重新保存并批准参考约束，后续产物须重新核验。</p>
          <button type="button" onClick={() => setRevise(false)}>取消修改约束</button></div>}
        {reference}
        {referenceFrozen && <button type="button" disabled={referenceBlocked} onClick={startRevision}>修改参考约束</button>}
      </>}
      {activeGate === "G1" && <div className="workflow-camera-review" hidden={stage !== "G1"}>
        <WorkflowCameraReview key={`${runId}:${run.nodes[layoutNode].attempt}`}
          data={data} size={size} disabled={busy} render={preview}
          renderCrop={(row, signal) => image({ stage: "G1", kind: "crop", refId: row.item.refId, checkId: row.item.checkId }, signal)}
          save={cameras => change(layoutNode, "configure", { operation: "camera", ...cameras })}
          approve={humanApproval ? (cameras, budgets, confirmExpansion) =>
            change(layoutNode, "approve", { operation: "G1", ...cameras, budgets, confirmExpansion }) : undefined}
          waiver={(checkId, name, reason) => change(layoutNode, "configure", { operation: "waive", checkId, name, reason })}
          correction={startRevision} rollback={() => change(layoutNode, "rollback")} />
      </div>}
      {stage === "G1" && activeGate !== "G1" &&
        <div><p>{run.nodes[layoutNode].status === "succeeded" ? "布局与对照机位已冻结。" : "完成参考锁定和总体规划，再执行布局审核。"}</p>
          {frozenCamera && <details><summary>冻结的对照机位</summary><ul>{[frozenCamera, ...(replication.additionalCameras ?? [])].map(camera =>
            <li key={camera.refId}>{camera.refId} · {camera.fov}° · ({camera.eye.x}, {camera.eye.y}, {camera.eye.z})</li>)}</ul></details>}
        </div>}
      {stage === "G2" && (activeGate === "G2" && producer ? <WorkflowEvidenceReview key={JSON.stringify(data.hashes)}
        data={data} photos={photos} disabled={busy} humanApproval={humanApproval} render={evidenceImage}
        submit={(receipt, final) => change(commitNode, final ? "approve" : "configure", { operation: final ? "G2" : "evidence", receipt })}
        repair={checkId => change(commitNode, "rerun", { operation: "repair", checkId })}
        waiver={(checkId, name, reason) => change(commitNode, "configure", { operation: "waive", checkId, name, reason })}
        correct={startRevision} rollback={() => change(producer, "rollback")}
        loadCritic={signal => readFullWorkflowReview(call, run, revision, signal, true)}
        saveCritic={receipt => change(commitNode, "configure", { operation: "critic", receipt })} /> :
        run.nodes[commitNode].status === "succeeded" ? <WorkflowSavedEvidence data={data} render={evidenceImage}
          disabled={busy} rollback={() => change(commitNode, "rollback")} /> : <p>完成外壳施工和检查，再审核外观。</p>)}
    </article>}
    {unlock}
  </section>;
  return workbench;
}
