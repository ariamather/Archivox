import { useMemo, useState } from "react";
import type { Position, SceneBlock, SceneHistory, SceneHistoryChange, ScenePart } from "../../../../packages/core/src/index";
import { Plan } from "../Canvas";
import type { Size } from "../scene";
import "./history-panel.css";

const versionsPerPage = 16;
const changesPerPage = 12;
const noBlocks: SceneBlock[] = [];
const ignore = () => {};

function versionName(version: number) {
  return version === 0 ? "初始版本" : `第 ${version} 版`;
}

function positionText({ x, y, z }: Position) {
  return `${x}, ${y}, ${z}`;
}

function partText(part?: ScenePart) {
  return part ? `${part.name}（${positionText(part.min)} 至 ${positionText(part.max)}）` : "无";
}

function ChangeRow({ change }: { change: SceneHistoryChange }) {
  if (change.kind === "part") {
    return <li><strong>{change.before ? change.after ? "修改部件" : "移除部件" : "新增部件"}</strong>
      <span>{partText(change.before)} → {partText(change.after)}</span></li>;
  }
  return <li><strong>{change.before ? change.after ? "修改方块" : "移除方块" : "新增方块"} · {positionText(change.position)}</strong>
    <code>{change.before ?? "空气"} → {change.after ?? "空气"}</code>
    {change.entityChanged && <span>方块实体数据有变化</span>}</li>;
}

function VersionPreview({ history, size, version, initialLayer }: {
  history: SceneHistory; size: Size; version: number; initialLayer: number;
}) {
  const [layer, setLayer] = useState(initialLayer);
  const blocks = useMemo(() => history.layerAtVersion(version, layer), [history, version, layer]);
  return <div className="history-preview">
    <div className="history-preview-controls">
      <label>预览层 Y <input aria-label="历史预览层 Y" type="number" min={0} max={size.height - 1} value={layer}
        onChange={(event) => {
          const value = event.target.valueAsNumber;
          if (Number.isInteger(value)) setLayer(Math.min(size.height - 1, Math.max(0, value)));
        }} /></label>
      <span className="subtle">{blocks.length.toLocaleString()} 个方块</span>
    </div>
    <div className="history-preview-plan"><Plan size={size} layer={layer} current={blocks} previous={noBlocks} ghost={false}
      selected={null} area={null} tool="pan" disabled={false} label={`${versionName(version)} · Y=${layer} 只读预览`}
      onCell={ignore} onArea={ignore} onHover={ignore} /></div>
  </div>;
}

function VersionDetails({ history, size, version, layer, disabled, onRestore }: {
  history: SceneHistory; size: Size; version: number; layer: number; disabled: boolean;
  onRestore: (version: number) => void;
}) {
  const [page, setPage] = useState(0);
  const { blocks, added, removed, changed, parts } = history.changeCounts(version);
  const total = blocks + parts;
  const lastPage = Math.max(0, Math.ceil(total / changesPerPage) - 1);
  const shownPage = Math.min(page, lastPage);
  const changes = useMemo(() => history.changesAtVersion(version, shownPage * changesPerPage, changesPerPage), [history, version, shownPage]);
  const [initialLayer] = useState(() => changes[0]?.kind === "block" ? changes[0].position.y : layer);
  return <section className="history-detail" aria-label={`${versionName(version)}详情`}>
    <div className="history-detail-heading">
      <h3>{versionName(version)}</h3>
      <span className="subtle">{version === 0 ? "工程起点" : [added && `新增 ${added.toLocaleString()}`,
        removed && `移除 ${removed.toLocaleString()}`, changed && `修改 ${changed.toLocaleString()}`,
        parts && `${parts.toLocaleString()} 个部件`].filter(Boolean).join(" · ")}</span>
    </div>
    <VersionPreview history={history} size={size} version={version} initialLayer={initialLayer} />
    {total > 0 && <div className="history-changes">
      <ul aria-label="本次改动">{changes.map((change, index) => <ChangeRow key={`${shownPage}-${index}`} change={change} />)}</ul>
      {lastPage > 0 && <div className="history-page">
        <button type="button" onClick={() => setPage(shownPage - 1)} disabled={shownPage === 0}>上一组改动</button>
        <span>{shownPage + 1} / {lastPage + 1}</span>
        <button type="button" onClick={() => setPage(shownPage + 1)} disabled={shownPage === lastPage}>下一组改动</button>
      </div>}
    </div>}
    <div className="modal-actions history-restore">
      {version === history.version ? <p className="subtle">这是当前编辑版本。</p> :
        <button type="button" className="primary" disabled={disabled} onClick={() => onRestore(version)}>转到此版本</button>}
    </div>
  </section>;
}

export function HistoryPanel({ history, size, layer, disabled, onRestore }: {
  history: SceneHistory; size: Size; layer: number; disabled: boolean;
  onRestore: (version: number) => void;
}) {
  const latest = history.latestVersion;
  const [selected, setSelected] = useState(history.version);
  const [page, setPage] = useState(Math.floor((latest - history.version) / versionsPerPage));
  const shown = Math.min(selected, latest);
  const lastPage = Math.floor(latest / versionsPerPage);
  const shownPage = Math.min(page, lastPage);
  const first = latest - shownPage * versionsPerPage;
  const versions = Array.from({ length: Math.min(versionsPerPage, first + 1) }, (_, index) => first - index);
  return <div className="history-panel">
    <p className="subtle">当前编辑位置：{versionName(history.version)}。从旧版提交新改动后，后续历史将被替换。</p>
    <div className="history-layout">
      <div className="history-navigation">
        <div className="picker history-versions" aria-label="工程版本">
          {versions.map((version) => <button type="button" key={version} aria-pressed={version === shown} onClick={() => setSelected(version)}>
            <span>{versionName(version)}</span>{version === history.version && <small>当前</small>}
          </button>)}
        </div>
        {lastPage > 0 && <div className="history-page">
          <button type="button" onClick={() => setPage(shownPage - 1)} disabled={shownPage === 0}>较新</button>
          <span>{shownPage + 1} / {lastPage + 1}</span>
          <button type="button" onClick={() => setPage(shownPage + 1)} disabled={shownPage === lastPage}>较早</button>
        </div>}
      </div>
      <VersionDetails key={shown} history={history} version={shown} size={size} layer={layer} disabled={disabled} onRestore={onRestore} />
    </div>
  </div>;
}
