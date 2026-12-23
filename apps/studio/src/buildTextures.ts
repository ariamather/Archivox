import { CanvasTexture, DataTexture, FloatType, NearestFilter, RGBAFormat, SRGBColorSpace } from "three";
import {
  appendAtlasTiles, createAtlasLayout, resizeAtlasSlots, type AtlasLayout, type AtlasSlot,
} from "../../../packages/core/src/renderProtocol.ts";
import type { VoxelTileSpec } from "./voxelFaces.ts";
import { blockFaceColor } from "./blockColors";

const patternSize = 16;
const maxSpriteSize = 32;
const missingTile = { kind: "procedural", id: "voxelstudio:missing", variant: "side" } as const;

type RGB = [number, number, number];

function noise(seed: number, x: number, y: number) {
  let value = Math.imul(seed + x, 0x9e3779b1) ^ Math.imul(y + 1, 0x85ebca6b);
  value ^= value >>> 15;
  return ((Math.imul(value, 0xc2b2ae35) >>> 0) % 256) / 255;
}

function hash(name: string) {
  let seed = 0;
  for (const character of name) seed = Math.imul(seed, 31) + character.charCodeAt(0);
  return seed;
}

function adjust(base: RGB, delta: number): RGB {
  return base.map((channel) => Math.max(0, Math.min(255, channel + delta))) as RGB;
}

function rgb(hex: string): RGB {
  const value = Number.parseInt(hex.slice(1), 16);
  return [value >> 16, (value >> 8) & 255, value & 255];
}

const dirt = rgb(blockFaceColor("dirt"));
const soils = new Set(["grass_block", "dirt", "podzol", "coarse_dirt"]);
const grass = rgb(blockFaceColor("grass_block", "top"));

// Diagonal highlights in the 16 × 16 glass sprite, addressed by raster index.
const glassGlints = new Set([[2, 5], [3, 4], [4, 3], [5, 2], [3, 6], [4, 5], [11, 14], [12, 13]]
  .map(([x, y]) => y * patternSize + x));

function pattern(id: string, face: string, base: RGB, x: number, y: number, seed: number): [number, number, number, number] {
  const grain = Math.floor(noise(seed, x, y) * 18 - 9);
  let color = adjust(base, grain);
  let alpha = 255;

  const borderX = x === 0 || x === 15;
  const border = borderX || y === 0 || y === 15;
  if (face === "lantern-metal") {
    color = adjust([72, 77, 84], grain * 1.4 + (y === 1 ? 16 : 0));
  } else if (face === "lantern-light") {
    const frame = x < 2 || x > 13 || y < 2 || y > 13;
    const glow: RGB = id === "soul_lantern" ? [95, 215, 221] : [255, 172 + Math.max(0, 35 - Math.abs(x - 7) * 7), 64];
    color = adjust(frame ? [78, 78, 76] : glow, grain);
  } else if (face.startsWith("redstone-lamp-")) {
    const lit = face === "redstone-lamp-lit";
    const frame = border || (x + (y >> 2) * 3) % 7 === 0 || y % 5 === 0;
    const glow: RGB = frame ? [155, 95, 33] : [255, 203, 116];
    const dark: RGB = frame ? [66, 39, 24] : [119, 73, 39];
    color = adjust(lit ? glow : dark, grain * 1.5 + noise(seed, x >> 2, y >> 2) * 24 - 12);
  } else if (face.startsWith("redstone-wire-")) {
    const power = Number(face.slice("redstone-wire-".length));
    color = adjust([105 + power * 10, power * 3, power], grain * 1.3);
  } else if (id.includes("glass") || id === "ice") {
    const framed = !id.includes("pane") || borderX;
    const glint = glassGlints.has(y * patternSize + x);
    color = adjust(base, grain * 0.5 + (glint ? 12 : 0));
    const stained = id.includes("stained_glass") || id === "tinted_glass";
    alpha = framed && border || glint ? 235 : stained || id === "ice" ? 102 : 0;
  } else if (id.includes("leaves")) {
    color = adjust(base, grain * 3 + noise(seed, x >> 1, y >> 1) * 24 - 12);
    alpha = noise(seed + 1, x, y) < 0.17 ? 0 : 255;
  } else if (soils.has(id)) {
    const green = id === "grass_block" && (face === "top" || face === "side" && y < 3 + noise(seed, x, 0) * 3);
    const soil = id === "grass_block" ? (green ? grass : dirt) : base;
    color = adjust(soil, grain * 2 + noise(seed, x >> 1, y >> 1) * 13 - 6);
  } else if (/(?:_log|_wood|_stem|_hyphae|bamboo_block)$/.test(id)) {
    if (face === "end") {
      const radius = Math.max(Math.abs(x - 7.5), Math.abs(y - 7.5));
      const ring = Math.floor(radius + noise(seed, x >> 2, y >> 2) * 0.8) % 3;
      color = adjust(base, radius > 6.5 ? grain - 14 : grain + ring * 9 - 5);
    } else {
      color = adjust(base, grain * 0.5 + noise(seed, x, 0) * 39 - 18 + ((y + x * 3) % 13 < 3 ? -9 : 0));
    }
  } else if (id.endsWith("_planks") || face === "wood" && /_(?:stairs|slab)$/.test(id)) {
    const row = y >> 2;
    const seam = (x + (row % 2 ? 8 : 0)) % 16;
    const plank = noise(seed, 0, row) * 19 - 9;
    const streak = noise(seed, x >> 2, y) * 14 - 7;
    color = adjust(base, plank + streak + grain + (y % 4 === 0 || seam === 0 ? -25 : y % 4 === 1 ? 7 : 0));
  } else if (id.includes("brick")) {
    const row = y >> 2;
    const column = (x + (row % 2 ? 4 : 0)) % 16;
    const mortar = y % 4 === 0 || column % 8 === 0;
    const variation = noise(seed, column >> 3, row) * 31 - 15;
    color = adjust(base, mortar ? (id === "bricks" ? 26 : -19) + grain : variation + grain + (y % 4 === 1 ? 8 : 0));
  } else if (id.includes("cobblestone")) {
    const row = y >> 2;
    const column = (x + (row % 2 ? 2 : 0) + (y % 4 === 3 ? 1 : 0)) % 16;
    const mortar = (column % 4 === 0 || y % 4 === 0) && noise(seed, x, y) > 0.19;
    const variation = noise(seed, column >> 2, row) * 36 - 16;
    color = adjust(base, mortar ? -26 + grain : grain + variation);
  } else if (id === "water") {
    color = adjust(base, grain + (x + y * 4) % 11 - 5);
  } else if (id === "sand" || id === "sandstone") {
    color = adjust(base, grain * 1.5 - (id === "sandstone" && y % 7 === 0 ? 13 : 0));
  }
  return [...color, alpha];
}

type TextureImage = HTMLImageElement | ImageBitmap;

function closeTexture(image?: TextureImage) {
  if (image && "close" in image) image.close();
}

async function decodeTexture(bytes: Uint8Array): Promise<TextureImage> {
  const png = new Blob([new Uint8Array(bytes)], { type: "image/png" });
  if (typeof createImageBitmap === "function") {
    try { return await createImageBitmap(png); } catch { /* Try the webview's image decoder. */ }
  }
  const url = URL.createObjectURL(png);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function drawProcedural(context: CanvasRenderingContext2D, id: string, face: string, pixelSize: number, left: number, top: number) {
  const name = id.includes(":") && !id.startsWith("minecraft:") ? "" : id.replace(/^minecraft:/, "");
  const variant = name.replace(/_stairs$|_slab$/, "");
  const wood = /^(oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|bamboo|crimson|warped|pale_oak)$/;
  const woodface = wood.test(variant) && /_stairs$|_slab$/.test(name);
  const base = rgb(blockFaceColor(id, face));
  const tileSize = pixelSize + 2;
  const image = context.createImageData(tileSize, tileSize);
  const seed = hash(woodface ? variant : id);
  const surface = woodface ? "wood" : face;
  for (let row = 0; row < tileSize; row++) {
    for (let column = 0; column < tileSize; column++) {
      const x = Math.max(0, Math.min(patternSize - 1, Math.floor((column - 1) * patternSize / pixelSize)));
      const y = Math.max(0, Math.min(patternSize - 1, Math.floor((row - 1) * patternSize / pixelSize)));
      image.data.set(pattern(name, surface, base, x, y, seed), (row * tileSize + column) * 4);
    }
  }
  context.putImageData(image, left, top);
}

function atlasTexture(canvas: HTMLCanvasElement) {
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.magFilter = texture.minFilter = NearestFilter;
  texture.generateMipmaps = false;
  return texture;
}

function drawModel(context: CanvasRenderingContext2D, image: TextureImage, tint: number,
  x: number, y: number, pixelSize: number) {
  const tileSize = pixelSize + 2;
  // Animated block textures stack square frames vertically. The atlas uses frame zero.
  const { width, height } = "naturalWidth" in image ? { width: image.naturalWidth, height: image.naturalHeight } : image;
  context.clearRect(x, y, tileSize, tileSize);
  context.imageSmoothingEnabled = false;
  const spans = (size: number) => [[0, 1, 0, 1], [0, size, 1, pixelSize], [size - 1, 1, pixelSize + 1, 1]];
  for (const [sx, sw, dx, dw] of spans(width)) for (const [sy, sh, dy, dh] of spans(Math.min(width, height))) {
    context.drawImage(image, sx, sy, sw, sh, x + dx, y + dy, dw, dh);
  }
  if (tint === 0xffffff) return;
  const tile = context.getImageData(x, y, tileSize, tileSize);
  const factors = [tint >> 16, (tint >> 8) & 255, tint & 255];
  for (let i = 0; i < tile.data.length; i += 4) {
    for (let c = 0; c < 3; c++) tile.data[i + c] *= factors[c] / 255;
  }
  context.putImageData(tile, x, y);
}

// PNG's fixed signature, followed by the length and type of the IHDR chunk.
const pngHeader = [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82];
function needsLargerSprite(bytes: Uint8Array, spriteSize: number) {
  if (spriteSize >= maxSpriteSize || bytes.length < 24 || !pngHeader.every((value, i) => bytes[i] === value)) return false;
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return header.getInt32(16) > spriteSize && header.getInt32(20) > 0;
}

type LogicalTile = {
  key: string;
  spec: VoxelTileSpec;
  image?: TextureImage;
};

class LogicalAtlas {
  readonly canvas = document.createElement("canvas");
  readonly pending = new Map<number, Promise<void>>();
  private readonly context = this.canvas.getContext("2d");
  private readonly entries: LogicalTile[] = [];
  private readonly ids = new Map<string, number>();
  private readonly modelKeys = new WeakMap<Uint8Array, number>();
  private nextModelKey = 0;
  private pixelSize = patternSize;
  private overflowed = false;
  private generation = 0;
  private layout: AtlasLayout;
  texture = atlasTexture(this.canvas);
  lookup: DataTexture;

  constructor(private readonly onLoad: () => void, private maxSize: number) {
    const side = Math.min(32, Math.floor(maxSize / (patternSize + 2)));
    this.layout = createAtlasLayout(patternSize + 2, side);
    this.lookup = this.createLookup();
    this.add(missingTile);
    this.flush();
  }

  get isOverflowed() { return this.overflowed; }

  setMaxSize(maxSize: number) {
    // Materialize every ID admitted under the old limit before a context restore lowers it.
    if (maxSize < this.maxSize) this.flush();
    this.maxSize = maxSize;
  }

  private fits(count: number, spriteSize: number) {
    const slotSize = spriteSize + 2;
    let side = this.lookupSide;
    while (side * side < count) side *= 2;
    return side * slotSize <= this.maxSize;
  }

  add(spec: VoxelTileSpec): number {
    let key: string;
    if (spec.kind === "procedural") {
      key = spec.id === missingTile.id ? missingTile.id : JSON.stringify([spec.id, spec.variant]);
    } else {
      const tint = spec.tint & 0xffffff;
      let resource = this.modelKeys.get(spec.texture);
      if (resource === undefined) {
        resource = ++this.nextModelKey;
        this.modelKeys.set(spec.texture, resource);
      }
      key = JSON.stringify([resource, tint]);
      spec = { ...spec, tint };
    }
    const cached = this.ids.get(key);
    if (cached !== undefined) return cached;
    const id = this.entries.length;
    if (id > 0 && !this.fits(id + 1, this.pixelSize)) {
      this.overflowed = true;
      return 0;
    }
    const entry = { key, spec };
    this.ids.set(key, id);
    this.entries.push(entry);
    if (spec.kind === "model") {
      if (needsLargerSprite(spec.texture, this.pixelSize) && this.fits(this.entries.length, maxSpriteSize)) this.pixelSize = maxSpriteSize;
      this.decode(id, entry, spec.texture);
    }
    return id;
  }

  // Allocate IDs immediately and batch immutable Core layout updates for the next consumer.
  flush(): AtlasLayout {
    const previous = this.layout;
    if (previous.slots.length === this.entries.length && previous.slotSize === this.pixelSize + 2) return previous;
    const expanded = appendAtlasTiles(previous, this.entries.slice(previous.slots.length).map(tile => tile.key));
    const nextLayout = resizeAtlasSlots(expanded, this.pixelSize + 2);
    if (Math.max(nextLayout.textureWidth, nextLayout.textureHeight) > this.maxSize) {
      this.overflowed = true;
      return previous;
    }
    this.layout = nextLayout;
    const relocated = this.canvas.width !== this.layout.textureWidth || this.canvas.height !== this.layout.textureHeight;
    if (relocated) {
      this.canvas.width = this.layout.textureWidth;
      this.canvas.height = this.layout.textureHeight;
      this.texture.dispose();
      this.texture = atlasTexture(this.canvas);
    }
    const resizedLookup = this.lookup.image.width !== this.lookupSide;
    if (resizedLookup) {
      this.lookup.dispose();
      this.lookup = this.createLookup();
    }
    const data = this.lookup.image.data as Float32Array;
    for (let id = relocated ? 0 : previous.slots.length; id < this.entries.length; id++) {
      const slot = this.layout.slots[id];
      this.draw(this.entries[id], slot);
      data.set([slot.u0, slot.v0, slot.u1, slot.v1], id * 4);
    }
    this.texture.needsUpdate = true;
    this.lookup.needsUpdate = true;
    return this.layout;
  }

  private get lookupSide() { return this.layout.textureWidth / this.layout.slotSize; }

  private createLookup() {
    const side = this.lookupSide;
    return new DataTexture(new Float32Array(side * side * 4), side, side, RGBAFormat, FloatType);
  }

  private draw({ spec, image }: LogicalTile, { x, y, width }: AtlasSlot) {
    if (!this.context) return;
    if (image && spec.kind === "model") drawModel(this.context, image, spec.tint, x - 1, y - 1, width);
    else drawProcedural(this.context, spec.id, spec.variant, width, x - 1, y - 1);
  }

  private decode(id: number, entry: LogicalTile, bytes: Uint8Array) {
    const generation = this.generation;
    const task = decodeTexture(bytes).then(image => {
      if (generation !== this.generation) {
        closeTexture(image);
        return;
      }
      entry.image = image;
      const slot = this.flush().slots[id];
      this.draw(entry, slot);
      this.texture.needsUpdate = true;
    }).catch(() => {
      // The procedural fallback remains available for an unreadable resource.
    }).finally(() => {
      if (generation !== this.generation) return;
      this.pending.delete(id);
      this.onLoad();
    });
    this.pending.set(id, task);
  }

  dispose() {
    this.generation++;
    this.pending.clear();
    for (const { image } of this.entries) closeTexture(image);
    this.entries.length = 0;
    this.ids.clear();
    this.texture.dispose();
    this.lookup.dispose();
  }
}

export class BuildTextures {
  private maxLogicalSize = 8192;
  private logical?: LogicalAtlas;

  constructor(private readonly onLoad: () => void = () => {}) {}

  private get logicalAtlas() { return this.logical ??= new LogicalAtlas(this.onLoad, this.maxLogicalSize); }

  setMaxLogicalSize(maxSize: number) {
    if (!Number.isFinite(maxSize) || maxSize < patternSize + 2) throw new RangeError("Atlas must fit at least one sprite");
    this.maxLogicalSize = maxSize;
    this.logical?.setMaxSize(maxSize);
  }

  resetLogical() {
    if (!this.logical) return;
    this.logical.dispose();
    this.logical = undefined;
  }

  markLogicalNeedsUpdate() {
    if (!this.logical) return;
    this.logical.texture.needsUpdate = true;
    this.logical.lookup.needsUpdate = true;
  }

  get logicalOverflowed() { return this.logical?.isOverflowed ?? false; }

  /** IDs remain stable until resetLogical() even when the canvas or its sprite size grows. */
  resolveLogicalTile(spec: VoxelTileSpec) { return this.logicalAtlas.add(spec); }
  logicalAtlasSnapshot() {
    const atlas = this.logicalAtlas;
    const layout = atlas.flush();
    return { layout, texture: atlas.texture, lookup: atlas.lookup };
  }
  /** Base-level RGBA8 atlas and RGBA32F lookup, separate from mesh residency. */
  get logicalTextureBytes() {
    const atlas = this.logical;
    if (!atlas) return 0;
    const { textureWidth, textureHeight } = atlas.flush();
    return textureWidth * textureHeight * 4 + (atlas.lookup.image.data?.byteLength ?? 0);
  }
  get atlasLayout() { return this.logicalAtlas.flush(); }
  get atlasVersion() { return this.atlasLayout.atlasVersion; }
  get atlasCanvas() { this.logicalAtlas.flush(); return this.logicalAtlas.canvas; }
  get atlasTexture() { this.logicalAtlas.flush(); return this.logicalAtlas.texture; }
  get lookupTexture() { this.logicalAtlas.flush(); return this.logicalAtlas.lookup; }
  get pendingLogicalTileIds(): IterableIterator<number> { return this.logicalAtlas.pending.keys(); }
  async logicalReady() {
    const atlas = this.logicalAtlas;
    while (atlas.pending.size) await Promise.all(atlas.pending.values());
  }

  dispose() { this.resetLogical(); }
}
