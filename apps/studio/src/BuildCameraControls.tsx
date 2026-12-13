import type { BuildPosition, TourWaypoint } from "@voxel/workflow-kernel/buildInspection";
import { maxTourWaypoints, type NavigationMode } from "./buildNavigation";

type Props = {
  waypoints: readonly TourWaypoint[];
  mode?: NavigationMode;
  location?: BuildPosition;
  playing: boolean;
  authored?: boolean;
  playback?: { elapsed: number; duration: number; paused: boolean; rate: number };
  onPlayback?: (change: { elapsed?: number; paused?: boolean; rate?: number }) => void;
  disabled: boolean;
  editing: boolean;
  recording: number | null;
  message: string;
  onMode: (mode?: NavigationMode) => void;
  onSave: () => void;
  onGo: (waypoint: TourWaypoint) => void;
  onRename: (waypoint: TourWaypoint, name: string) => void;
  onRemove: (waypoint: TourWaypoint) => void;
  onPlay: () => void;
  onCheck: () => void;
  onSnapshot?: () => void;
  onVideo?: () => void;
  onCancel: () => void;
};

export function BuildCameraControls({ waypoints, mode, location, playing, authored, playback, onPlayback, disabled, editing, recording, message,
  onMode, onSave, onGo, onRename, onRemove, onPlay, onCheck, onSnapshot, onVideo, onCancel }: Props) {
  const processing = recording !== null;
  return <section className="build-control-panel build-camera-panel" aria-label="相机与导览">
    <div className="build-control-heading"><strong>相机与导览</strong>{onSnapshot && <button type="button" onClick={onSnapshot} disabled={processing}>PNG 快照</button>}</div>
    <div className="build-control-actions">
      <button type="button" aria-pressed={mode === "walk"} onClick={() => onMode(mode === "walk" ? undefined : "walk")}>步行</button>
      <button type="button" aria-pressed={mode === "fly"} onClick={() => onMode(mode === "fly" ? undefined : "fly")}>飞行</button>
      <button type="button" aria-pressed={mode === "free"} onClick={() => onMode(mode === "free" ? undefined : "free")}>自由视角预览</button>
      {mode && mode !== "free" && <button type="button" onClick={() => onMode()}>退出漫游</button>}
    </div>
    {playback && onPlayback && <div className="build-control-actions">
      <button type="button" onClick={() => onPlayback({ paused: !playback.paused })}>{playback.paused ? "继续导览" : "暂停导览"}</button>
      <label>进度<input type="range" aria-label="导览播放进度" min={0} max={playback.duration} step={0.05}
        value={playback.elapsed} onChange={event => onPlayback({ elapsed: event.target.valueAsNumber })} /></label>
      <label>速度<select aria-label="导览播放速度" value={playback.rate} onChange={event => onPlayback({ rate: Number(event.target.value) })}>
        {[0.5, 1, 2, 4].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
      </select></label>
    </div>}
    {mode && mode !== "free" && location && <output className="build-coordinates" aria-label="漫游位置">X {location.x.toFixed(2)} · Y {location.y.toFixed(2)} · Z {location.z.toFixed(2)}</output>}
    <div className="build-control-heading"><strong>镜头点</strong>
      <button type="button" onClick={onSave} disabled={disabled || !editing || waypoints.length >= maxTourWaypoints || playing}>保存当前镜头</button>
    </div>
    {waypoints.length > 0 && <ol className="build-tour-stops">
      {waypoints.map(waypoint => <li key={waypoint.id}>
        <button type="button" onClick={() => onGo(waypoint)} aria-label={`前往 ${waypoint.name}`} title={`前往 ${waypoint.name}`}>↗</button>
        <input aria-label={`${waypoint.name} 名称`} defaultValue={waypoint.name} maxLength={80} disabled={disabled || !editing}
          onKeyDown={event => { if (event.key === "Enter") event.currentTarget.blur(); }}
          onBlur={event => {
            const name = event.currentTarget.value.trim();
            if (!name || name === waypoint.name) event.currentTarget.value = waypoint.name;
            else onRename(waypoint, name);
          }} />
        <button type="button" onClick={() => onRemove(waypoint)} aria-label={`移除 ${waypoint.name}`}
          title={`移除 ${waypoint.name}`} disabled={disabled || !editing}>×</button>
      </li>)}
    </ol>}
    <div className="build-control-actions">
      <button type="button" onClick={onPlay} disabled={!playing && !authored && waypoints.length < 2}>{playing ? "停止导览" : "播放导览"}</button>
      <button type="button" onClick={onCheck} disabled={!authored && waypoints.length < 2}>检查镜头路线</button>
      {onVideo && <button type="button" onClick={onVideo} disabled={!authored && waypoints.length < 2 || processing}>导出 MP4</button>}
    </div>
    {processing && <div className="build-export-progress">
      <progress aria-label="MP4 导出进度" value={recording} max={1} />
      <button type="button" onClick={onCancel}>取消导出</button>
    </div>}
    {message && <p className="build-camera-message" role="status">{message}</p>}
  </section>;
}
