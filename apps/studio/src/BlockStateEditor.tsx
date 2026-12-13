import { useState } from "react";
import {
  formatBlockState, parseBlockState, updateBlockProperty, type BlockResource,
} from "../../../packages/mod-resources/src/index.ts";
import { blockPreviewStatus } from "../../../packages/mod-resources/src/models.ts";
import "./mod-resources.css";

type Props = {
  state: string;
  resource?: BlockResource;
  activeBrush?: string;
  onApply: (state: string, expectedState: string) => void;
  disabled?: boolean;
};

const propertyLabels = new Map([
  ["axis", "轴向"], ["horizontal_axis", "水平轴向"], ["facing", "朝向"],
  ["horizontal_facing", "水平朝向"], ["half", "半部"], ["shape", "形状"],
  ["waterlogged", "含水"], ["rotation", "旋转"], ["powered", "充能"], ["lit", "点亮"],
]);

export function blockStateId(state: string) {
  return state.split("[", 1)[0];
}

export function BlockStateEditor(props: Props) {
  return <StateDraft key={props.state} {...props} />;
}

function StateDraft({ state, resource, activeBrush, onApply, disabled }: Props) {
  const [staged, setStaged] = useState<{ resource: BlockResource; state: string; issue?: string }>();
  const currentDraft = staged?.resource === resource ? staged : undefined;
  const nextState = currentDraft?.state ?? state;
  const parsed = parseBlockState(nextState);
  const brushMode = activeBrush !== undefined;
  const changed = nextState !== state;
  const alreadyBrush = nextState === activeBrush;
  const evidence = resource?.states;
  const editable = parsed ? evidence?.properties ?? [] : [];
  const readOnly = parsed ? Object.entries(parsed.properties).filter(([name]) =>
    !editable.some((property) => property.name === name)) : [];
  const preview = resource && blockPreviewStatus(resource.preview, nextState);
  const unavailable = !evidence || evidence.status === "unavailable";

  if (!resource && !brushMode && !readOnly.length && parsed) return null;

  function change(name: string, value: string) {
    if (!resource || !parsed) return;
    const updated = updateBlockProperty(resource, parsed.properties, name, value === "" ? null : value);
    if (!updated) {
      setStaged({ resource, state: nextState, issue: "JAR 中没有对应的组合。可将相关属性设为“未指定”后再试。" });
      return;
    }
    setStaged({ resource, state: formatBlockState(parsed.id, updated, nextState) });
  }

  return (
    <div className="mod-state-editor">
      {editable.length > 0 && <>
        <p className="mod-state-note">
          {evidence?.source === "multipart" ? "属性取值来自 JAR 的模型条件，可留空。" : "属性取值来自 JAR 中的方块变体。"}
          {evidence?.status === "partial" && " 当前资源只提供部分属性。"}
        </p>
        <div className="mod-state-fields" role="group" aria-label="方块属性">
          {editable.map(({ name, values }) => {
            const label = propertyLabels.get(name);
            const value = parsed && Object.hasOwn(parsed.properties, name) ? parsed.properties[name] : "";
            const unlisted = value !== "" && !values.includes(value);
            return <label key={name} className="mod-state-field">
              <span>{label && `${label} `}<span className="mod-state-key">{name}</span></span>
              <select name={name} value={value} disabled={disabled} onChange={(event) => change(name, event.target.value)}>
                <option value="">未指定</option>
                {unlisted && <option value={value} disabled>{value} · JAR 未列出</option>}
                {values.map((option) => <option key={option} value={option}>{option}</option>)}
              </select>
            </label>;
          })}
        </div>
      </>}
      {!parsed ? <p className="mod-state-note">此状态的属性只读，保留原文。</p> :
        brushMode && !editable.length && <p className="mod-state-note">
          {readOnly.length ? "保留所选状态中的属性。" : unavailable ? "无法从 JAR 读取属性，可按方块 ID 放置。" : "JAR 未列出可编辑的属性。"}
        </p>}
      {readOnly.length > 0 && <details className="mod-state-readonly">
        <summary>未列出的属性（只读）</summary>
        <dl>{readOnly.map(([name, value]) =>
          <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
      </details>}
      {(brushMode || changed) && <output className="mod-state-value" aria-label={brushMode ? "画笔方块状态" : "待应用的方块状态"}>{nextState}</output>}
      {preview === "placeholder" && <p className="mod-state-note">占位预览</p>}
      {preview === "geometry" && <p className="mod-state-note">简化纹理</p>}
      {currentDraft?.issue && <p role="status" className="mod-state-issue">{currentDraft.issue}</p>}
      {brushMode || editable.length > 0 ? <button type="button" className="mod-state-commit"
        onClick={() => onApply(nextState, state)} disabled={disabled || (!brushMode && !changed)}
        aria-pressed={brushMode ? alreadyBrush : undefined}>
        {brushMode ? "用作画笔" : "应用到当前方块"}
      </button> : null}
    </div>
  );
}
