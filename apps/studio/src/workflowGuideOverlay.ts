import { Matrix4, Vector4, type Camera } from "three";
import { axes, boxCorners, boxEdges, boxFaces, cellFaceBounds } from "../../../packages/core/src/workflowGeometry.ts";
import type { PartBox } from "../../../packages/core/src/parts.ts";

export type WorkflowOverlayItem = {
  id: string;
  label: string;
  kind: "guide" | "pending" | "candidate" | "permit" | "shell-conflict";
  boxes: readonly PartBox[];
};

export type WalkOverlay = {
  plane?: { y: number; width: number; length: number };
  flags: readonly { entry: boolean; label: string; x: number; y: number; z: number }[];
};

type Segment = { id: string; x: number; y: number; endX: number; endY: number; z: number; endZ: number };
const styles = {
  guide: { color: "#146d8d", dash: [] }, pending: { color: "#4c3aa4", dash: [6, 3] },
  candidate: { color: "#13825f", dash: [4, 2] }, permit: { color: "#a45313", dash: [2, 3] },
  "shell-conflict": { color: "#925006", dash: [] },
};

function screenPoint(p: Vector4, width: number, height: number) {
  return { x: (p.x / p.w + 1) * width / 2, y: (1 - p.y / p.w) * height / 2 };
}

// Outward winding. Keep front faces in one path so overlapping cells retain the
// same translucent fill. Clip at the near plane before dividing by w.
function addCellFaces(path: Path2D, corners: Vector4[], width: number, height: number) {
  for (const face of boxFaces) {
    const vertices: Vector4[] = [];
    let a = corners[face[3]];
    for (const index of face) {
      const b = corners[index], from = a.w + a.z, to = b.w + b.z;
      if ((from < 0) !== (to < 0)) vertices.push(a.clone().lerp(b, from / (from - to)));
      if (to >= 0) vertices.push(b);
      a = b;
    }
    if (vertices.length < 3) continue;
    const points = vertices.map(p => screenPoint(p, width, height));
    const [p, q, r] = points;
    if ((q.x - p.x) * (r.y - p.y) >= (q.y - p.y) * (r.x - p.x)) continue;
    path.moveTo(p.x, p.y);
    for (const point of points.slice(1)) path.lineTo(point.x, point.y);
    path.closePath();
  }
}

// Clip the original 3D edge before perspective division, including edges that cross the near plane.
function projectEdge(a: Vector4, b: Vector4, width: number, height: number, id: string): Segment | undefined {
  let first = 0;
  let last = 1;
  for (const axis of axes) for (const sign of [-1, 1]) {
    const from = a.w + sign * a[axis], to = b.w + sign * b[axis];
    if (from < 0) {
      if (to < 0) return;
      first = Math.max(first, from / (from - to));
    } else if (to < 0) last = Math.min(last, from / (from - to));
  }
  if (last < first) return;
  const p = a.clone().lerp(b, first), q = a.clone().lerp(b, last);
  const from = screenPoint(p, width, height), to = screenPoint(q, width, height);
  return { id, ...from, endX: to.x, endY: to.y, z: p.z / p.w, endZ: q.z / q.w };
}

export class WorkflowGuideOverlay {
  private readonly matrix = new Matrix4();
  private readonly projected = new Matrix4();
  private segments: Segment[] = [];
  private surfaces = new Map<string, Path2D>();
  private painted = false;

  constructor(private readonly canvas: HTMLCanvasElement, private readonly items: readonly WorkflowOverlayItem[], private readonly selected?: string, private readonly walk?: WalkOverlay) {}

  draw(camera: Camera, width: number, height: number) {
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const pixelsWide = Math.ceil(width * ratio), pixelsHigh = Math.ceil(height * ratio);
    const canvas = this.canvas;
    this.projected.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    if (this.painted && canvas.width === pixelsWide && canvas.height === pixelsHigh && this.matrix.equals(this.projected)) return;
    this.painted = true;
    this.matrix.copy(this.projected);
    canvas.width = pixelsWide;
    canvas.height = pixelsHigh;
    this.segments = [];
    this.surfaces.clear();
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(ratio, ratio);
    if (this.walk) this.drawWalk(ctx, width, height, this.walk);
    const ordered = [...this.items.filter(item => item.id !== this.selected), ...this.items.filter(item => item.id === this.selected)];
    for (const { id, kind, boxes } of ordered) {
      const { color, dash } = styles[kind];
      const fill = kind === "shell-conflict" ? new Path2D() : undefined;
      ctx.beginPath();
      for (const box of boxes) {
        const corners = boxCorners(cellFaceBounds(box)).map(({ x, y, z }) => new Vector4(x, y, z, 1).applyMatrix4(this.matrix));
        if (fill) addCellFaces(fill, corners, width, height);
        for (const [a, b] of boxEdges) {
          const segment = projectEdge(corners[a], corners[b], width, height, id);
          if (!segment) continue;
          this.segments.push(segment);
          ctx.moveTo(segment.x, segment.y);
          ctx.lineTo(segment.endX, segment.endY);
        }
      }
      if (fill) {
        ctx.fillStyle = "rgba(245, 158, 11, 0.55)";
        ctx.fill(fill);
        this.surfaces.set(id, fill);
      }
      ctx.setLineDash(dash);
      ctx.strokeStyle = "#ffffffd9";
      ctx.lineWidth = id === this.selected ? 5 : 3.25;
      ctx.stroke();
      ctx.strokeStyle = color;
      ctx.lineWidth = id === this.selected ? 3 : 1.5;
      ctx.stroke();
    }
  }

  private drawWalk(ctx: CanvasRenderingContext2D, width: number, height: number, { plane, flags }: WalkOverlay) {
    const project = (x: number, y: number, z: number) => new Vector4(x, y, z, 1).applyMatrix4(this.matrix);
    if (plane) {
      const line = (x: number, z: number, endX: number, endZ: number) => {
        const edge = projectEdge(project(x, plane.y, z), project(endX, plane.y, endZ), width, height, "");
        if (edge) { ctx.moveTo(edge.x, edge.y); ctx.lineTo(edge.endX, edge.endY); }
      };
      ctx.beginPath();
      const step = Math.max(1, Math.ceil(Math.max(plane.width, plane.length) / 100));
      for (let x = 0; x < plane.width; x += step) line(x, 0, x, plane.length);
      for (let z = 0; z < plane.length; z += step) line(0, z, plane.width, z);
      line(plane.width, 0, plane.width, plane.length);
      line(0, plane.length, plane.width, plane.length);
      ctx.strokeStyle = "#14735c80";
      ctx.stroke();
    }
    ctx.font = "600 13px system-ui";
    for (const flag of flags) {
      const at = project(flag.x + .5, flag.y, flag.z + .5);
      if (at.w <= 0 || Math.abs(at.z) > at.w) continue;
      const { x, y } = screenPoint(at, width, height);
      ctx.fillStyle = flag.entry ? "#075c49" : "#923d12";
      ctx.fillRect(x - 1, y - 28, 2, 28);
      ctx.fillRect(x, y - 30, ctx.measureText(flag.label).width + 10, 18);
      ctx.fillStyle = "#fff";
      ctx.fillText(flag.label, x + 5, y - 17);
    }
  }

  hits(x: number, y: number, tolerance: number) {
    const hits = new Map<string, { distance: number; depth: number }>();
    for (const segment of this.segments) {
      const dx = segment.endX - segment.x, dy = segment.endY - segment.y;
      const fraction = Math.max(0, Math.min(1, ((x - segment.x) * dx + (y - segment.y) * dy) / (dx * dx + dy * dy || 1)));
      const distance = Math.hypot(segment.x + fraction * dx - x, segment.y + fraction * dy - y);
      if (distance > tolerance) continue;
      const depth = segment.z + fraction * (segment.endZ - segment.z);
      const previous = hits.get(segment.id);
      if (!previous || distance < previous.distance || distance === previous.distance && depth < previous.depth) {
        hits.set(segment.id, { distance, depth });
      }
    }
    const ids = [...hits].sort(([a, first], [b, second]) => Math.round(first.distance) - Math.round(second.distance) || first.depth - second.depth || a.localeCompare(b))
      .map(([id]) => id);
    if (this.surfaces.size) {
      const ctx = this.canvas.getContext("2d")!;
      const ratio = ctx.getTransform().a;
      for (const [id, path] of this.surfaces) {
        if (!hits.has(id) && ctx.isPointInPath(path, x * ratio, y * ratio)) ids.push(id);
      }
    }
    return ids;
  }
}
