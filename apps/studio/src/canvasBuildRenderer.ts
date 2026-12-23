import { Box2, OrthographicCamera, Vector2, Vector3, type Fog, type LineBasicMaterial, type LineSegments, type PerspectiveCamera } from "three";
import {
  isOwnerInsideClip, scenePageCoordsFromKey, scenePagePosition,
  type AtlasLayout, type Batch, type ClipBounds, type MeshResult,
} from "../../../packages/core/src/renderProtocol.ts";
import type { Size } from "./scene.ts";

export const groundLevel = -0.025;
const axes = ["x", "y", "z"] as const;
type Lighting = { background: string; ground: string; shade: number };

type ScreenPoint = { x: number; y: number; depth: number };
type Project = (x: number, y: number, z: number) => ScreenPoint | null;
type CanvasTile = { tileX: number; tileY: number; spriteSize: number };
type CanvasFace = CanvasTile & {
  points: ScreenPoint[]; pixels: Vector2[]; shade: number; depth: number; transparent: boolean; multisample: boolean;
};
type CanvasRenderMetrics = { drawCalls: number };
type CanvasGeometrySource = { capture: boolean; size: Size; meshes: Iterable<MeshResult>; layout: AtlasLayout; bounds: ClipBounds | null };

export class CanvasBuildRenderer {
  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly shadedTiles = new Map<string, HTMLCanvasElement>();
  private width = 0;
  private height = 0;
  private ratio = 1;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext("2d", { alpha: false });
  }

  get available() { return Boolean(this.ctx); }

  resize(width: number, height: number, ratio: number) {
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    this.canvas.width = Math.round(width * ratio);
    this.canvas.height = Math.round(height * ratio);
  }

  resetAtlases() { this.shadedTiles.clear(); }

  draw(camera: PerspectiveCamera | OrthographicCamera, geometry: CanvasGeometrySource, atlas: HTMLCanvasElement, shadow: HTMLCanvasElement | null,
    lines: LineSegments[], grid: LineSegments, colors: Lighting, fog: Fog | null, showGround: boolean,
    shadeInk: string, metrics?: CanvasRenderMetrics) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    ctx.setTransform(this.ratio, 0, 0, this.ratio, 0, 0);
    ctx.fillStyle = colors.background;
    ctx.fillRect(0, 0, this.width, this.height);
    if (metrics) metrics.drawCalls++;
    const projected = new Vector3();
    const fromCamera = new Vector3();
    const view = new Vector3().setFromMatrixColumn(camera.matrixWorld, 2);
    const project: Project = (x, y, z) => {
      fromCamera.set(x, y, z).sub(camera.position);
      const depth = -fromCamera.dot(view);
      if (depth <= camera.near) return null;
      projected.set(x, y, z).project(camera);
      return { x: this.width * (projected.x + 1) / 2, y: this.height * (1 - projected.y) / 2, depth };
    };
    const { width, length } = geometry.size;
    const ground = [project(0, groundLevel, 0), project(width, groundLevel, 0), project(width, groundLevel, length), project(0, groundLevel, length)];
    if (showGround && camera.position.y > groundLevel && ground.every(isPoint)) {
      polygon(ctx, ground);
      ctx.fillStyle = colors.ground;
      ctx.fill();
      if (metrics) metrics.drawCalls++;
      if (shadow) {
        const shades = [new Vector2(0, 0), new Vector2(shadow.width, 0), new Vector2(shadow.width, shadow.height), new Vector2(0, shadow.height)];
        drawProjectedQuad(ctx, shadow, ground, shades, true, metrics);
      }
    }
    this.drawEdges(grid, project, metrics);
    const faces: CanvasFace[] = [];
    const a = new Vector3();
    const b = new Vector3();
    const c = new Vector3();
    const toward = new Vector3();
    const corners = [0, 1, 2, 3];
    const normal = camera instanceof OrthographicCamera ? view : toward;
    const { bounds: clip, layout: { slots } } = geometry;
    const viewport = new Box2(new Vector2(0, 0), new Vector2(this.width, this.height));
    const faceBounds = new Box2();
    const screen = new Vector2();
    // Reuse one quad of scratch space, expanding repeats only for owners inside the cut.
    const positions = new Float32Array(12);
    const uvs = new Float32Array(8);
    const collect = (batch: Batch) => {
      const transparent = batch.bucket === "transparent";
      const page = scenePageCoordsFromKey(batch.key);
      const origin = scenePagePosition(page, 0);
      for (let q = 0; q < batch.quadCount; q++) {
        const first = 4 * q;
        const meta = batch.layout === "P16" ? batch.b[4 * first + 2] : batch.metaFlags[2 * first];
        const flags = batch.layout === "P16" ? batch.b[4 * first + 3] : batch.metaFlags[2 * first + 1];
        const tile = batch.layout === "P16" ? batch.b[4 * first + 1] : batch.tileColor[2 * first];
        const base = scenePagePosition(page, flags & 4095);
        const width = 1 + (meta >> 8 & 15), height = 1 + (meta >> 12);
        const axis = flags >> 13 & 3;
        const u = axes[axis === 0 ? 1 : 0], v = axes[axis === 2 ? 1 : 2];
        for (let row = 0; row < height; row++) for (let col = 0; col < width; col++) {
          const owner = { ...base };
          owner[u] += col;
          owner[v] += row;
          if (!isOwnerInsideClip(owner, clip)) continue;
          for (const corner of corners) {
            const vertex = first + corner;
            if (batch.layout === "P16") {
              for (let i = 0; i < 3; i++) positions[corner * 3 + i] = origin[axes[i]] + batch.a[vertex * 4 + i] / 2048 - 8;
              uvs[corner * 2] = batch.a[vertex * 4 + 3] / 2048;
              uvs[corner * 2 + 1] = batch.b[vertex * 4] / 2048;
            } else {
              positions.set(batch.xyzuv.subarray(vertex * 5, vertex * 5 + 3), corner * 3);
              uvs.set(batch.xyzuv.subarray(vertex * 5 + 3, vertex * 5 + 5), corner * 2);
            }
            if (width * height > 1) {
              for (const key of [u, v]) {
                const i = corner * 3 + axes.indexOf(key);
                positions[i] = owner[key] + Number(positions[i] > base[key]);
              }
              uvs[corner * 2] /= axis === 0 ? height : width;
              uvs[corner * 2 + 1] /= axis === 0 ? width : height;
            }
          }
          projectFace(tile, (meta & 255) / 255, transparent);
        }
      }
    };
    const projectFace = (tile: number, shade: number, transparent: boolean) => {
      a.set(positions[0], positions[1], positions[2]);
      b.set(positions[3], positions[4], positions[5]).sub(a);
      c.set(positions[9], positions[10], positions[11]).sub(a);
      toward.copy(camera.position).sub(a);
      if (b.cross(c).dot(normal) <= 1e-9) return;
      const points = corners.map(corner => {
        const vertex = corner * 3;
        return project(positions[vertex], positions[vertex + 1], positions[vertex + 2]);
      });
      if (!points.every(isPoint)) return;
      faceBounds.makeEmpty();
      for (const { x, y } of points) faceBounds.expandByPoint(screen.set(x, y));
      if (!viewport.intersectsBox(faceBounds)) return;
      const { x: tileX, y: tileY, width: spriteSize } = slots[tile] ?? slots[0];
      const pixels = corners.map(corner => {
        const i = corner * 2;
        return new Vector2(spriteSize * Math.max(0, Math.min(1, uvs[i])), spriteSize * Math.max(0, Math.min(1, uvs[i + 1])));
      });
      // A minified tile's gutter is subpixel. Composite fractional coverage per
      // layer so stacked faces don't all miss the same background samples.
      const multisample = geometry.capture && Math.fround(quadArea(points) * this.ratio ** 2) >= quadArea(pixels);
      faces.push({ points, pixels, tileX, tileY, spriteSize, shade, transparent, multisample,
        depth: points.reduce((sum, point) => sum + point.depth, 0) / 4 });
    };
    for (const mesh of geometry.meshes) for (const batch of mesh.batches) collect(batch);
    faces.sort((a, b) => b.depth - a.depth || Number(a.transparent) - Number(b.transparent));
    const paint = (sample?: CoverageSample) => {
      for (const face of faces) {
        let haze = 0;
        if (fog) {
          const t = Math.min(1, Math.max(0, (face.depth - fog.near) / (fog.far - fog.near)));
          // Quantize the tint in the Canvas fallback to bound the number of cached atlases.
          haze = Math.round(4 * t * t * (3 - 2 * t)) / 4;
        }
        const shade = face.shade * colors.shade;
        const shaded = shade < 1 || haze > 0;
        const tile = shaded ? this.shadedTile(atlas, face, shade, haze, colors.background, shadeInk) : atlas;
        const { tileX, tileY } = shaded ? shadedTileOrigin : face;
        if (tile) drawProjectedQuad(ctx, tile, face.points, face.pixels, false, metrics, !face.transparent,
          face.spriteSize, tileX, tileY, face.multisample ? sample : undefined);
      }
    };
    if (faces.some(face => face.multisample)) drawMultisampled(ctx, this.ratio, paint);
    else paint();
    for (const line of lines) this.drawEdges(line, project, metrics);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private shadedTile(atlas: HTMLCanvasElement, { tileX, tileY, spriteSize }: CanvasTile, shade: number, haze: number, fogColor: string, shadeInk: string) {
    const key = `${tileX}:${tileY}:${shade}:${haze}`;
    const cached = this.shadedTiles.get(key);
    if (cached) return cached;
    // Give Canvas a tile-local source so its nearest sampling is independent of atlas placement.
    const size = spriteSize + 2;
    const result = document.createElement("canvas");
    result.width = result.height = size;
    const ctx = result.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(atlas, tileX - 1, tileY - 1, size, size, 0, 0, size, size);
    ctx.globalCompositeOperation = "source-atop";
    if (shade < 1) {
      ctx.globalAlpha = 1 - shade ** 0.45;
      ctx.fillStyle = shadeInk;
      ctx.fillRect(0, 0, size, size);
    }
    if (haze) {
      ctx.globalAlpha = haze;
      ctx.fillStyle = fogColor;
      ctx.fillRect(0, 0, size, size);
    }
    if (this.shadedTiles.size >= 512) this.shadedTiles.delete(this.shadedTiles.keys().next().value!);
    this.shadedTiles.set(key, result);
    return result;
  }

  private drawEdges(edges: LineSegments, project: Project, metrics?: CanvasRenderMetrics) {
    if (!this.ctx || !edges.visible) return;
    const ctx = this.ctx;
    const { x, y, z } = edges.position;
    const vertices = edges.geometry.getAttribute("position");
    ctx.beginPath();
    for (let index = 0; index < vertices.count; index += 2) {
      const { x: sx, y: sy, z: sz } = edges.scale;
      const a = project(x + sx * vertices.getX(index), y + sy * vertices.getY(index), z + sz * vertices.getZ(index));
      const b = project(x + sx * vertices.getX(index + 1), y + sy * vertices.getY(index + 1), z + sz * vertices.getZ(index + 1));
      if (!a || !b) continue;
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    ctx.strokeStyle = `#${(edges.material as LineBasicMaterial).color.getHexString()}`;
    ctx.lineWidth = 1.3;
    ctx.stroke();
    if (metrics) metrics.drawCalls++;
  }
}

function isPoint(point: ScreenPoint | null): point is ScreenPoint { return point !== null; }
const shadedTileOrigin = { tileX: 1, tileY: 1 };

function quadArea([a, b, c, d]: readonly { x: number; y: number }[]) {
  return Math.abs((c.x - a.x) * (d.y - b.y) - (c.y - a.y) * (d.x - b.x)) / 2;
}

function polygon(ctx: CanvasRenderingContext2D, points: ScreenPoint[]) {
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) ctx.lineTo(point.x, point.y);
  ctx.closePath();
}

type CoverageSample = { x: number; y: number; ratio: number };

// Native Canvas clips may use analytic coverage or MSAA depending on the backing
// store. Resolve four independent coverage samples for reproducible readback.
// Keep the texture transform at pixel centers and blend each layer before resolving.
function drawMultisampled(ctx: CanvasRenderingContext2D, ratio: number, paint: (sample: CoverageSample) => void) {
  const { width, height } = ctx.canvas;
  const base = ctx.getImageData(0, 0, width, height);
  const sum = new Uint16Array(base.data.length);
  const offsets = [[3, 1], [7, 3], [1, 5], [5, 7]];
  for (const [index, [x, y]] of offsets.entries()) {
    if (index) ctx.putImageData(base, 0, 0);
    paint({ x: x / 8, y: y / 8, ratio });
    const { data } = ctx.getImageData(0, 0, width, height);
    for (let i = 0; i < data.length; i++) sum[i] += data[i];
  }
  for (let i = 0; i < sum.length; i++) base.data[i] = (sum[i] + 2) >> 2;
  ctx.putImageData(base, 0, 0);
}

// Snap to the rasterizer's 1/16-pixel grid and use half-open spans. Each sample
// on a shared diagonal belongs to exactly one triangle, including on glass.
function coveragePath(ctx: CanvasRenderingContext2D, points: ScreenPoint[], sample: CoverageSample) {
  const snap = (v: number) => Math.round(v * sample.ratio * 16) / 16;
  const [a, b, c] = points.map(p => ({ x: snap(p.x), y: snap(p.y) })).sort((p, q) => p.y - q.y);
  const edge = (p: typeof a, q: typeof a, y: number) =>
    Math.ceil(p.x + (q.x - p.x) * (y - p.y) / (q.y - p.y) - sample.x);
  const end = Math.min(ctx.canvas.height, Math.ceil(c.y - sample.y));
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.beginPath();
  for (let row = Math.max(0, Math.ceil(a.y - sample.y)); row < end; row++) {
    const y = row + sample.y;
    const x0 = edge(a, c, y);
    const x1 = y < b.y ? edge(a, b, y) : edge(b, c, y);
    const left = Math.max(0, Math.min(x0, x1));
    const right = Math.min(ctx.canvas.width, Math.max(x0, x1));
    if (right > left) ctx.rect(left, row, right - left, 1);
  }
  ctx.setTransform(sample.ratio, 0, 0, sample.ratio, 0, 0);
}

function drawProjectedQuad(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, points: ScreenPoint[], pixels: Vector2[], smooth: boolean,
  metrics?: CanvasRenderMetrics, overlap = !smooth, spriteSize?: number, tileX = 0, tileY = 0, sample?: CoverageSample) {
  // A collapsed UV span samples a single texel column or row. Canvas needs a nonzero area.
  const flatX = pixels.every(pixel => Math.abs(pixel.x - pixels[0].x) < 1e-6);
  const flatY = pixels.every(pixel => Math.abs(pixel.y - pixels[0].y) < 1e-6);
  if (flatX || flatY) {
    const x = Math.floor(pixels[0].x) + 0.25;
    const y = Math.floor(pixels[0].y) + 0.25;
    const xAcross = flatY || Math.abs(pixels[1].y - pixels[0].y) < 1e-6;
    const yAcross = !flatX && Math.abs(pixels[1].x - pixels[0].x) < 1e-6;
    pixels.forEach((pixel, i) => {
      const across = i === 1 || i === 2;
      if (flatX) pixel.x = x + 0.5 * Number(xAcross ? across : i >= 2);
      if (flatY) pixel.y = y + 0.5 * Number(yAcross ? across : i >= 2);
    });
  }
  drawTriangle(ctx, source, [points[0], points[1], points[2]], [pixels[0], pixels[1], pixels[2]], smooth, metrics, overlap, spriteSize, tileX, tileY, sample);
  drawTriangle(ctx, source, [points[0], points[2], points[3]], [pixels[0], pixels[2], pixels[3]], smooth, metrics, overlap, spriteSize, tileX, tileY, sample);
}

function drawTriangle(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, points: ScreenPoint[], pixels: Vector2[], smooth: boolean,
  metrics: CanvasRenderMetrics | undefined, overlap: boolean, spriteSize: number | undefined, tileX: number, tileY: number, sample?: CoverageSample) {
  const [p0, p1, p2] = points;
  const [uv0, uv1, uv2] = pixels;
  const du1 = uv1.x - uv0.x;
  const dv1 = uv1.y - uv0.y;
  const du2 = uv2.x - uv0.x;
  const dv2 = uv2.y - uv0.y;
  const determinant = du1 * dv2 - du2 * dv1;
  if (Math.abs(determinant) < 1e-6) return;
  const dx1 = p1.x - p0.x;
  const dx2 = p2.x - p0.x;
  const dy1 = p1.y - p0.y;
  const dy2 = p2.y - p0.y;
  const a = (dx1 * dv2 - dx2 * dv1) / determinant;
  const c = (dx2 * du1 - dx1 * du2) / determinant;
  const b = (dy1 * dv2 - dy2 * dv1) / determinant;
  const d = (dy2 * du1 - dy1 * du2) / determinant;
  // Restrict sampling to the tile and its own one-texel gutter, even on rotated UV edges.
  const gutter = spriteSize === undefined ? 0 : 1;
  const minimum = -gutter;
  const sx = Math.max(minimum, Math.floor(Math.min(uv0.x, uv1.x, uv2.x) - 1));
  const sy = Math.max(minimum, Math.floor(Math.min(uv0.y, uv1.y, uv2.y) - 1));
  const tile = spriteSize === undefined ? source : { width: spriteSize + gutter, height: spriteSize + gutter };
  const sw = Math.min(tile.width, Math.ceil(Math.max(uv0.x, uv1.x, uv2.x) + 1)) - sx;
  const sh = Math.min(tile.height, Math.ceil(Math.max(uv0.y, uv1.y, uv2.y) + 1)) - sy;
  if (sw <= 0 || sh <= 0) return;
  ctx.save();
  // Overlap the antialiased edges by a fraction of a pixel to keep adjoining faces seamless.
  const centerX = (p0.x + p1.x + p2.x) / 3;
  const centerY = (p0.y + p1.y + p2.y) / 3;
  const clip = overlap ? points.map((point) => {
    const dx = point.x - centerX;
    const dy = point.y - centerY;
    const overlap = 0.85 / Math.max(0.1, Math.hypot(dx, dy));
    return { ...point, x: point.x + dx * overlap, y: point.y + dy * overlap };
  }) : points;
  if (sample) coveragePath(ctx, clip, sample);
  else polygon(ctx, clip);
  ctx.clip();
  ctx.transform(a, b, c, d, p0.x - a * (uv0.x - sx) - c * (uv0.y - sy), p0.y - b * (uv0.x - sx) - d * (uv0.y - sy));
  ctx.imageSmoothingEnabled = smooth;
  ctx.drawImage(source, tileX + sx, tileY + sy, sw, sh, 0, 0, sw, sh);
  if (metrics) metrics.drawCalls++;
  ctx.restore();
}
