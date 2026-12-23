import { useLayoutEffect, useRef, useState } from "react";
import type { SceneBlock } from "../../../packages/core/src/index.ts";
import {
  blockTemplate, editTemplateBlock, readTemplateBlock, type TemplateBlock, type TemplateEdit,
} from "../../../packages/mod-resources/src/block-templates.ts";
import "./block-template.css";

type Props = {
  block: SceneBlock;
  onApply: (next: SceneBlock, expected: SceneBlock, prepared: TemplateEdit) => void | Promise<void>;
  disabled?: boolean;
};

const labels: Record<string, string> = { facing: "朝向", half: "半部", waterlogged: "含水" };
const problem = (error: unknown) => error instanceof Error ? error.message : String(error);

export function TemplateBlockEditor(props: Props) {
  const active = useRef<SceneBlock | undefined>(props.block);
  const [loaded, setLoaded] = useState<{ block: SceneBlock; data?: TemplateBlock; error?: string }>();
  useLayoutEffect(() => {
    active.current = props.block;
    let mounted = true;
    void readTemplateBlock(props.block).then((data) => {
      if (mounted) setLoaded({ block: props.block, data });
    }, (error) => {
      if (mounted) setLoaded({ block: props.block, error: problem(error) });
    });
    return () => { mounted = false; active.current = undefined; };
  }, [props.block]);

  if (!blockTemplate(props.block.state)) return null;
  if (loaded?.block !== props.block) return <p className="subtle">正在读取部件…</p>;
  if (!loaded.data) return <p className="subtle" role="status">{loaded.error ?? "无法读取此方块的模板。"}</p>;
  return <TemplateDraft {...props} data={loaded.data} isCurrent={() => active.current === props.block} />;
}

function TemplateDraft({ block, data, disabled, onApply, isCurrent }: Props & { data: TemplateBlock; isCurrent: () => boolean }) {
  const [selected, setSelected] = useState(() => data.cells.find(({ enabled }) => enabled)?.key ?? data.cells[0].key);
  const [draft, setDraft] = useState<TemplateEdit>({});
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const cell = data.cells.find(({ key }) => selected === key) ?? data.cells[0];
  const cellDraft = draft.cells?.[cell.key];
  const changed = Boolean(Object.keys(draft.properties ?? {}).length || Object.keys(draft.cells ?? {}).length);
  const busy = disabled || working;

  function changeProperty(key: string, value: string) {
    const properties = { ...draft.properties };
    if (data.properties[key] === value) delete properties[key];
    else properties[key] = value;
    setDraft({ ...draft, properties });
    setError("");
  }

  function changeCell<K extends "enabled" | "material" | "itemId">(field: K, value: NonNullable<TemplateEdit["cells"]>[string][K]) {
    const cells = { ...draft.cells };
    const newCell = { ...cellDraft };
    if (value === cell[field] || field === "itemId" && value === "" && !cell.itemId) delete newCell[field];
    else newCell[field] = value;
    if (Object.keys(newCell).length) cells[cell.key] = newCell;
    else delete cells[cell.key];
    setDraft({ ...draft, cells });
    setError("");
  }

  async function apply(turns?: TemplateEdit["turns"]) {
    if (busy) return;
    setError("");
    setWorking(true);
    try {
      const prepared = { ...structuredClone(draft), turns };
      for (const edit of Object.values(prepared.cells ?? {})) {
        if (edit.material === "") edit.material = blockTemplate(block.state)!.storage.defaultMaterial;
        if (edit.itemId === "") delete edit.itemId;
      }
      const next = await editTemplateBlock(block, prepared);
      if (isCurrent()) await onApply(next, block, prepared);
    } catch (failure) {
      if (isCurrent()) setError(problem(failure));
    } finally {
      if (isCurrent()) setWorking(false);
    }
  }

  return <fieldset className="template-editor" disabled={busy}>
    <legend>方块模板</legend>
    <div className="mod-state-fields">
      {Object.entries(data.propertyValues).map(([key, values]) => <label className="mod-state-field" key={key}>
        <span>{labels[key] ?? key}</span><select name={key} value={draft.properties?.[key] ?? data.properties[key]}
          onChange={(event) => changeProperty(key, event.target.value)}>{values.map((value) => <option key={value}>{value}</option>)}</select>
      </label>)}
    </div>
    {data.cells.length > 1 && <div className="template-layers" role="group" aria-label="八分块">
      {[1, 0].map((y) => <div key={y}>
        <span>{y ? "上半层" : "下半层"}</span>
        <div className="template-octants">{data.cells.filter(({ position }) => position?.[1] === y).map((item) => {
          const enabled = draft.cells?.[item.key]?.enabled ?? item.enabled;
          const [x, , z] = item.position!;
          const text = `${x ? "东" : "西"}${z ? "南" : "北"}`;
          return <button type="button" data-template-cell={item.key} data-enabled={enabled} key={item.key}
            title={item.key} aria-label={`${text}${y ? "上" : "下"} · ${enabled ? "有部件" : "空"}`}
            aria-pressed={cell.key === item.key} onClick={() => setSelected(item.key)}>{text}</button>;
        })}</div>
      </div>)}
    </div>}
    {cell.position && <label className="template-occupancy"><input name="enabled" type="checkbox" checked={cellDraft?.enabled ?? cell.enabled}
      onChange={(event) => changeCell("enabled", event.target.checked)} />{cell.key} · 放置部件</label>}
    <label className="mod-state-field"><span>复制材料</span>
      <input name="material" type="text" maxLength={512} spellCheck={false} value={cellDraft?.material ?? cell.material}
        onChange={(event) => changeCell("material", event.target.value)} placeholder="minecraft:oak_log[axis=x]" />
    </label>
    <details className="template-item"><summary>材料物品 ID</summary><label className="mod-state-field">
      <span>物品与方块 ID 不同时填写</span><input name="itemId" maxLength={256} spellCheck={false} value={cellDraft?.itemId ??
        (cellDraft?.material && cellDraft.material.split("[", 1)[0] !== cell.material.split("[", 1)[0] ? "" : cell.itemId ?? "")}
        onChange={(event) => changeCell("itemId", event.target.value)} />
    </label></details>
    {error && <p role="alert" className="mod-state-issue">{error}</p>}
    <div className="template-actions">
      <button type="button" className="mod-state-commit" disabled={!changed} onClick={() => void apply()}>应用部件改动</button>
      <button type="button" aria-label="绕 Y 轴顺时针旋转 90 度" onClick={() => void apply(1)}>顺时针 90°</button>
      <button type="button" aria-label="绕 Y 轴逆时针旋转 90 度" onClick={() => void apply(-1)}>逆时针 90°</button>
    </div>
  </fieldset>;
}
