import { useRef, useState, type PointerEvent } from "react";
import type { Position } from "../../../packages/core/src/parts.ts";
import { fitReplicationCamera } from "../../../packages/core/src/workflowReplicationCameraFit.ts";
import { difference, ReplicationReprojectionError, replicationCalibrationCorners, replicationCropPixels, replicationProjection } from "../../../packages/core/src/workflowReplicationProjection.ts";
import type { ReplicationCalibration, ReplicationCamera, ReplicationDatum, ReplicationPixelError, ReplicationPoint, ReplicationReference } from "../../../packages/core/src/workflowReplicationTypes.ts";
import type { ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";
import { NumberField, VectorFields } from "./WorkflowReviewFields.tsx";
import "./workflow-replication-viewport.css";

const faces = [
  { axis: "x", high: false, indices: [0, 2, 6, 4], color: "#b7c4d1" },
  { axis: "x", high: true, indices: [1, 3, 7, 5], color: "#c7d1db" },
  { axis: "y", high: false, indices: [0, 1, 5, 4], color: "#aebbc8" },
  { axis: "y", high: true, indices: [2, 3, 7, 6], color: "#fafbf9" },
  { axis: "z", high: false, indices: [0, 1, 3, 2], color: "#e3e8ec" },
  { axis: "z", high: true, indices: [4, 5, 7, 6], color: "#edf1f4" },
] as const;

function initialPose(reference: ReplicationReference, corners: Position[]): ReplicationCamera {
  const min = corners[0], max = corners[7];
  const target = { x: (min.x + max.x) / 2, y: (min.y + max.y) / 2, z: (min.z + max.z) / 2 };
  const frame = replicationCropPixels(reference);
  const distance = Math.hypot(max.x - min.x, max.y - min.y, max.z - min.z) * 2 * Math.max(1, frame.height / frame.width);
  const axis = reference.facing.endsWith("z") ? "z" : "x";
  const across = axis === "x" ? "z" : "x";
  const eye = { ...target, [axis]: target[axis] + distance * (reference.facing.startsWith("+") ? 1 : -1),
    [across]: target[across] + distance * 0.32, y: target.y + distance * 0.25 };
  return { refId: reference.refId, eye, target, fov: 35, anchors: [], referenceBaseline: 0.9 };
}

function orbit(camera: ReplicationCamera, dx: number, dy: number): ReplicationCamera {
  const p = difference(camera.eye, camera.target), distance = Math.hypot(p.x, p.y, p.z);
  const yaw = Math.atan2(p.x, p.z) - dx * 0.009;
  const pitch = Math.max(-1.48, Math.min(1.48, Math.asin(p.y / distance) + dy * 0.009));
  const horizontal = distance * Math.cos(pitch), t = camera.target;
  return { ...camera, eye: { x: t.x + horizontal * Math.sin(yaw), y: t.y + distance * Math.sin(pitch), z: t.z + horizontal * Math.cos(yaw) } };
}

type FitPreview = { result?: ReturnType<typeof fitReplicationCamera>; error?: ReplicationPixelError; message?: string };

function previewFit(camera: ReplicationCamera, reference: ReplicationReference, datum: ReplicationDatum): FitPreview {
  if (camera.anchors.length < 3) return {};
  try {
    const ground = camera.anchors.filter(a => a.world.y === datum.origin.y).sort((a, b) => b.reference.y - a.reference.y)[0];
    const pose = { ...camera, referenceBaseline: ground?.reference.y ?? camera.referenceBaseline };
    const result = fitReplicationCamera({ camera: pose, reference, datum, anchors: camera.anchors });
    return { result, error: result.error };
  } catch (e) {
    return { message: e instanceof Error ? e.message : String(e), error: e instanceof ReplicationReprojectionError ? e.evidence : undefined };
  }
}

export default function WorkflowReplicationViewport({ reference, photo, datum, calibration, change, lock, disabled }: {
  reference: ReplicationReference; photo: ReferenceAsset; datum: ReplicationDatum; calibration?: ReplicationCalibration;
  change: (value?: ReplicationCalibration) => void; lock?: (value: ReplicationCalibration) => void; disabled: boolean;
}) {
  const [meters, setMeters] = useState(calibration?.modelMeters ?? { x: 8, y: 5, z: 6 });
  const corners = replicationCalibrationCorners(datum, meters);
  const [camera, setCamera] = useState(() => calibration?.camera ?? initialPose(reference, corners));
  const [overlay, setOverlay] = useState(true), [opacity, setOpacity] = useState(45);
  const [pending, setPending] = useState<ReplicationPoint>();
  const [message, setMessage] = useState("");
  const [preview, setPreview] = useState<FitPreview>({});
  const drag = useRef<{ x: number; y: number; id: number; camera: ReplicationCamera; moved: boolean } | undefined>(undefined);
  const frame = replicationCropPixels(reference);
  const project = replicationProjection(camera, frame);
  const points = corners.map(project);
  const visibleFaces = faces.filter(({ axis, high, indices }) => (high ? camera.eye[axis] > corners[7][axis] :
    camera.eye[axis] < corners[0][axis]) && indices.every(i => points[i]));
  const visible = [...new Set(visibleFaces.flatMap(face => [...face.indices]))];
  function edit(next: ReplicationCamera) {
    setMessage("");
    setPreview(previewFit(next, reference, datum));
    setCamera(next);
    change(undefined);
  }
  function pointerUp(event: PointerEvent<SVGSVGElement>) {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    drag.current = undefined;
    if (disabled) return;
    if (active.moved) { edit(orbit(active.camera, event.clientX - active.x, event.clientY - active.y)); return; }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    if (!pending) {
      if (!overlay || opacity === 0) { setMessage("请打开参考叠图以选取照片角点。"); return; }
      if (camera.anchors.length === 8) { setMessage("最多可选 8 对角点。"); return; }
      if (x < 0 || x > 1 || y < 0 || y > 1) return;
      change(undefined); setPending({ x, y }); setMessage("");
      return;
    }
    const hits = visible.map(i => ({ i, distance: Math.hypot((points[i]!.x - x) * rect.width, (points[i]!.y - y) * rect.height) }))
      .sort((a, b) => a.distance - b.distance);
    if (!hits.length || hits[0].distance > 12) { setMessage("请点击白模上可见的角点。"); return; }
    const anchorId = "corner-" + hits[0].i;
    if (camera.anchors.some(a => a.anchorId === anchorId)) { setMessage("该白模角点已配对。"); return; }
    edit({ ...camera, anchors: [...camera.anchors, { anchorId, reference: pending, world: corners[hits[0].i] }] });
    setPending(undefined);
  }
  const proposed = preview.result && { camera: preview.result.camera, error: preview.result.error, modelMeters: meters };
  const notice = message || preview.message;

  return <fieldset className="workflow-replication-calibration">
    <legend>角点校准</legend>
    <p>以 Datum 原点为白模的最小角，输入实景外包框尺寸。拖动白模转动视角，依次点照片角点及对应白模角点。</p>
    <fieldset disabled={disabled}><legend>白模与机位</legend>
      <VectorFields label="校准白模尺寸（米，世界 X/Y/Z）" value={meters} change={next => {
        if (!Object.values(next).every(n => n > 0 && n * datum.blocksPerMeter <= 1_000_000)) return;
        setMeters(next); setPending(undefined); edit(initialPose(reference, replicationCalibrationCorners(datum, next)));
      }} />
      <NumberField label="白模垂直视角（度）" min={1} max={179} value={camera.fov}
        change={fov => { if (fov >= 1 && fov <= 179) edit({ ...camera, fov }); }} />
    </fieldset>
    <div className="workflow-review-actions">
      <label><input type="checkbox" checked={overlay} onChange={event => setOverlay(event.target.checked)} /> 参考叠图</label>
      <label>参考图不透明度 {opacity}% <input aria-label="参考图不透明度" type="range" min={0} max={80}
        value={opacity} onChange={event => setOpacity(Number(event.target.value))} /></label>
    </div>
    <svg className="workflow-calibration-scene" role="img" aria-label="可旋转的校准白模与参考照片"
      viewBox={`0 0 ${frame.width} ${frame.height}`} style={{ aspectRatio: frame.width / frame.height, maxWidth: `${55 * frame.width / frame.height}vh` }}
      onPointerDown={event => {
        if (disabled || event.button !== 0 || drag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, camera, moved: false };
      }} onPointerMove={event => {
        const active = drag.current;
        if (disabled || !active || event.pointerId !== active.id) return;
        const dx = event.clientX - active.x, dy = event.clientY - active.y;
        if (Math.hypot(dx, dy) > 3) active.moved = true;
        if (active.moved) {
          setCamera(orbit(active.camera, dx, dy));
          setPreview({}); setMessage(""); change(undefined);
        }
      }} onPointerUp={pointerUp} onLostPointerCapture={() => { drag.current = undefined; }}>
      {visibleFaces.map(({ indices, color }) => <polygon key={indices.join(",")} fill={color}
        points={indices.map(i => `${points[i]!.x * frame.width},${points[i]!.y * frame.height}`).join(" ")} />)}
      {overlay && <image href={`data:${photo.mimeType};base64,${photo.base64}`} x={-frame.x} y={-frame.y}
        width={reference.width} height={reference.height} opacity={opacity / 100} />}
      {visible.map(i => <circle key={i} className="workflow-model-corner" data-world-corner={i}
        cx={points[i]!.x * frame.width} cy={points[i]!.y * frame.height} r={frame.width * 0.008} />)}
      {[...camera.anchors.map(a => a.reference), ...(pending ? [pending] : [])].map((p, i) =>
        <g key={i} aria-label={`照片角点 ${i + 1}`}>
          <circle className="workflow-photo-corner" cx={p.x * frame.width} cy={p.y * frame.height} r={frame.width * 0.012} />
          <text className="workflow-photo-label" x={Math.min(0.96, p.x + 0.017) * frame.width}
            y={Math.max(0.035 * frame.width, p.y * frame.height - 0.008 * frame.width)}
            fontSize={frame.width * 0.035}>{i + 1}</text>
        </g>)}
    </svg>
    <p role="status">{disabled ? "只读预览" : pending ? "请点对应的白模角点" : "请点照片角点"} · 已配对 {camera.anchors.length}/8</p>
    <div className="workflow-review-actions">
      <button type="button" disabled={disabled || !pending && !camera.anchors.length} onClick={() => {
        if (pending) setPending(undefined);
        else edit({ ...camera, anchors: camera.anchors.slice(0, -1) });
      }}>撤销上一点</button>
      <button type="button" disabled={disabled || !!pending || !proposed} onClick={() => {
        if (proposed) { setCamera(proposed.camera); change(proposed); }
      }}>采用机位草案</button>
      {lock && <button className="workflow-primary" type="button" disabled={disabled || !!pending || !proposed}
        onClick={() => proposed && lock(proposed)}>应用机位并批准参考</button>}
    </div>
    <CalibrationError error={preview.error ?? calibration?.error} />
    {notice && <p role="alert">{notice}</p>}
  </fieldset>;
}

function CalibrationError({ error }: { error?: ReplicationPixelError }) {
  if (!error) return null;
  return <div aria-label="校准重投影误差">
    <p>平均 {error.meanPixels.toFixed(2)} px · 最大 {error.maxPixels.toFixed(2)} px</p>
    <ul>{error.points.map((p, i) => <li key={p.anchorId}>点 {i + 1} · {p.pixels.toFixed(2)} px</li>)}</ul>
  </div>;
}
