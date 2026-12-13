import { useState } from "react";
import type { ReplicationCheckResult } from "../../../packages/core/src/workflowReplicationEvidence.ts";
import type { ReplicationBox, ReplicationHashes, ReplicationObserved, ReplicationReceipt } from "../../../packages/core/src/workflowReplicationTypes.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import type { ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";
import { NamedWaiver, ReviewRollback, runReviewAction } from "./WorkflowCameraReview.tsx";
import { BoxFields, NumberField, PairComparison, ReviewCrop, ReviewError, ReviewWaiverStatus, reviewImageUrl, valueLabel } from "./WorkflowReviewFields.tsx";
import { assembleWorkflowReview, reviewExpected, validReviewBox, wholePanel, type ReviewData, type ReviewImage,
  type ReviewRow, type ReviewSelection } from "./workflowBoardReview.ts";
import { verifiedEvidenceSelections } from "./workflowEvidenceBulk.ts";
import type { ReplicationCriticSubmission } from "./workflowReplicationPolicyReview.ts";

const verdictLabels = { pass: "通过", fail: "不通过", unknown: "未知", pending: "待审阅" } as const;
const routeLabel = (route?: ReplicationCheckResult["route"]) => {
  if (route?.kind === "Layout") return `布局导引 · ${route.guideIds.join("、")}`;
  if (route?.kind === "Build") return `施工部件 · ${route.partIds.join("、")}`;
  return route?.kind === "Human" ? "人工裁决" : "";
};
const escalationLabels: Record<string, string> = { unchanged_issue: "连续返工未改善", retry_limit: "自动返工次数已用完", unresolved_route: "需要人工判断返工范围" };
const unknown: ReplicationObserved = { kind: "unknown" };

function completeObservation(value: ReplicationObserved): boolean {
  if (value.kind === "unknown") return true;
  return value.kind === "enum" ? Boolean(value.value.trim()) : Number.isFinite(value.value);
}

export type EvidenceRender = (row: ReviewRow, kind: "pair" | "crop", signal: AbortSignal, packetId?: string) => Promise<ReviewImage>;
type EvidenceKind = Parameters<EvidenceRender>[1];

function EvidenceImageActions({ disabled, crop, request }: {
  disabled: boolean; crop?: ReplicationBox; request: (kind: EvidenceKind) => Promise<void>;
}) {
  return <div className="workflow-review-actions">
    <button type="button" disabled={disabled} onClick={() => void request("pair")}>读取对照图</button>
    {crop && <button type="button" disabled={disabled} onClick={() => void request("crop")}>读取已存裁片</button>}
  </div>;
}

function EvidenceCrop({ image }: { image: ReviewImage }) {
  return <img className="workflow-review-crop" src={reviewImageUrl(image)} alt="参考与候选证据裁片" />;
}

function EvidenceEntry({ row, data, disabled, independent, saved, photo, select, render, edit }: {
  row: ReviewRow; data: ReviewData; disabled: boolean; independent: boolean; saved?: ReviewSelection;
  photo?: ReferenceAsset;
  select: (selection: ReviewSelection) => void; render: EvidenceRender; edit?: () => void;
}) {
  const [draftBox, setDraftBox] = useState<ReplicationBox>();
  const [draftObserved, setDraftObserved] = useState<ReplicationObserved>();
  const [images, setImages] = useState<Partial<Record<EvidenceKind, ReviewImage>>>({});
  const { pair, crop } = images;
  const [loading, setLoading] = useState(false);
  const [localCrop, setLocalCrop] = useState(false);
  const [error, setError] = useState("");
  const candBox = draftBox ?? saved?.candBox;
  const observed = draftObserved ?? saved?.observed ?? unknown;
  function setCandBox(box: ReplicationBox) { setDraftBox(box); edit?.(); }
  function setObserved(value: ReplicationObserved) { setDraftObserved(value); edit?.(); }
  const { item } = row;
  const semantic = !item.geometry;
  const expected = reviewExpected(data, row);
  const independentResult = independent || !semantic ? undefined : row.critic;
  const evidence = independent ? undefined : row.evidence;
  const measurement = semantic ? independentResult?.observed : evidence?.observed;
  const proposalBox = (independentResult ?? evidence)?.candBox;
  const value = measurement ?? observed;
  const missingIndependent = !independent && semantic && item.priority === "P0" && !row.waiver && !independentResult;
  const checkedBox = validReviewBox(candBox) ? candBox : undefined;
  const editableObservation = semantic && !independentResult;

  function request(kind: EvidenceKind) {
    return runReviewAction(async () => {
      let packetId: string | undefined;
      if (independent) {
        const packet = data.views?.find(view => view.refId === item.refId)?.request;
        if (!packet) throw new Error("当前审图包没有这张照片的对照请求。");
        packetId = packet.packetId;
      }
      const result = await render(row, kind, AbortSignal.timeout(30_000), packetId);
      setImages(prior => ({ ...prior, [kind]: result }));
    }, setError, setLoading);
  }

  return <fieldset disabled={disabled} className="workflow-evidence-editor">
    <legend>{item.priority} · {item.label}</legend>
    <p>预期 · {valueLabel(expected)}</p>
    {independentResult && <p>独立审图 · {valueLabel(independentResult.observed)}</p>}
    {!independent && !semantic && <p>几何复算 · {valueLabel(measurement)}</p>}
    {semantic && evidence?.observed && <p>已提交观察 · {valueLabel(evidence.observed)}</p>}
    {missingIndependent && <p>语义 P0 需要独立审图。可在本卡片进入独立审图。</p>}
    <EvidenceImageActions disabled={loading} crop={proposalBox} request={request} />
    {loading && <p role="status">正在读取对照图…</p>}
    {pair && <PairComparison image={pair} candBox={candBox ?? proposalBox}
      pick={independentResult ? undefined : setCandBox} />}
    {crop && <EvidenceCrop image={crop} />}
    {pair && <div className="workflow-review-actions">
      {proposalBox && <button type="button" onClick={() => setCandBox(proposalBox)}>
        {independentResult ? "使用独立审图证据框" : "采纳所示证据框"}
      </button>}
      {!independentResult && <button type="button" onClick={() => setCandBox(wholePanel)}>选取整个候选面板</button>}
      {checkedBox && <button type="button" aria-expanded={localCrop} onClick={() => setLocalCrop(!localCrop)}>预览所选裁片</button>}
    </div>}
    {localCrop && pair && checkedBox && <div className="workflow-review-pair workflow-review-crop-preview">
      {photo && <ReviewCrop src={`data:${photo.mimeType};base64,${photo.base64}`} box={item.refBox} label="所选参考裁片" />}
      <ReviewCrop src={reviewImageUrl(pair)} box={checkedBox} candidate label="所选候选裁片" />
    </div>}
    {candBox && !independentResult && <BoxFields label="候选证据框" value={candBox} change={setCandBox} />}
    {editableObservation && <fieldset><legend>观察</legend>
      <label><input type="checkbox" checked={observed.kind !== "unknown"} onChange={event => setObserved(event.target.checked ?
        { kind: expected.kind, value: expected.kind === "enum" ? "" : Number.NaN } as ReplicationObserved : unknown)} /> 记录实测值</label>
      {observed.kind === "enum" && <label className="workflow-field"><span>观察类别</span><input value={observed.value}
        onChange={event => setObserved({ kind: "enum", value: event.target.value })} /></label>}
      {(observed.kind === "count" || observed.kind === "ratio") && <NumberField label="观察数值" min={0}
        step={observed.kind === "count" ? 1 : "any"} value={observed.value} change={number => setObserved({ kind: observed.kind, value: number })} />}
    </fieldset>}
    <button type="button" disabled={!pair || !checkedBox || missingIndependent || !completeObservation(value)}
      onClick={() => { if (checkedBox) select({ candBox: checkedBox, observed: value }); }}>
      {saved ? "更新本项审阅" : "确认本项审阅"}
    </button>
    <ReviewError error={error} />
  </fieldset>;
}

function CheckList({ rows, selected, choose, selections, adopted }: {
  rows: ReviewRow[]; selected?: string; choose: (checkId: string) => void; selections: ReadonlyMap<string, ReviewSelection>;
  adopted?: ReadonlyMap<string, ReviewSelection>;
}) {
  return <div className="workflow-evidence-list">{(["P0", "P1", "P2"] as const).map(priority => {
    const group = rows.filter(row => row.item.priority === priority);
    if (!group.length) return null;
    return <section key={priority} aria-label={priority}><h4>{priority}</h4>
      {group.map(({ item, evidence, waiver, waiverAudit }) => {
        const verdict = evidence?.verdict ?? "pending";
        const result = adopted && verdict === "pass" ? (item.geometry ? "几何通过" : verdictLabels.pending) : verdictLabels[verdict];
        return <button type="button" key={item.checkId} aria-pressed={item.checkId === selected}
          onClick={() => choose(item.checkId)}><span>{item.label}</span>
          <span>{adopted?.has(item.checkId) ? "已批量采纳" : selections.has(item.checkId) ? "已审阅" : waiver ? "已豁免" : result}</span>
          {!waiver && Boolean(waiverAudit?.length) && <span>先前豁免已失效</span>}</button>;
      })}
    </section>;
  })}</div>;
}

export function WorkflowSavedEvidence({ data, render, disabled, rollback }: {
  data: ReviewData; render: EvidenceRender; disabled: boolean; rollback: () => Promise<boolean>;
}) {
  const [selected, setSelected] = useState(data.items[0]?.item.checkId);
  const [view, setView] = useState<{ checkId: string; kind: EvidenceKind; image: ReviewImage }>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const row = data.items.find(entry => entry.item.checkId === selected);
  const unresolvedAppearance = data.items.some(({ item, evidence }) =>
    !item.geometry && evidence?.observed?.kind === "unknown" && evidence.disposition === "checked");
  async function viewEvidence(kind: EvidenceKind) {
    if (!row) return;
    await runReviewAction(async () => {
      setView({ checkId: row.item.checkId, kind, image: await render(row, kind, AbortSignal.timeout(30_000)) });
    }, setError, setLoading);
  }
  return <>
    <p>{data.acceptance?.basis === "structural"
      ? `规则体检通过，外壳已提交。${unresolvedAppearance ? "部分外观待核实。" : ""}`
      : "外壳已批准并提交。"}</p>
    {row && <div className="workflow-evidence-workspace">
      <CheckList rows={data.items} selected={selected} choose={setSelected} selections={new Map()} />
      <div className="workflow-evidence-editor">
        <strong>{row.item.label}</strong>
        <p>预期 · {valueLabel(reviewExpected(data, row))} · 观察 · {valueLabel(row.evidence?.observed)}</p>
        {row.critic && <p>独立审图 · {valueLabel(row.critic.observed)}</p>}
        <ReviewWaiverStatus row={row} />
        <EvidenceImageActions disabled={disabled || loading} crop={row.evidence?.candBox} request={viewEvidence} />
        {view && view.checkId === row.item.checkId && (view.kind === "pair" ? <PairComparison image={view.image} candBox={row.evidence?.candBox} /> :
          <EvidenceCrop image={view.image} />)}
        <ReviewError error={error} />
      </div>
    </div>}
    <div className="workflow-review-actions">
      <ReviewRollback target="已提交外壳" disabled={disabled} open={confirm} toggle={() => setConfirm(!confirm)} rollback={rollback} />
    </div>
  </>;
}

export function WorkflowEvidenceReview({ data, photos, disabled, humanApproval = true, render, submit, repair, waiver, correct, rollback, loadCritic, saveCritic }: {
  data: ReviewData; disabled: boolean; render: EvidenceRender;
  humanApproval?: boolean;
  photos: ReferenceAsset[];
  submit: (receipt: ReplicationReceipt, final: boolean) => Promise<boolean>;
  repair: (checkId: string) => Promise<boolean>;
  waiver: (checkId: string, name: string, reason: string) => Promise<boolean>;
  correct: () => void; rollback: () => Promise<boolean>;
  loadCritic: (signal: AbortSignal) => Promise<ReviewData>;
  saveCritic: (receipt: ReplicationCriticSubmission) => Promise<boolean>;
}) {
  const [selected, setSelected] = useState(data.items[0]?.item.checkId);
  const [manualSelections, setManualSelections] = useState(new Map<string, ReviewSelection>());
  const [bulkSelections, setBulkSelections] = useState<{ hashes: ReplicationHashes; items: ReadonlyMap<string, ReviewSelection> }>();
  const [editing, setEditing] = useState<string>();
  const [critic, setCritic] = useState<ReviewData>();
  const [loadingCritic, setLoadingCritic] = useState(false);
  const [error, setError] = useState("");
  const [rollbackOpen, setRollbackOpen] = useState(false);
  const verified = verifiedEvidenceSelections(data);
  const adopted = new Map<string, ReviewSelection>();
  if (bulkSelections && sameWorkflowValue(bulkSelections.hashes, data.hashes)) {
    for (const [checkId, selection] of bulkSelections.items) {
      if (!manualSelections.has(checkId) && sameWorkflowValue(selection, verified.get(checkId))) adopted.set(checkId, selection);
    }
  }
  const selections = new Map([...adopted, ...manualSelections]);
  const available = [...verified].filter(([checkId]) => checkId !== editing && !selections.has(checkId));
  const receipt = assembleWorkflowReview(data, selections);
  const blockers = receipt ? data.items.filter(({ item, evidence, critic, waiver }, index) =>
    item.priority === "P0" && !waiver && (receipt.items[index].verdict !== "pass" || (item.geometry ? evidence?.verdict !== "pass" :
      critic?.checkId !== item.checkId || !validReviewBox(critic.candBox)))) : [];
  const row = data.items.find(entry => entry.item.checkId === selected) ?? data.items[0];
  const escalation = data.escalation?.find(entry => entry.checkId === row?.item.checkId);
  const route = row?.evidence?.route;

  if (critic) return <WorkflowCriticReview data={critic} disabled={disabled} render={render}
    save={saveCritic} close={() => setCritic(undefined)} />;
  if (!data.hashes || !row) return <p>等待外壳候选和检查清单。</p>;
  const hashes = data.hashes;
  const busy = disabled || loadingCritic;
  const submitDisabled = disabled || !receipt;
  const routeText = routeLabel(route);
  const unresolved = row.evidence?.verdict !== "pass";
  const submitReceipt = (final: boolean) => { if (receipt) void submit(receipt, final); };
  return <>
    <div className="workflow-review-actions">
      <button type="button" disabled={busy} onClick={() => void runReviewAction(async () => {
        const view = await loadCritic(AbortSignal.timeout(15_000));
        if (!view.packetId || !sameWorkflowValue(view.hashes, hashes)) throw new Error("独立审图快照已改变。");
        setEditing(undefined);
        setCritic(view);
      }, setError, setLoadingCritic)}>{loadingCritic ? "正在读取独立审图…" : "进入独立审图"}</button>
      <button type="button" disabled={busy || !available.length}
        onClick={() => setBulkSelections({ hashes, items: new Map([...adopted, ...available]) })}>批量采纳已验证项</button>
      <p role="status">已审阅 {selections.size}/{data.total} 项</p>
      <p role="status">可批量采纳 {available.length} 项 · 已批量采纳 {adopted.size} 项</p>
    </div>
    <div className="workflow-evidence-workspace">
      <CheckList rows={data.items} selected={row.item.checkId} choose={checkId => {
        if (checkId !== row.item.checkId) setEditing(undefined);
        setSelected(checkId);
      }} selections={selections} adopted={adopted} />
      <div>
        <EvidenceEntry key={row.item.checkId} row={row} data={data} disabled={disabled} independent={false}
          photo={photos.find(photo => photo.refId === row.item.refId)}
          saved={selections.get(row.item.checkId)} edit={() => setEditing(row.item.checkId)} select={selection => {
            setManualSelections(old => new Map(old).set(row.item.checkId, selection));
            setEditing(undefined);
          }} render={render} />
        <fieldset disabled={disabled} className="workflow-review-item"><legend>裁决与返工</legend>
          <ReviewWaiverStatus row={row} />
          {routeText && <p>返工目标 · {routeText}</p>}
          {escalation && <div className="workflow-review-escalation" role="status">
            <strong>升级人工处理</strong><p>{escalationLabels[escalation.reason] ?? escalation.reason} · {routeLabel(escalation.route)}</p>
          </div>}
          <div className="workflow-review-actions">
            {!escalation && (route?.kind === "Layout" || route?.kind === "Build") && unresolved &&
              <button type="button" onClick={() => void repair(row.item.checkId)}>按本项证据定向返工</button>}
            <button type="button" onClick={correct}>修改参考约束</button>
            <ReviewRollback target="外壳候选" open={rollbackOpen} toggle={() => setRollbackOpen(!rollbackOpen)} rollback={rollback} />
          </div>
          {!row.waiver && unresolved && <NamedWaiver submit={(name, reason) => waiver(row.item.checkId, name, reason)} />}
        </fieldset>
      </div>
    </div>
    <ReviewError error={error} />
    {humanApproval && blockers.length > 0 && <p role="status">仍有 {blockers.length} 项 P0 需要修复或具名豁免。</p>}
    <div className="workflow-review-actions">
      <button type="button" disabled={submitDisabled} onClick={() => submitReceipt(false)}>提交本次审阅证据</button>
      {humanApproval && <button type="button" className="workflow-primary" disabled={submitDisabled || blockers.length > 0}
        onClick={() => submitReceipt(true)}>批准并提交外壳</button>}
    </div>
  </>;
}

function WorkflowCriticReview({ data, disabled, render, save, close }: {
  data: ReviewData; disabled: boolean; render: EvidenceRender; save: (receipt: ReplicationCriticSubmission) => Promise<boolean>; close: () => void;
}) {
  const rows = data.items.map(({ item }) => ({ item }));
  const [selections, setSelections] = useState(new Map<string, ReviewSelection>());
  const [selected, setSelected] = useState(rows[0]?.item.checkId);
  const row = rows.find(entry => entry.item.checkId === selected);
  return <section className="workflow-independent-review" aria-label="独立审图">
    <h4>独立审图 · 语义检查</h4>
    <button type="button" onClick={close}>返回外壳终验</button>
    {!rows.length && <p>本清单没有需要独立审图的语义项。</p>}
    {row && <div className="workflow-evidence-workspace">
      <CheckList rows={rows} selected={selected} choose={setSelected} selections={selections} />
      <EvidenceEntry key={row.item.checkId} row={row} data={data} disabled={disabled} independent
        saved={selections.get(row.item.checkId)} select={selection => setSelections(old => new Map(old).set(row.item.checkId, selection))} render={render} />
    </div>}
    {rows.length > 0 && <fieldset disabled={disabled}>
      <button type="button" disabled={!data.packetId || !selections.size} onClick={async () => {
        if (data.packetId && data.hashes && await save({ packetId: data.packetId, scopeId: data.scopeId, hashes: data.hashes,
          items: [...selections].map(([checkId, selection]) => ({ checkId, ...selection })) })) close();
      }}>提交独立审图</button>
    </fieldset>}
  </section>;
}
