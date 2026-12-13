import { useEffect, useId, useState } from "react";
import type { WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { startCamera } from "./workflowReplicationCameras.ts";
import { requiredLayoutItem } from "../../../packages/core/src/workflowReplicationEvidence.ts";
import type { ReplicationCamera, ReplicationReference } from "../../../packages/core/src/workflowReplicationTypes.ts";
import { replicationCameraForReference, validateReplicationCameras } from "../../../packages/core/src/workflowReplication.ts";
import { NumberField, PairComparison, ReviewError, ReviewWaiverStatus, VectorFields, reviewImageUrl, valueLabel } from "./WorkflowReviewFields.tsx";
import { errorText, needsPlotExpansion } from "./workflowBoardModel.ts";
import type { ReviewBudget, ReviewCameras, ReviewData, ReviewImage, ReviewRow } from "./workflowBoardReview.ts";

const accurate = { mode: "block-accurate" } as const;
export const referenceFacingLabels = { front: "正面", back: "背面", left: "左侧", right: "右侧" } as const;
const budgetLabels = { "block-accurate": "按方块还原", approximated: "近似表达", omitted: "省略" } as const;

export async function runReviewAction(action: () => Promise<unknown>, setError: (message: string) => void,
  setLoading?: (loading: boolean) => void) {
  setError("");
  setLoading?.(true);
  try { await action(); }
  catch (failure) { setError(errorText(failure)); }
  finally { setLoading?.(false); }
}

export function ReviewRollback({ target, disabled, open, toggle, rollback }: {
  target: string; disabled?: boolean; open: boolean; toggle: () => void; rollback: () => Promise<boolean>;
}) {
  return <>
    <button type="button" disabled={disabled} onClick={toggle}>{open ? "取消回退" : `回退${target}`}</button>
    {open && <button type="button" disabled={disabled} onClick={() => void rollback()}>确认回退{target}</button>}
  </>;
}

function poseFingerprint(pose?: ReplicationCamera) {
  if (!pose) return;
  const { refId, eye, target, fov, anchors, referenceBaseline } = pose;
  const vector = ({ x, y, z }: ReplicationCamera["eye"]) => [x, y, z];
  return JSON.stringify([refId, vector(eye), vector(target), fov, referenceBaseline,
    anchors.map(({ anchorId, reference, world }) => [anchorId, reference.x, reference.y, vector(world)])]);
}

export function WorkflowCameraReview({ data, size, disabled, render, renderCrop, save, approve, waiver, correction, rollback }: {
  data: ReviewData; size: WorkflowSize; disabled: boolean;
  render: (camera: ReplicationCamera, signal: AbortSignal) => Promise<ReviewImage>;
  renderCrop: (row: ReviewRow, signal: AbortSignal) => Promise<ReviewImage>;
  save: (cameras: ReviewCameras) => Promise<boolean>;
  approve?: (cameras: ReviewCameras, budgets: ReviewBudget[], expand: boolean) => Promise<boolean>;
  waiver: (checkId: string, name: string, reason: string) => Promise<boolean>;
  correction: () => void;
  rollback: () => Promise<boolean>;
}) {
  const pack = data.pack?.mode === "strict" ? data.pack : undefined;
  const fits = new Map(pack?.calibrations?.map(fit => [fit.camera.refId, fit]));
  const checkedRefIds = new Set(pack?.checklist.map(item => item.refId));
  const references = pack?.references.filter(ref => checkedRefIds.has(ref.refId)) ?? [];
  const primary = references.find(ref => ref.refId === data.camera?.refId) ??
    references.find(ref => ref.facing === pack?.datum.front) ?? references[0];
  const [selected, setSelected] = useState<string>();
  const selectedRef = references.find(ref => ref.refId === selected) ?? primary;
  const [edits, setEdits] = useState(() => new Map<string, ReplicationCamera>());
  const poseFor = (reference: ReplicationReference) => edits.get(reference.refId) ??
    replicationCameraForReference(data, reference.refId) ?? fits.get(reference.refId)?.camera ?? startCamera(reference, data.requiredBounds ?? size);
  const camera = selectedRef && poseFor(selectedRef);
  const calibration = camera && fits.get(camera.refId);
  const setCamera = (pose: ReplicationCamera) => setEdits(prior => new Map(prior).set(pose.refId, pose));
  useEffect(() => {
    setEdits(prior => {
      const next = new Map(prior);
      for (const [refId, pose] of prior) {
        if (poseFingerprint(pose) === poseFingerprint(replicationCameraForReference(data, refId))) next.delete(refId);
      }
      return next.size === prior.size ? prior : next;
    });
  }, [data.camera, data.additionalCameras]);
  const budgets = data.budgets ?? [];
  const [previews, setPreviews] = useState(() => new Map<string, { fingerprint: string; image: ReviewImage }>());
  const preview = camera && previews.get(camera.refId);
  const [crop, setCrop] = useState<{ checkId: string; image: ReviewImage }>();
  const [loading, setLoading] = useState(false);
  const fieldsDisabled = disabled || loading;
  const [confirmation, setConfirmation] = useState(false);
  const [expand, setExpand] = useState(false);
  const [error, setError] = useState("");
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const required = data.requiredBounds;
  const expansion = required && needsPlotExpansion(required, size) ? required : undefined;
  const hasApproximations = budgets.some(entry => entry.budget.mode === "approximated");
  const fingerprint = poseFingerprint(camera);
  const ready = references.filter(ref => previews.get(ref.refId)?.fingerprint === poseFingerprint(poseFor(ref))).length;

  const unlockId = useId();
  const missingPreviews = checkedRefIds.size - ready;
  const unlockReason = missingPreviews ? `还需预览 ${missingPreviews} 张参考图。` :
    expansion && !expand ? "请先同意扩展工程。" :
    hasApproximations && !confirmation ? "请先确认清单中的近似表达。" :
    fieldsDisabled ? "请等待当前操作完成。" : undefined;

  function withCameras(action: (checked: ReviewCameras) => Promise<unknown>) {
    return runReviewAction(async () => {
      if (!pack || !primary || references.length !== checkedRefIds.size) throw new Error("部分检查照片缺少机位。");
      const additional = references.filter(ref => ref.refId !== primary.refId).map(poseFor);
      await action(validateReplicationCameras(poseFor(primary), additional, pack));
    }, setError);
  }

  function referenceLabel(reference: ReplicationReference) {
    const asset = data.assets?.find(entry => entry.refId === reference.refId);
    return `${asset ? referenceFacingLabels[asset.facing] : reference.facing} · ${reference.refId.slice(0, 8)}`;
  }

  if (!pack || !camera) return <p>核验清单需要至少一张已锁定的参考照片。</p>;
  return <>
    <fieldset disabled={fieldsDisabled}>
      <legend>冻结前相机</legend>
      <div className="workflow-review-fields">
        <label className="workflow-field"><span>对照照片</span><select value={camera.refId}
          onChange={event => { setSelected(event.target.value); setError(""); }}>
          {references.map(ref => <option key={ref.refId} value={ref.refId}>{referenceLabel(ref)}</option>)}
        </select></label>
      </div>
      {calibration && <p>已锁定参考图校准机位 · 平均 {calibration.error.meanPixels.toFixed(2)} px · 最大 {calibration.error.maxPixels.toFixed(2)} px</p>}
      <fieldset disabled={!!calibration}><legend>手动机位参数</legend>
        <div className="workflow-review-fields">
          <NumberField label="垂直视角（度）" min={1} max={179} value={camera.fov} change={fov => setCamera({ ...camera, fov })} />
          <NumberField label="参考图地面基线（0–1）" min={0} max={1} value={camera.referenceBaseline}
            change={referenceBaseline => setCamera({ ...camera, referenceBaseline })} />
          <VectorFields label="相机位置" value={camera.eye} change={eye => setCamera({ ...camera, eye })} />
          <VectorFields label="观察目标" value={camera.target} change={target => setCamera({ ...camera, target })} />
        </div>
        {camera.anchors.map((anchor, index) => {
          const update = (next: typeof anchor) => setCamera({ ...camera, anchors: camera.anchors.map(item => item.anchorId === anchor.anchorId ? next : item) });
          return <fieldset key={anchor.anchorId} className="workflow-review-item"><legend>锚点 {index + 1}</legend>
            <div className="workflow-review-fields">
              <NumberField label="参考 X（0–1）" min={0} max={1} value={anchor.reference.x}
                change={x => update({ ...anchor, reference: { ...anchor.reference, x } })} />
              <NumberField label="参考 Y（0–1）" min={0} max={1} value={anchor.reference.y}
                change={y => update({ ...anchor, reference: { ...anchor.reference, y } })} />
              <VectorFields label="三维锚点" value={anchor.world} change={world => update({ ...anchor, world })} />
            </div>
            <button type="button" onClick={() => setCamera({ ...camera, anchors: camera.anchors.filter(item => item.anchorId !== anchor.anchorId) })}>移除锚点</button>
          </fieldset>;
        })}
        <div className="workflow-review-actions">
          <button type="button" disabled={camera.anchors.length >= 32} onClick={() => setCamera({ ...camera, anchors: [...camera.anchors,
            { anchorId: crypto.randomUUID(), reference: { x: 0.5, y: camera.referenceBaseline }, world: { ...camera.target } }] })}>添加对齐锚点</button>
        </div>
      </fieldset>
      <div className="workflow-review-actions">
        <button type="button" onClick={() => void runReviewAction(async () => {
          const { camera: checked } = validateReplicationCameras(camera, undefined, pack);
          const image = await render(checked, AbortSignal.timeout(30_000));
          setPreviews(prior => new Map(prior).set(checked.refId, { fingerprint: poseFingerprint(checked)!, image }));
        }, setError, setLoading)}>预览低模对照</button>
        <button type="button" onClick={() => void withCameras(save)}>保存待审机位</button>
      </div>
    </fieldset>
    {loading && <p role="status">正在渲染低模对照…</p>}
    {references.length > 1 && <p role="status">已预览 {ready}/{references.length} 张检查照片</p>}
    {preview && <><PairComparison key={camera.refId} image={preview.image} />
      {preview.fingerprint !== fingerprint && <p role="status">机位已改变，请重新预览。</p>}</>}
    <fieldset disabled={fieldsDisabled}><legend>布局核验与表征预算</legend>
      {data.items.map(row => {
        const { item, evidence } = row;
        const entry = budgets.find(candidate => candidate.checkId === item.checkId);
        const budget = entry?.budget ?? accurate;
        const savedPose = replicationCameraForReference(data, item.refId);
        const required = requiredLayoutItem(item);
        return <details className="workflow-review-item" key={item.checkId}>
          <summary>{item.priority} · {item.label}{required && ` · ${valueLabel(evidence?.observed)}`}
            {evidence?.measurementBasis === "guide-envelope" && " · 导引包络"}</summary>
          <p>表征预算 · {budgetLabels[budget.mode]}{"reason" in budget && ` · ${budget.reason}`}</p>
          {savedPose && item.guideIds.length > 0 && <button type="button" onClick={() => void runReviewAction(async () => {
            setCrop({ checkId: item.checkId, image: await renderCrop(row, AbortSignal.timeout(30_000)) });
          }, setError)}>读取布局证据裁片</button>}
          {crop?.checkId === item.checkId && <img className="workflow-review-crop" src={reviewImageUrl(crop.image)} alt="布局证据裁片" />}
          <ReviewWaiverStatus row={row} />
          {required && evidence?.verdict !== "pass" && !row.waiver &&
            (savedPose ? <NamedWaiver submit={(name, reason) => waiver(item.checkId, name, reason)} /> : <p>保存待审机位后可记录具名豁免。</p>)}
        </details>;
      })}
      {approve && hasApproximations && <label><input type="checkbox" checked={confirmation}
        onChange={event => setConfirmation(event.target.checked)} /> 确认清单中的近似表达</label>}
      {expansion && (approve ? <label className="workflow-review-expansion">
        <input type="checkbox" checked={expand} onChange={event => setExpand(event.target.checked)} />
        同意将工程从 {size.width} × {size.height} × {size.length} 扩展到 {expansion.width} × {expansion.height} × {expansion.length}
      </label> : <p>布局需要扩展到 {expansion.width} × {expansion.height} × {expansion.length}。</p>)}
      <div className="workflow-review-actions">
        {approve && <button className="workflow-primary" type="button" disabled={Boolean(unlockReason)}
          aria-describedby={unlockReason ? unlockId : undefined}
          onClick={() => void withCameras(checked => approve(checked, budgets, expand))}>冻结机位并批准布局</button>}
        {approve && unlockReason && <p id={unlockId} role="status">{unlockReason}</p>}
        <button type="button" onClick={correction}>修改参考约束</button>
        <ReviewRollback target="布局" open={rollbackOpen} toggle={() => setRollbackOpen(!rollbackOpen)} rollback={rollback} />
      </div>
    </fieldset>
    <ReviewError error={error} />
  </>;
}

export function NamedWaiver({ submit }: { submit: (name: string, reason: string) => Promise<boolean> }) {
  const [name, setName] = useState("");
  const [reason, setReason] = useState("");
  return <details className="workflow-waiver"><summary>具名豁免</summary>
    <label className="workflow-field"><span>豁免名称</span><input value={name} onChange={event => setName(event.target.value)} /></label>
    <label className="workflow-field"><span>豁免理由</span><textarea maxLength={1024} value={reason} onChange={event => setReason(event.target.value)} /></label>
    <button type="button" disabled={!name.trim() || !reason.trim()} onClick={async () => {
      if (await submit(name.trim(), reason.trim())) { setName(""); setReason(""); }
    }}>记录豁免</button>
  </details>;
}
