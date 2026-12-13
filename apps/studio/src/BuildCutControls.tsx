import { buildAxes, wholeBuild, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import type { Size } from "./scene";

type Props = { size: Size; cut?: BuildVolume; onChange: (cut: BuildVolume | undefined) => void;
  onDragStart?: () => void; onDragEnd?: () => void };

export function BuildCutControls({ size, cut, onChange, onDragStart, onDragEnd }: Props) {
  const full = wholeBuild(size);
  const current = cut ?? full;
  return <section className="build-control-panel build-cut-panel" aria-label="三轴剖切">
    <div className="build-control-heading"><strong>三轴剖切</strong><button type="button" onClick={() => onChange(undefined)} disabled={!cut}>重置剖切</button></div>
    {buildAxes.map(axis => {
      const label = axis.toUpperCase();
      return <div className="build-cut-axis" key={axis}>
        <strong className={`build-axis-${label}`}>{label}</strong>
        {(["min", "max"] as const).map(edge => {
          const title = edge === "min" ? "下限" : "上限";
          return <label key={edge}>
            <span>{title} {current[edge][axis]}</span>
            <input type="range" aria-label={`${label} 轴剖切${title}`} min={0} max={full.max[axis]}
              value={current[edge][axis]} disabled={full.max[axis] === 0}
              onPointerDown={event => {
                if (event.button !== 0) return;
                event.currentTarget.setPointerCapture(event.pointerId);
                onDragStart?.();
              }}
              onLostPointerCapture={onDragEnd} onPointerCancel={onDragEnd}
              onPointerUp={onDragEnd} onChange={event => {
                const value = event.target.valueAsNumber;
                const next = edge === "min" ? Math.min(value, current.max[axis]) : Math.max(value, current.min[axis]);
                onChange({ ...current, [edge]: { ...current[edge], [axis]: next } });
              }} />
          </label>;
        })}
      </div>;
    })}
  </section>;
}
