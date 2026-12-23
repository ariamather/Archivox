import type { SceneBlock } from "./index.ts";
import type { PartBox, Position } from "./parts.ts";
import type { ScenePatch } from "./sceneOverlay.ts";

export const SCENE_PAGE_SHIFT = 4;
export const SCENE_PAGE_SIZE = 1 << SCENE_PAGE_SHIFT;
export const SCENE_PAGE_VOLUME = SCENE_PAGE_SIZE ** 3;

export type ScenePageCoords = Readonly<{ px: number; py: number; pz: number }>;
export type ScenePageKey = `${number},${number},${number}`;
export type ScenePageAxis = "x" | "y" | "z";
export type ScenePageDirection = -1 | 1;

/** Floor division keeps negative positions in the correct page without truncating to 32 bits. */
export function scenePageCoords(x: number, y: number, z: number): ScenePageCoords {
  return { px: Math.floor((x + 0) / SCENE_PAGE_SIZE), py: Math.floor((y + 0) / SCENE_PAGE_SIZE),
    pz: Math.floor((z + 0) / SCENE_PAGE_SIZE) };
}

export function scenePageKey({ px, py, pz }: ScenePageCoords): ScenePageKey {
  return `${px},${py},${pz}`;
}

export function scenePageCoordsFromKey(key: ScenePageKey): ScenePageCoords {
  const [px, py, pz] = key.split(",").map(Number);
  return { px, py, pz };
}

function localCoordinate(value: number): number {
  return value & (SCENE_PAGE_SIZE - 1);
}

/** X varies fastest, then Z, then Y. Each local layer occupies 256 consecutive indices. */
export function scenePageLocalIndex(x: number, y: number, z: number): number {
  return localCoordinate(x) + SCENE_PAGE_SIZE * (localCoordinate(z) + SCENE_PAGE_SIZE * localCoordinate(y));
}

export function scenePagePosition({ px, py, pz }: ScenePageCoords, index: number): Position {
  if (!Number.isInteger(index) || index < 0 || index >= SCENE_PAGE_VOLUME) throw new RangeError("Invalid scene page index");
  return {
    x: px * SCENE_PAGE_SIZE + localCoordinate(index),
    y: py * SCENE_PAGE_SIZE + (index >> (2 * SCENE_PAGE_SHIFT)),
    z: pz * SCENE_PAGE_SIZE + localCoordinate(index >> SCENE_PAGE_SHIFT),
  };
}

export function scenePageNeighbor({ px, py, pz }: ScenePageCoords, axis: ScenePageAxis, direction: ScenePageDirection): ScenePageCoords {
  switch (axis) {
    case "x": return { px: px + direction, py, pz };
    case "y": return { px, py: py + direction, pz };
    case "z": return { px, py, pz: pz + direction };
  }
}

/** Returns the owner page followed by the adjacent face pages, in X, Y, Z order. */
export function dirtyScenePagesForCell(x: number, y: number, z: number): readonly ScenePageKey[] {
  const page = scenePageCoords(x, y, z);
  const keys = [scenePageKey(page)];
  for (const [axis, coordinate] of [["x", x], ["y", y], ["z", z]] as const) {
    const local = localCoordinate(coordinate);
    if (local === 0 || local === SCENE_PAGE_SIZE - 1) {
      keys.push(scenePageKey(scenePageNeighbor(page, axis, local === 0 ? -1 : 1)));
    }
  }
  return keys;
}

export type SceneQueryRevision = Readonly<{
  projectId: string;
  confirmedGeneration: number;
  confirmedRevision: number;
  draftRevision: number;
  blockRevision: number;
  cursor: number;
}>;

export type ScenePageEntity = Readonly<{ index: number; bytes: Uint8Array }>;

/** Owned transfer form. ID 0 is air. IDs 1..N index palette[id - 1]. */
export interface ScenePageSnapshot extends ScenePageCoords {
  readonly nonEmptyCount: number;
  readonly palette: readonly string[];
  /** 4096 entries in scenePageLocalIndex order. Uint8 fits palettes of up to 255 states. */
  readonly stateIds: Uint8Array | Uint16Array;
  readonly entities?: readonly ScenePageEntity[];
}

/** In-process read view, pinned by a root or borrowed from an index. Local indices are 0..4095. */
export interface ReadonlyScenePage extends ScenePageCoords {
  readonly nonEmptyCount: number;
  readonly paletteSize: number;
  /** ID 0 is air. Other IDs are local to this page and revision. */
  stateIdAt(index: number): number;
  stateForId(id: number): string | undefined;
  /** Owned state IDs in local-index order for the page, or for one face (-1 low, +1 high). */
  copyStateIds?(axis?: ScenePageAxis, direction?: ScenePageDirection): Uint8Array | Uint16Array;
  readonly hasEntities?: boolean;
  /** Length of the opaque entity at this index without copying its bytes. */
  entityByteLengthAt?(index: number): number;
  /** Returns an independent copy of a block and its entity bytes. Air returns undefined. */
  blockAt(index: number): SceneBlock | undefined;
  exportSnapshot(): ScenePageSnapshot;
}

export interface SceneQuerySnapshot {
  readonly token: SceneQueryRevision;
  readonly blockCount: number;
  readonly pages: readonly ScenePageSnapshot[];
}

export type SceneBlockVisitor = (block: SceneBlock) => void;
export type SceneLayerVisitor = (y: number, nonEmptyCount: number) => void;

/** Synchronous main-thread view of one revision. Snapshots are the portable form. */
export interface SceneQueryHandle {
  readonly token: SceneQueryRevision;
  readonly blockCount: number;
  blockAt(x: number, y: number, z: number): SceneBlock | undefined;
  forEachInBounds(bounds: ClipBounds, visit: SceneBlockVisitor): void;
  forEachBlock(visit: SceneBlockVisitor): void;
  /** Only occupied pages are exposed. */
  pageAt(px: number, py: number, pz: number): ReadonlyScenePage | undefined;
  pageKeys(): Iterable<ScenePageKey>;
  layerCount(y: number): number;
  forEachInLayer(y: number, visit: SceneBlockVisitor): void;
  forEachLayer(visit: SceneLayerVisitor): void;
  exportSnapshot(): SceneQuerySnapshot;
}

export type SceneCellChange = ScenePatch["cells"][number];
export interface ScenePatchEffects {
  readonly cells: readonly SceneCellChange[];
  readonly dirtyPages: readonly ScenePageKey[];
  readonly added: number;
  readonly removed: number;
  readonly changed: number;
  readonly blockCountDelta: number;
}

export function sameSceneHead(a: ScenePatch["to"], b: ScenePatch["from"]): boolean {
  return a.revision === b.revision && a.blockRevision === b.blockRevision && a.cursor === b.cursor && a.latestVersion === b.latestVersion;
}

function sameCellBlock(before: SceneCellChange["before"], after: SceneCellChange["after"]): boolean {
  if (before === after) return true;
  if (before?.state !== after?.state) return false;
  const a = before?.entity;
  const b = after?.entity;
  return a === b || (a !== undefined && b !== undefined && a.length === b.length && a.every((byte, i) => byte === b[i]));
}

/**
 * Folds contiguous patches in chronological order. Reverse swaps the net endpoints for draft
 * discard. The cells identify affected positions, including entity-only changes.
 */
export function summarizeScenePatches(
  input: ScenePatch | readonly ScenePatch[],
  direction: "forward" | "reverse" = "forward",
): ScenePatchEffects {
  const patches: readonly ScenePatch[] = "kind" in input ? [input] : input;
  const net = new Map<string, SceneCellChange>();
  let previous: ScenePatch | undefined;
  for (const patch of patches) {
    if (previous && !sameSceneHead(previous.to, patch.from)) throw new RangeError("Scene patches must be contiguous");
    previous = patch;
    for (const cell of patch.cells) {
      const { x, y, z } = cell.position;
      const key = `${x},${y},${z}`;
      const first = net.get(key);
      net.set(key, first ? { ...cell, before: first.before } : cell);
    }
  }

  const cells: SceneCellChange[] = [];
  const dirtyPages = new Set<ScenePageKey>();
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const cell of net.values()) {
    if (sameCellBlock(cell.before, cell.after)) continue;
    const { position, before, after } = direction === "forward" ? cell
      : { position: cell.position, before: cell.after, after: cell.before };
    cells.push({ position, before, after });
    if (before === undefined) added++;
    else if (after === undefined) removed++;
    else changed++;
    for (const key of dirtyScenePagesForCell(position.x, position.y, position.z)) dirtyPages.add(key);
  }
  return { cells, dirtyPages: [...dirtyPages], added, removed, changed, blockCountDelta: added - removed };
}

/** Inclusive integer voxel bounds. Null means unbounded. An inverted interval means empty. */
export interface ClipBounds {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
}

const emptyClip: ClipBounds = Object.freeze({ minX: 0, minY: 0, minZ: 0, maxX: -1, maxY: -1, maxZ: -1 });
const unbounded: ClipBounds = {
  minX: Number.MIN_SAFE_INTEGER, minY: Number.MIN_SAFE_INTEGER, minZ: Number.MIN_SAFE_INTEGER,
  maxX: Number.MAX_SAFE_INTEGER, maxY: Number.MAX_SAFE_INTEGER, maxZ: Number.MAX_SAFE_INTEGER,
};

export function clipBoundsFromBox({ min, max }: Readonly<PartBox>): ClipBounds {
  return { minX: min.x, minY: min.y, minZ: min.z, maxX: max.x, maxY: max.y, maxZ: max.z };
}

function clipValues(bounds: ClipBounds): readonly number[] {
  return [bounds.minX, bounds.minY, bounds.minZ, bounds.maxX, bounds.maxY, bounds.maxZ];
}

function normalizeClipBounds(bounds: ClipBounds): ClipBounds {
  if (!clipValues(bounds).every(Number.isSafeInteger)) throw new RangeError("Clip bounds must be safe integers");
  const { minX, minY, minZ, maxX, maxY, maxZ } = bounds;
  if (minX > maxX || minY > maxY || minZ > maxZ) return emptyClip;
  return { minX: minX + 0, minY: minY + 0, minZ: minZ + 0, maxX: maxX + 0, maxY: maxY + 0, maxZ: maxZ + 0 };
}

function intersectClip(a: ClipBounds, b: ClipBounds): ClipBounds {
  return normalizeClipBounds({
    minX: Math.max(a.minX, b.minX), minY: Math.max(a.minY, b.minY), minZ: Math.max(a.minZ, b.minZ),
    maxX: Math.min(a.maxX, b.maxX), maxY: Math.min(a.maxY, b.maxY), maxZ: Math.min(a.maxZ, b.maxZ),
  });
}

export function isOwnerInsideClip(owner: Readonly<Position>, bounds: ClipBounds | null | undefined): boolean {
  const { x, y, z } = owner;
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) && Number.isSafeInteger(z) &&
    (!bounds || containsPosition(bounds, owner));
}

export function clipKey(bounds?: ClipBounds | null): string {
  if (!bounds) return "";
  const normalized = normalizeClipBounds(bounds);
  return containsClip(normalized, unbounded) ? "" : JSON.stringify(clipValues(normalized));
}

function containsClip(outer: ClipBounds, inner: ClipBounds): boolean {
  return inner.minX >= outer.minX && inner.maxX <= outer.maxX && inner.minY >= outer.minY && inner.maxY <= outer.maxY &&
    inner.minZ >= outer.minZ && inner.maxZ <= outer.maxZ;
}

export type FilterSelection = (Readonly<PartBox> & { readonly kind: "box" })
  | { readonly kind: "blocks"; readonly positions: readonly Readonly<Position>[] };

/** Pass resolved ScenePart shapes after expanding named-part hierarchy selections. */
export interface FilterPart extends Readonly<PartBox> {
  readonly boxes?: readonly Readonly<PartBox>[];
  readonly cells?: readonly Readonly<Position>[];
  readonly blocks?: readonly string[];
}

export interface FilterDisplay {
  readonly showGrid: boolean;
  readonly showGround: boolean;
  readonly showShadow: boolean;
  readonly showSelection: boolean;
  readonly showPreview: boolean;
}

export interface FilterSpecInput {
  readonly cut?: ClipBounds | null;
  readonly visibleBounds?: ClipBounds | null;
  readonly maxLayer?: number | null;
  readonly selection?: FilterSelection | null;
  readonly isolatedPart?: ClipBounds | null;
  readonly hiddenParts?: readonly ClipBounds[];
  readonly includeParts?: readonly FilterPart[];
  readonly excludeParts?: readonly FilterPart[];
  readonly display?: Partial<FilterDisplay>;
}

export interface FilterMask {
  /** null matches all block IDs. A list matches base IDs, ignoring state properties. */
  readonly blocks: readonly string[] | null;
  readonly boxes: readonly ClipBounds[];
  readonly cells: readonly Readonly<Position>[];
}

/** Normalized output of normalizeFilterSpec, suitable for structured cloning. */
export interface FilterSpec {
  readonly clipBounds: ClipBounds | null;
  /** Intersect the groups. Within each group, match any mask. */
  readonly include: readonly (readonly FilterMask[])[];
  readonly exclude: readonly FilterMask[];
  readonly display: FilterDisplay;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePositions(a: Readonly<Position>, b: Readonly<Position>): number {
  return a.x - b.x || a.y - b.y || a.z - b.z;
}

function isEmptyClip(bounds: ClipBounds): boolean {
  return bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ;
}

function containsPosition(bounds: ClipBounds, { x, y, z }: Readonly<Position>): boolean {
  return x >= bounds.minX && x <= bounds.maxX && y >= bounds.minY && y <= bounds.maxY && z >= bounds.minZ && z <= bounds.maxZ;
}

function partMask(part: FilterPart): FilterMask {
  const bounds = normalizeClipBounds(clipBoundsFromBox(part));
  const boxes = part.boxes ?? (part.cells === undefined ? [part] : []);
  return {
    blocks: part.blocks === undefined ? null : [...new Set(part.blocks)].sort(compareKeys),
    boxes: boxes.map(box => intersectClip(bounds, normalizeClipBounds(clipBoundsFromBox(box)))),
    cells: (part.cells ?? []).filter(cell => isOwnerInsideClip(cell, bounds)),
  };
}

function normalizeMaskUnion(masks: readonly FilterMask[]): FilterMask[] {
  const groups = new Map<string, { blocks: FilterMask["blocks"]; boxes: ClipBounds[]; cells: Readonly<Position>[] }>();
  for (const mask of masks) {
    const key = JSON.stringify(mask.blocks);
    const group = groups.get(key) ?? { blocks: mask.blocks, boxes: [], cells: [] };
    groups.set(key, group);
    for (const box of mask.boxes) {
      if (isEmptyClip(box)) continue;
      if (box.minX === box.maxX && box.minY === box.maxY && box.minZ === box.maxZ) {
        group.cells.push({ x: box.minX, y: box.minY, z: box.minZ });
      } else {
        group.boxes.push(box);
      }
    }
    for (const cell of mask.cells) {
      if (!isOwnerInsideClip(cell, null)) throw new RangeError("Mask coordinates must be safe integers");
      group.cells.push({ x: cell.x + 0, y: cell.y + 0, z: cell.z + 0 });
    }
  }
  const result: FilterMask[] = [];
  for (const key of [...groups.keys()].sort(compareKeys)) {
    const { blocks, boxes, cells } = groups.get(key)!;
    const unique = new Map(boxes.map(box => [JSON.stringify(clipValues(box)), box]));
    const candidates = [...unique.keys()].sort(compareKeys).map(boxKey => unique.get(boxKey)!);
    const retained = candidates.filter(box => !candidates.some(other => other !== box && containsClip(other, box)));
    const points = cells.sort(comparePositions).filter((cell, i) =>
      (i === 0 || comparePositions(cell, cells[i - 1]) !== 0) && !retained.some(box => containsPosition(box, cell)));
    if (retained.length || points.length) result.push({ blocks, boxes: retained, cells: points });
  }
  return result;
}

function maskValues(masks: readonly FilterMask[]) {
  return masks.map(mask => [
    mask.blocks, mask.boxes.map(clipValues), mask.cells.map(({ x, y, z }) => [x, y, z]),
  ]);
}

export function normalizeFilterSpec(input: FilterSpecInput = {}): FilterSpec {
  let bounds = unbounded;
  const selection = input.selection;
  for (const box of [input.cut, input.visibleBounds, input.isolatedPart,
    selection?.kind === "box" ? clipBoundsFromBox(selection) : null]) {
    if (box) bounds = intersectClip(bounds, normalizeClipBounds(box));
  }
  if (input.maxLayer != null) bounds = intersectClip(bounds, normalizeClipBounds({ ...unbounded, maxY: input.maxLayer }));

  const include = new Map<string, readonly FilterMask[]>();
  const selectionMask = selection?.kind === "blocks" ? [{ blocks: null, boxes: [], cells: selection.positions }] : undefined;
  const partMasks = input.includeParts?.length ? input.includeParts.map(partMask) : undefined;
  for (const group of [selectionMask, partMasks]) {
    if (!group) continue;
    const masks = normalizeMaskUnion(group);
    include.set(JSON.stringify(maskValues(masks)), masks);
  }
  const showGround = input.display?.showGround ?? true;
  return {
    clipBounds: containsClip(bounds, unbounded) ? null : bounds,
    include: include.has("[]") ? [[]] : [...include.keys()].sort(compareKeys).map(key => include.get(key)!),
    exclude: normalizeMaskUnion([
      ...(input.hiddenParts ?? []).map(box => ({ blocks: null, boxes: [normalizeClipBounds(box)], cells: [] })),
      ...(input.excludeParts ?? []).map(partMask),
    ]),
    display: {
      showGrid: input.display?.showGrid ?? true,
      showGround,
      showShadow: showGround && (input.display?.showShadow ?? true),
      showSelection: input.display?.showSelection ?? true,
      showPreview: input.display?.showPreview ?? true,
    },
  };
}

/** Display switches leave the block-filter fast path available. */
export function isUnfiltered(spec: FilterSpec): boolean {
  return spec.clipBounds === null && spec.include.length === 0 && spec.exclude.length === 0;
}

function matchesMask(mask: FilterMask, position: Readonly<Position>, baseId: string | undefined): boolean {
  if (mask.blocks && baseId !== undefined && !mask.blocks.includes(baseId)) return false;
  if (mask.boxes.some(box => containsPosition(box, position))) return true;
  let low = 0;
  let high = mask.cells.length - 1;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const difference = comparePositions(position, mask.cells[mid]);
    if (difference === 0) return true;
    if (difference < 0) high = mid - 1;
    else low = mid + 1;
  }
  return false;
}

export function isBlockVisibleInFilter(block: Readonly<Position & { state?: string }>, spec: FilterSpec): boolean {
  if (!isOwnerInsideClip(block, spec.clipBounds)) return false;
  if (!spec.include.length && !spec.exclude.length) return true;
  const baseId = block.state?.split("[", 1)[0];
  return spec.include.every(group => group.some(mask => matchesMask(mask, block, baseId))) &&
    !spec.exclude.some(mask => matchesMask(mask, block, baseId));
}

export function filterKey(spec: FilterSpec): string {
  return JSON.stringify([
    clipKey(spec.clipBounds), spec.include.map(maskValues), maskValues(spec.exclude),
    [spec.display.showGrid, spec.display.showGround, spec.display.showShadow, spec.display.showSelection, spec.display.showPreview],
  ]);
}

/** Deterministic unsigned 32-bit fingerprint. Use filterKey alongside it for exact identity. */
export function filterVersion(spec: FilterSpec): number {
  const key = filterKey(spec);
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return hash >>> 0;
}

export function sameFilterSpec(a: FilterSpec, b: FilterSpec): boolean {
  return a === b || filterKey(a) === filterKey(b);
}

export interface RenderStateToken extends SceneQueryRevision {
  readonly filterVersion: number;
  readonly filterKey: string;
  readonly materialVersion: number;
  readonly atlasVersion: number;
  readonly clipKey: string;
  readonly shadowVersion: number;
}

export interface PresentationRequirements {
  readonly geometry?: boolean;
  readonly clip?: boolean;
  readonly material?: boolean;
  readonly shadow?: boolean;
}

export interface PresentedToken extends RenderStateToken {
  /** True only for stages applied to the actual frame, including any resolved empty stage. */
  readonly ready: Readonly<Required<PresentationRequirements>>;
}

export type MeshKind = "chunk-base" | "section-cap";
export type MeshJobReason = "cold" | "patch" | "clip" | "material";

type MeshJobFields = Readonly<{
  jobId: string;
  token: RenderStateToken;
  reason: MeshJobReason;
  /** Higher numbers run sooner. Break ties in queue order. */
  priority: number;
}>;

export type MeshJob = MeshJobFields & (
  | { readonly kind: "chunk-base"; readonly chunk: ScenePageCoords }
  | { readonly kind: "section-cap"; readonly clipBounds: ClipBounds; readonly chunk?: ScenePageCoords }
);

/** World-space AABB of vertices, with fractional coordinates allowed. */
export type MeshBounds = Readonly<{ min: Readonly<Position>; max: Readonly<Position> }>;

export type Layout = "P16" | "E32";
export type JobKey = Readonly<{
  jobId: string; key: ScenePageKey; epoch: number; token: RenderStateToken; kind: MeshKind;
  contentId?: string; templateVersion?: number;
  unitId?: string;
  /** Display-only coarse page. Its origin is relative to the same Site origin as exact geometry. */
  lod?: { scale: number; origin: readonly [number, number, number]; hash: string };
}>;

/** P16 encodes page-local xyz and tile-local uv. E32 stores original world-space f32 xyz and uv.
 * Site chunk-base jobs with unitId or lod pack both layouts, batch bounds and centers page-local
 * for float64 placement. Their result summary and overhangs remain in scene coordinates.
 * Both layouts share owner/direction/clamp flags and shade/tangent extents in meta. */
export type Packed =
  | { layout: "P16"; a: Uint16Array; b: Uint16Array }
  | { layout: "E32"; xyzuv: Float32Array; tileColor: Uint32Array; metaFlags: Uint16Array };

export type Batch = Packed & {
  key: ScenePageKey; bucket: "opaque" | "transparent"; ordinal: number;
  bounds: MeshBounds; indices: Uint16Array; centers?: Float32Array; quadCount: number; byteLength: number;
};

export type MeshSummary = Readonly<{
  complete: boolean; bounds: MeshBounds | null; overhangs: readonly Readonly<Position>[];
  tiles: readonly number[]; buildMs: number; byteLength: number; quadCount: number;
  layoutQuads: Readonly<Record<Layout, number>>;
}>;

export type MeshResult = MeshSummary & {
  job: JobKey; jobId: string; token: RenderStateToken; batches: readonly Batch[];
} & (
  | { kind: "chunk-base"; chunkKey: ScenePageKey }
  | { kind: "section-cap"; chunkKey: ScenePageKey | null }
);

export function measureBatchBytes(batch: Packed & Pick<Batch, "indices" | "centers">) {
  return batch.indices.byteLength + (batch.centers?.byteLength ?? 0) + (batch.layout === "P16"
    ? batch.a.byteLength + batch.b.byteLength
    : batch.xyzuv.byteLength + batch.tileColor.byteLength + batch.metaFlags.byteLength);
}

/** Sum the live typed-array views, including transparent centers. */
export function measureMeshResultBytes(result: Pick<MeshResult, "batches">): number {
  return result.batches.reduce((sum, batch) => sum + measureBatchBytes(batch), 0);
}

export function sameSceneRevision(a: SceneQueryRevision, b: SceneQueryRevision): boolean {
  return a.projectId === b.projectId && a.confirmedGeneration === b.confirmedGeneration &&
    a.confirmedRevision === b.confirmedRevision && a.draftRevision === b.draftRevision &&
    a.blockRevision === b.blockRevision && a.cursor === b.cursor;
}

function sameRenderFilter(a: RenderStateToken, b: RenderStateToken): boolean {
  return a.filterVersion === b.filterVersion && a.filterKey === b.filterKey;
}

/** Atlas relocation and shadow jobs are independent of logical-tile mesh payloads. */
export function isMeshResultCurrent(expected: RenderStateToken, incoming: Pick<MeshResult, "kind" | "token">): boolean {
  const token = incoming.token;
  return sameSceneRevision(expected, token) && sameRenderFilter(expected, token) &&
    expected.materialVersion === token.materialVersion &&
    (incoming.kind === "chunk-base" || expected.clipKey === token.clipKey);
}

const allPresentationStages = { geometry: true, clip: true, material: true, shadow: true } as const;

/** Defaults to all stages. An explicit requirements object opts in by setting each stage true. */
export function isPresentedReady(
  expected: RenderStateToken,
  presented: PresentedToken | null | undefined,
  requirements: PresentationRequirements = allPresentationStages,
): boolean {
  if (!presented || !sameSceneRevision(expected, presented)) return false;
  if ((requirements.geometry || requirements.clip || requirements.shadow) && !sameRenderFilter(expected, presented)) return false;
  if ((requirements.clip || requirements.shadow) && expected.clipKey !== presented.clipKey) return false;
  if ((requirements.geometry || requirements.clip || requirements.material) && expected.materialVersion !== presented.materialVersion) return false;
  return (!requirements.geometry || presented.ready.geometry) &&
    (!requirements.clip || presented.ready.clip) &&
    (!requirements.material || (presented.ready.material && expected.atlasVersion === presented.atlasVersion)) &&
    (!requirements.shadow || (presented.ready.shadow && expected.shadowVersion === presented.shadowVersion));
}

export interface AtlasSlot {
  readonly tileId: number;
  readonly key: string;
  /** Content rectangle in pixels, measured from the texture's top left. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** UVs at the content edges. The top edge has the larger V coordinate. */
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

export interface AtlasLayout {
  readonly atlasVersion: number;
  readonly textureWidth: number;
  readonly textureHeight: number;
  readonly slotSize: number;
  readonly padding: number;
  readonly capacity: number;
  /** Dense logical tileId -> slot table. The slot at index i always has ID i. */
  readonly slots: readonly AtlasSlot[];
}

function atlasDimensions(slotSize: number, columns: number, rows: number, padding: number) {
  const textureWidth = slotSize * columns;
  const textureHeight = slotSize * rows;
  const capacity = columns * rows;
  if (![slotSize, columns, rows, padding, textureWidth, textureHeight, capacity].every(Number.isSafeInteger) ||
      padding < 0 || slotSize - 2 * padding <= 0 || columns < 1 || rows < 1) throw new RangeError("Invalid atlas dimensions");
  return { textureWidth, textureHeight, slotSize, padding, capacity };
}

export function createAtlasLayout(slotSize: number, columns = 32, rows = columns, padding = 1): AtlasLayout {
  return { ...atlasDimensions(slotSize, columns, rows, padding), atlasVersion: 0, slots: [] };
}

function atlasSlot(layout: Pick<AtlasLayout, "slotSize" | "textureWidth" | "textureHeight" | "padding">, key: string, tileId: number): AtlasSlot {
  const { slotSize, textureWidth, textureHeight, padding } = layout;
  const columns = textureWidth / slotSize;
  const width = slotSize - 2 * padding;
  const x = (tileId % columns) * slotSize + padding;
  const y = Math.floor(tileId / columns) * slotSize + padding;
  return {
    tileId, key, x, y, width, height: width,
    u0: x / textureWidth, v0: 1 - y / textureHeight,
    u1: (x + width) / textureWidth, v1: 1 - (y + width) / textureHeight,
  };
}

/** Append each new key once in input order. Growth doubles both texture dimensions as needed. */
export function appendAtlasTiles(layout: AtlasLayout, keys: readonly string[]): AtlasLayout {
  if (keys.length === 0) return layout;
  const known = new Set(layout.slots.map(slot => slot.key));
  const appended: string[] = [];
  for (const key of keys) {
    if (known.has(key)) continue;
    known.add(key);
    appended.push(key);
  }
  if (appended.length === 0) return layout;
  const count = layout.slots.length + appended.length;
  if (count > 0xffffffff) throw new RangeError("Atlas tile ID capacity exceeded");
  let columns = layout.textureWidth / layout.slotSize;
  let rows = layout.textureHeight / layout.slotSize;
  while (columns * rows < count) {
    columns *= 2;
    rows *= 2;
  }
  const dimensions = atlasDimensions(layout.slotSize, columns, rows, layout.padding);
  const atlasVersion = layout.atlasVersion + 1;
  const slots = dimensions.capacity === layout.capacity ? [...layout.slots]
    : layout.slots.map(slot => atlasSlot(dimensions, slot.key, slot.tileId));
  const next = { ...dimensions, atlasVersion, slots };
  for (const key of appended) slots.push(atlasSlot(next, key, slots.length));
  return next;
}

/** Changes sprite resolution or padding while retaining logical IDs and slot counts. */
export function resizeAtlasSlots(layout: AtlasLayout, slotSize: number, padding = layout.padding): AtlasLayout {
  if (slotSize === layout.slotSize && padding === layout.padding) return layout;
  const next = {
    ...atlasDimensions(slotSize, layout.textureWidth / layout.slotSize, layout.textureHeight / layout.slotSize, padding),
    atlasVersion: layout.atlasVersion + 1,
  };
  return { ...next, slots: layout.slots.map(slot => atlasSlot(next, slot.key, slot.tileId)) };
}
