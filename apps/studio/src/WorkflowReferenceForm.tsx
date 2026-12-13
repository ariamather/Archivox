import type { BoardReferenceDraft } from "./workflow/workflowBoardAdvance.ts";
import { lazy, Suspense, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { WorkflowFront } from "../../../packages/core/src/workflow.ts";
import { fronts } from "../../../packages/core/src/workflowGeometry.ts";
import type { ReplicationBox, ReplicationCalibration, ReplicationBudget, ReplicationChecklistItem, ReplicationDatum, ReplicationGeometry,
  ReplicationOverride, ReplicationReferencePack } from "../../../packages/core/src/workflowReplicationTypes.ts";
import { replicationCheckLimit, replicationGeometryExpectation, replicationGeometryFields as geometryKeys,
  validateReplicationDatum } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { maxReferenceSourceBytes, type ReferenceAsset, type ReferenceAssetMetadata,
  type ReferenceFacing } from "../../../packages/project-file/src/referenceAssets.ts";
import { toBase64 } from "./nativeBridge.ts";
import { validReviewBox, wholePanel, type ReviewBudget, type ReviewData } from "./workflowBoardReview.ts";
import { assetReference, defaultReplicationDatum, prepareReplicationReferenceInput } from "./workflowReplicationInputs.ts";
import { BoxFields, BudgetFields, defaultExpected, ExpectedFields, NumberField, ReviewError, ReviewPanel, VectorFields } from "./WorkflowReviewFields.tsx";
import { referenceFacingLabels as facingLabels, runReviewAction } from "./WorkflowCameraReview.tsx";
import type { WorkflowReferenceInput } from "./workflowReferenceImages.ts";

const CalibrationViewport = lazy(() => import("./WorkflowReplicationViewport.tsx"));
const accurate = { mode: "block-accurate" } as const;

export type ReferenceUpload = WorkflowReferenceInput;

export function ReferencePhoto({ asset, box, pick }: { asset?: ReferenceAsset; box?: ReplicationBox; pick?: (box: ReplicationBox) => void }) {
  if (!asset) return null;
  return <ReviewPanel box={box} pick={pick}><img className="workflow-reference-photo" draggable={false}
    src={`data:${asset.mimeType};base64,${asset.base64}`} alt={facingLabels[asset.facing] + "参考照片"} /></ReviewPanel>;
}

function AssetList({ assets, photos, selected, choose, disabled }: {
  assets: ReferenceAssetMetadata[]; photos: ReferenceAsset[]; selected: Set<string>; disabled: Set<string>;
  choose?: (refId: string, included: boolean) => void;
}) {
  return <div className="workflow-reference-assets">{assets.map(asset => <figure key={asset.refId}>
    <ReferencePhoto asset={photos.find(photo => photo.refId === asset.refId)} box={asset.crop} />
    <figcaption>{facingLabels[asset.facing]} · {asset.width} × {asset.height} <code title={asset.sha256}>{asset.sha256.slice(0, 12)}</code></figcaption>
    {choose && <label><input type="checkbox" checked={selected.has(asset.refId)} disabled={disabled.has(asset.refId)}
      onChange={event => choose(asset.refId, event.target.checked)} /> 使用{facingLabels[asset.facing]}照片</label>}
  </figure>)}</div>;
}

function UploadReference({ disabled, attach }: { disabled: boolean; attach: (image: ReferenceUpload) => Promise<boolean> }) {
  const [facing, setFacing] = useState<ReferenceFacing>("front");
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File>();
  const [fileKey, setFileKey] = useState(0);
  const [crop, setCrop] = useState<ReplicationBox>();
  const [preview, setPreview] = useState<string>();
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    if (!file) { setPreview(undefined); return; }
    const src = URL.createObjectURL(file);
    setPreview(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return <fieldset disabled={disabled || submitting} className="workflow-reference-upload">
    <legend>添加参考照片</legend>
    <div className="workflow-review-fields">
      <label className="workflow-field"><span>参考照片</span><input key={fileKey} type="file" accept="image/png,image/jpeg,image/webp"
        onChange={event => { setFile(event.target.files?.[0]); setCrop(undefined); setError(""); }} /></label>
      <label className="workflow-field"><span>照片朝向</span><select value={facing} onChange={event => setFacing(event.target.value as ReferenceFacing)}>
        {Object.entries(facingLabels).map(([value, text]) => <option key={value} value={value}>{text}</option>)}
      </select></label>
      <label className="workflow-field"><span>来源网址（可选）</span><input type="url" value={url} maxLength={2048}
        onChange={event => setUrl(event.target.value)} /></label>
    </div>
    {preview && <details><summary>预览与裁切</summary>
      <ReviewPanel box={crop} pick={setCrop}><img className="workflow-reference-photo" src={preview} alt="待上传照片" draggable={false} /></ReviewPanel>
      {crop && <><BoxFields label="照片裁切框" value={crop} change={setCrop} /><button type="button" onClick={() => setCrop(undefined)}>使用整张照片</button></>}
    </details>}
    <button type="button" disabled={!file || Boolean(crop && !validReviewBox(crop))} onClick={() => {
      if (!file) return;
      if (file.size > maxReferenceSourceBytes) { setError("原图不可超过 16 MiB。"); return; }
      void runReviewAction(async () => {
        const base64 = toBase64(new Uint8Array(await file.arrayBuffer()));
        const sourceUrl = url.trim();
        if (await attach({ base64, facing, ...(sourceUrl && { sourceUrl }), ...(crop && { crop }) })) {
          setFile(undefined); setFileKey(key => key + 1); setUrl(""); setCrop(undefined);
        }
      }, setError, setSubmitting);
    }}>上传照片</button>
    <ReviewError error={error} />
  </fieldset>;
}

const geometryLabels = { roofForm: "屋顶形式", columnCount: "柱数", stairWidthRatio: "台阶宽度比",
  towerRatio: "塔身高宽比", porchProtrusion: "门廊外凸" } as const;
const operandLabels: Record<string, string> = { roof: "屋顶导引", columns: "柱列导引", stairs: "台阶导引",
  facade: "立面导引", tower: "塔身导引", porch: "门廊导引" };
type GeometryKind = ReplicationGeometry["kind"];

function ChecklistFields({ item, assets, photos, budget, override, change, changeBudget, changeOverride }: {
  item: ReplicationChecklistItem; assets: ReferenceAssetMetadata[]; photos: ReferenceAsset[]; budget: ReplicationBudget;
  override?: ReplicationOverride; change: (item: ReplicationChecklistItem) => void;
  changeBudget: (budget: ReplicationBudget) => void; changeOverride: (override?: ReplicationOverride) => void;
}) {
  const geometry = item.geometry as (ReplicationGeometry & Record<string, string>) | undefined;
  const options = geometry && replicationGeometryExpectation[geometry.kind].choices?.slice();
  return <div className="workflow-review-fields">
    <label className="workflow-field"><span>检查项名称</span><input value={item.label} maxLength={160}
      onChange={event => change({ ...item, label: event.target.value })} /></label>
    <label className="workflow-field"><span>优先级</span><select value={item.priority} onChange={event => {
      const priority = event.target.value as ReplicationChecklistItem["priority"];
      change({ ...item, priority });
      if (priority === "P0" && budget.mode === "omitted") changeBudget(accurate);
    }}><option>P0</option><option>P1</option><option>P2</option></select></label>
    <label className="workflow-field"><span>核验层</span><select value={item.layer}
      onChange={event => change({ ...item, layer: event.target.value as ReplicationChecklistItem["layer"] })}>
      <option value="layout">布局</option><option value="build">施工</option><option value="palette">材质</option>
    </select></label>
    <label className="workflow-field"><span>证据照片</span><select value={item.refId}
      onChange={event => change({ ...item, refId: event.target.value, refBox: wholePanel })}>
      {assets.map(asset => <option key={asset.refId} value={asset.refId}>{facingLabels[asset.facing]} · {asset.refId.slice(0, 8)}</option>)}
    </select></label>
    <label className="workflow-field"><span>核验方式</span><select value={geometry?.kind ?? ""} onChange={event => {
      const kind = event.target.value as GeometryKind | "";
      const next = kind ? { kind, ...Object.fromEntries(geometryKeys[kind].map(key => [key, ""])) } as ReplicationGeometry : undefined;
      const expected = kind ? defaultExpected(replicationGeometryExpectation[kind].kind) : item.expected;
      change({ ...item, geometry: next, expected });
      changeOverride();
    }}><option value="">语义审图</option>
      {Object.entries(geometryLabels).map(([kind, text]) => <option key={kind} value={kind}>{text}</option>)}
    </select></label>
    {geometry ? geometryKeys[geometry.kind].map(key => <label key={key} className="workflow-field"><span>{operandLabels[key]} ID</span>
      <input value={geometry[key]} onChange={event => change({ ...item, geometry: { ...geometry, [key]: event.target.value } })} />
    </label>) : <label className="workflow-field"><span>关联导引 ID（逗号分隔）</span>
      <input key={item.checkId} defaultValue={item.guideIds.join(", ")}
        onChange={event => change({ ...item, guideIds: event.target.value.split(/[,，]/u).map(id => id.trim()).filter(Boolean) })} /></label>}
    <ExpectedFields label="照片预期" value={item.expected} lockKind={Boolean(geometry)} choices={options} change={expected => {
      change({ ...item, expected });
      if (override && override.expected.kind !== expected.kind) changeOverride();
    }} />
    <BudgetFields value={budget} expected={override?.expected ?? item.expected} p0={item.priority === "P0"} change={changeBudget} />
    <div className="workflow-review-wide">
      <ReferencePhoto asset={photos.find(photo => photo.refId === item.refId)} box={item.refBox} pick={refBox => change({ ...item, refBox })} />
      <BoxFields label="参考证据框" value={item.refBox} change={refBox => change({ ...item, refBox })} />
    </div>
    <label className="workflow-review-wide"><input type="checkbox" checked={Boolean(override)} onChange={event => changeOverride(event.target.checked ?
      { overrideId: crypto.randomUUID(), name: "", reason: "", checkId: item.checkId, expected: item.expected } : undefined)} /> 具名改编</label>
    {override && <>
      <label className="workflow-field"><span>改编名称</span><input value={override.name} onChange={event => changeOverride({ ...override, name: event.target.value })} /></label>
      <label className="workflow-field"><span>改编理由</span><input value={override.reason} maxLength={1024}
        onChange={event => changeOverride({ ...override, reason: event.target.value })} /></label>
      <ExpectedFields label="改编后的预期" value={override.expected} lockKind choices={options}
        change={expected => changeOverride({ ...override, expected })} />
    </>}
  </div>;
}

export function WorkflowReferenceForm({ data, photos, locked, strict, disabled, attach, update, lockCalibration, approve, revise, humanApproval = true, nodeId, referenceDraft }: {
  data: ReviewData; photos: ReferenceAsset[]; locked: boolean; strict: boolean; disabled: boolean;
  attach: (image: ReferenceUpload) => Promise<boolean>; update: (pack: ReplicationReferencePack, budgets: ReviewBudget[]) => Promise<boolean>;
  lockCalibration?: (pack: ReplicationReferencePack, budgets: ReviewBudget[]) => Promise<boolean>;
  approve: () => Promise<boolean>; revise: boolean; humanApproval?: boolean;
  nodeId?: string; referenceDraft?: RefObject<BoardReferenceDraft | null>;
}) {
  const pack = data.pack?.mode === "none" ? undefined : data.pack;
  const assets = data.assets ?? [];
  const referencesById = new Map(pack?.references.map(ref => [ref.refId, ref]));
  const [datum, setDatum] = useState(pack?.datum ?? defaultReplicationDatum);
  const [items, setItems] = useState(pack?.checklist ?? []);
  const [budgets, setBudgets] = useState(data.budgets ?? []);
  const [overrides, setOverrides] = useState(pack?.overrides ?? []);
  const [calibrations, setCalibrations] = useState<ReplicationCalibration[]>(pack?.mode === "strict" ? pack.calibrations ?? [] : []);
  const [calibrating, setCalibrating] = useState("");
  const [unfinished, setUnfinished] = useState(false);
  const [excluded, setExcluded] = useState(() => new Set(assets.filter(asset =>
    pack && !referencesById.has(asset.refId)).map(asset => asset.refId)));
  const [newItem, setNewItem] = useState("");
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState("");
  const lockedAssets = locked && !revise ? assets.filter(asset => referencesById.has(asset.refId)) : assets;
  const included = assets.filter(asset => !excluded.has(asset.refId));
  const includedIds = new Set(included.map(asset => asset.refId));
  const calibrationPhoto = includedIds.has(calibrating) ? photos.find(photo => photo.refId === calibrating) : undefined;
  const calibration = calibrations.find(fit => fit.camera.refId === calibrating);
  function updateDatum(next: ReplicationDatum) {
    setDatum(next);
    setCalibrations([]);
    setCalibrating("");
    setUnfinished(false);
    setDirty(true);
  }
  function setFit(fit?: ReplicationCalibration) {
    if (unfinished && !fit) return;
    setCalibrations(prior => [...prior.filter(item => item.camera.refId !== calibrating), ...(fit ? [fit] : [])]);
    setUnfinished(!fit);
    setDirty(true);
  }
  const assetSetChanged = included.length !== pack?.references.length ||
    included.some(asset => !referencesById.has(asset.refId));
  const editable = !strict || !locked || revise;
  useLayoutEffect(() => {
    if (!nodeId || !referenceDraft || !editable || !assets.length) return;
    const draft: BoardReferenceDraft = {
      nodeId, assetIds: included.map(asset => asset.refId), unfinished,
      authored: dirty || excluded.size > 0 || Boolean(pack),
      options: { datum, ...(items.length && { checklist: items }), budgets, overrides, calibrations },
    };
    referenceDraft.current = draft;
    return () => { if (referenceDraft.current === draft) referenceDraft.current = null; };
  });
  const readyToApprove = pack?.mode === "strict" && !dirty && !assetSetChanged &&
    pack.references.every(ref => photos.some(photo => photo.refId === ref.refId && photo.sha256 === ref.sha256));

  function addItem() {
    if (!included[0]) return;
    const checkId = crypto.randomUUID();
    setNewItem(checkId);
    setItems([...items, { checkId, label: "", priority: "P0", layer: "layout",
      refId: included.find(asset => asset.facing === "front")?.refId ?? included[0].refId, refBox: wholePanel,
      expected: defaultExpected("count"), guideIds: [] }]);
    setDirty(true);
  }

  function submit(action = update, fits = calibrations) {
    return runReviewAction(async () => {
      if (strict && !included.some(asset => asset.facing === "front")) throw new Error("请选择一张正面的参考照片。");
      const { pack: next } = prepareReplicationReferenceInput(included, { strict, datum, checklist: items, overrides, calibrations: fits });
      if (await action(next, budgets)) setDirty(false);
    }, setError);
  }

  return <>
    <AssetList assets={lockedAssets} photos={photos} selected={includedIds}
      disabled={new Set(items.map(item => item.refId))}
      choose={editable && !disabled ? (refId, selected) => {
        if (!selected && calibrating === refId) { setCalibrating(""); setUnfinished(false); }
        setExcluded(old => {
          const next = new Set(old);
          if (selected) next.delete(refId);
          else next.add(refId);
          return next;
        });
        setDirty(true);
      } : undefined} />
    {!editable && <ul>{items.map(item => <li key={item.checkId}>{item.priority} · {item.label}</li>)}</ul>}
    {editable && <UploadReference disabled={disabled} attach={attach} />}
    {strict && editable && <fieldset disabled={disabled}>
      <legend>基准与核验清单</legend>
      <div className="workflow-review-fields">
        <VectorFields label="Datum 原点" step={1} value={datum.origin} change={origin => updateDatum({ ...datum, origin })} />
        <label className="workflow-field"><span>立面世界朝向</span><select value={datum.front} onChange={event => {
          updateDatum({ ...datum, front: event.target.value as WorkflowFront });
        }}>{fronts.map(front => <option key={front}>{front}</option>)}</select></label>
        <NumberField label="每米方块数" value={datum.blocksPerMeter} min={0.001} max={1000} change={blocksPerMeter => {
          updateDatum({ ...datum, blocksPerMeter });
        }} />
      </div>
      {items.map((item, index) => <details key={item.checkId} open={newItem === item.checkId || undefined} className="workflow-review-item">
        <summary>{item.priority} · {item.label || "新检查项"}</summary>
        <ChecklistFields item={item} assets={included} photos={photos} budget={budgets.find(entry => entry.checkId === item.checkId)?.budget ?? accurate}
          override={overrides.find(entry => entry.checkId === item.checkId)}
          change={next => { setItems(items.map((entry, slot) => index === slot ? next : entry)); setDirty(true); }}
          changeBudget={budget => { setBudgets(old => [...old.filter(entry => entry.checkId !== item.checkId), { checkId: item.checkId, budget }]); setDirty(true); }}
          changeOverride={entry => { setOverrides(old => [...old.filter(prior => prior.checkId !== item.checkId), ...(entry ? [entry] : [])]); setDirty(true); }} />
        <button type="button" onClick={() => {
          setItems(items.filter(entry => entry.checkId !== item.checkId));
          setBudgets(budgets.filter(entry => entry.checkId !== item.checkId));
          setOverrides(overrides.filter(entry => entry.checkId !== item.checkId));
          setDirty(true);
        }}>移除检查项</button>
      </details>)}
      <button type="button" disabled={!included.length || items.length >= replicationCheckLimit} onClick={addItem}>添加检查项</button>
    </fieldset>}
    {strict && included.length > 0 && <section aria-label="实景机位">
      <label className="workflow-field"><span>角点校准照片</span><select value={calibrating} disabled={disabled && editable || unfinished}
        onChange={event => {
          try {
            validateReplicationDatum(datum);
            setError("");
            setCalibrating(event.target.value);
          } catch {
            setError("请先填写有效的基准原点和每米方块数（0.001–1000）。");
          }
        }}>
        <option value="">选择照片以打开白模</option>
        {included.map(asset => <option key={asset.refId} value={asset.refId}>{facingLabels[asset.facing]} · {asset.refId.slice(0, 8)}
          {calibrations.some(fit => fit.camera.refId === asset.refId) && " · 已校准"}</option>)}
      </select></label>
      {calibrationPhoto && <Suspense fallback={<p role="status">正在打开校准白模…</p>}>
        <CalibrationViewport key={calibrating} reference={assetReference(calibrationPhoto, datum.front)}
          photo={calibrationPhoto} datum={datum} calibration={calibration} change={setFit} disabled={disabled || !editable}
          lock={lockCalibration && editable ? fit => void submit(lockCalibration,
            [...calibrations.filter(item => item.camera.refId !== fit.camera.refId), fit]) : undefined} />
      </Suspense>}
      {editable && calibrating && <button type="button" disabled={disabled} onClick={() => {
        setFit(undefined); setUnfinished(false); setCalibrating("");
      }}>取消此照片校准，手动设置机位</button>}
    </section>}
    {editable && <div className="workflow-review-actions">
      <button type="button" disabled={disabled || unfinished || !included.length || strict && !items.length} onClick={() => void submit()}>
        {strict ? "保存参考草案" : "保存风格参考包"}
      </button>
      {strict && humanApproval && <button type="button" className="workflow-primary" disabled={disabled || !readyToApprove}
        onClick={() => void approve()}>批准并锁定参考</button>}
    </div>}
    <ReviewError error={error} />
  </>;
}
