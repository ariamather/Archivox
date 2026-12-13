import type { Position, SceneBlock } from "./index.ts";
import { ScenePageDirectory } from "./scenePageDirectory.ts";
import { readonlyScenePage, ScenePage, type ScenePageSource } from "./scenePageIndex.ts";
import { AIR, type ScenePatch } from "./sceneOverlay.ts";
import { SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoords, scenePageCoordsFromKey, scenePageKey, scenePageLocalIndex, scenePagePosition,
  type ClipBounds, type SceneBlockVisitor, type SceneLayerVisitor, type ScenePageKey, type ScenePageCoords,
  type SceneQueryHandle, type SceneQueryRevision } from "./renderProtocol.ts";

// Core also builds against ES alone. Both browser and Node AbortSignal implement this method.
type PageBuildSignal = { throwIfAborted(): void };
type Cell = Omit<SceneBlock, "entity"> & { entity?: ArrayLike<number> };
type SealedPage = { owner: ScenePage; view: ReturnType<typeof readonlyScenePage> };
type Pages = ScenePageDirectory<SealedPage>;
type Layers = ScenePageDirectory<readonly number[]>;
const permanent = () => {};

function* occupiedIndices(page: ScenePage) {
  if (page.storage instanceof Map) yield* page.storage.keys();
  else for (let i = 0; i < SCENE_PAGE_VOLUME; i++) if (page.stateIdAt(i)) yield i;
}

function pageBounds(page: ScenePage): ClipBounds {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const index of occupiedIndices(page)) {
    const x = index % 16, y = index >> 8, z = (index >> 4) % 16;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
  }
  const { x, y, z } = scenePagePosition(page.coords, 0);
  return Object.freeze({ minX: x + minX, maxX: x + maxX, minY: y + minY, maxY: y + maxY, minZ: z + minZ, maxZ: z + maxZ });
}

function layerCoords(py: number) { return { px: 0, py, pz: 0 }; }

class RootUpdate {
  readonly touched = new Map<ScenePageKey, ScenePage>();
  readonly counts = new Map<number, number[]>();
  pages: Pages;
  layers: Layers;
  blockCount: number;

  constructor(pages: Pages, layers: Layers, count: number) {
    this.pages = pages;
    this.layers = layers;
    this.blockCount = count;
  }

  write({ x, y, z, state, entity }: Cell) {
    if (![x, y, z].every(Number.isSafeInteger)) throw new RangeError("Scene coordinates must be safe integers");
    const coords = scenePageCoords(x, y, z);
    const key = scenePageKey(coords);
    let page = this.touched.get(key);
    if (!page) {
      page = this.pages.at(coords)?.owner.clone() ?? new ScenePage(coords);
      this.touched.set(key, page);
    }
    const delta = page.set(scenePageLocalIndex(x, y, z), state && state !== AIR ? state : undefined, entity);
    if (delta) this.adjustLayer(coords.py, y, delta);
  }

  private adjustLayer(py: number, y: number, delta: number) {
    let counts = this.counts.get(py);
    if (!counts) {
      counts = this.layers.at(layerCoords(py))?.slice() ?? Array<number>(SCENE_PAGE_SIZE).fill(0);
      this.counts.set(py, counts);
    }
    counts[y & 15] += delta;
    this.blockCount += delta;
  }

  seal(signal?: PageBuildSignal) {
    for (const owner of this.touched.values()) {
      signal?.throwIfAborted();
      owner.compact();
      const page = owner.nonEmptyCount ? { owner, view: readonlyScenePage(owner, permanent) } : undefined;
      this.pages = this.pages.withPage(owner.coords, page, page && pageBounds(owner));
    }
    for (const [py, counts] of this.counts) {
      signal?.throwIfAborted();
      this.layers = this.layers.withPage(layerCoords(py), counts.some(Boolean) ? counts : undefined);
    }
  }
}

/** Capturing this query is a reference assignment. No later write can invalidate its pages. */
export class ScenePageRoot implements SceneQueryHandle {
  readonly token: SceneQueryRevision;
  readonly blockCount: number;
  readonly #pages: Pages;
  readonly #layers: Layers;
  readonly #changedKeys?: readonly ScenePageKey[];

  private constructor(update: RootUpdate, token: SceneQueryRevision, changes?: readonly ScenePageKey[]) {
    this.#pages = update.pages;
    this.#layers = update.layers;
    this.#changedKeys = changes;
    this.blockCount = update.blockCount;
    this.token = Object.freeze({ ...token });
    Object.freeze(this);
  }

  static from(source: ScenePageSource, token: SceneQueryRevision) {
    const update = new RootUpdate(new ScenePageDirectory(), new ScenePageDirectory(), 0);
    let builder: RootUpdate | undefined = update;
    try {
      source.forEachBlock(cell => builder?.write(cell));
    } finally {
      builder = undefined;
    }
    update.seal();
    return new ScenePageRoot(update, token);
  }

  withChanges(changes: Iterable<Cell>, token: SceneQueryRevision, signal?: PageBuildSignal) {
    signal?.throwIfAborted();
    const update = new RootUpdate(this.#pages, this.#layers, this.blockCount);
    let writes = 0;
    for (const cell of changes) {
      if (++writes % 256 === 0) signal?.throwIfAborted();
      update.write(cell);
    }
    update.seal(signal);
    return new ScenePageRoot(update, token, Object.freeze([...update.touched.keys()]));
  }

  applyPatch(patch: ScenePatch | undefined, token: SceneQueryRevision) {
    return this.withChanges(patch ? patchCells(patch) : [], token);
  }

  get query() { return this; }
  get bounds() { return this.#pages.bounds; }
  pageAt(px: number, py: number, pz: number) { return this.#pages.at({ px, py, pz })?.view; }
  /** Evaluate a state predicate once per palette entry, then inspect only occupied indices. */
  *matchingIndices(coords: ScenePageCoords, include: (state: string) => boolean) {
    const page = this.#pages.at(coords)?.owner;
    if (!page) return;
    const included = page.palette.map(state => include(state));
    if (!included.some(Boolean)) return;
    for (const index of occupiedIndices(page)) if (included[page.stateIdAt(index) - 1]) yield index;
  }

  changedPageKeys() { return this.#changedKeys ?? this.pageKeys(); }
  pageKeys() { return this.#pages.keys(); }
  page(key: ScenePageKey) { return this.#pages.get(key)?.view; }
  getBlock({ x, y, z }: Position) { return this.blockAt(x, y, z); }
  blockAt(x: number, y: number, z: number) {
    if (![x, y, z].every(Number.isSafeInteger)) return undefined;
    return this.#pages.at(scenePageCoords(x, y, z))?.owner.blockAt(scenePageLocalIndex(x, y, z));
  }

  forEachBlock(visit: SceneBlockVisitor, bounds?: ClipBounds) {
    if (bounds) return this.forEachInBounds(bounds, visit);
    for (const { owner } of this.#pages.values()) owner.forEachBlock(visit);
  }
  forEachInBounds(bounds: ClipBounds, visit: SceneBlockVisitor) {
    if (![bounds.minX, bounds.minY, bounds.minZ, bounds.maxX, bounds.maxY, bounds.maxZ].every(Number.isSafeInteger)) throw new RangeError("Clip bounds must be safe integers");
    for (const { owner } of this.#pages.values(bounds)) visitClipped(owner, bounds, visit);
  }
  layerCount(y: number) {
    if (!Number.isSafeInteger(y)) return 0;
    return this.#layers.at(layerCoords(Math.floor(y / 16)))?.[y & 15] ?? 0;
  }
  forEachInLayer(y: number, visit: SceneBlockVisitor) {
    if (this.bounds && this.layerCount(y)) this.forEachInBounds({ ...this.bounds, minY: y, maxY: y }, visit);
  }
  forEachLayer(visit: SceneLayerVisitor) {
    for (const [key, counts] of this.#layers) {
      const start = scenePageCoordsFromKey(key).py * SCENE_PAGE_SIZE;
      counts.forEach((count, offset) => { if (count) visit(start + offset, count); });
    }
  }
  exportSnapshot() {
    return { token: this.token, blockCount: this.blockCount, pages: Array.from(this.#pages.values(), p => p.view.exportSnapshot()) };
  }
}

function visitClipped(page: ScenePage, bounds: ClipBounds, visit: SceneBlockVisitor) {
  const { x, y, z } = scenePagePosition(page.coords, 0);
  const first = Math.max(bounds.minX - x, 0), end = Math.min(bounds.maxX - x + 1, 16);
  for (let ly = Math.max(bounds.minY - y, 0); ly <= Math.min(bounds.maxY - y, 15); ly++) {
    for (let lz = Math.max(bounds.minZ - z, 0); lz <= Math.min(bounds.maxZ - z, 15); lz++) {
      const row = ly * 256 + lz * 16;
      page.visitRange(row + first, row + end, visit);
    }
  }
}

function* patchCells(patch: ScenePatch) {
  for (const { after, position } of patch.cells) yield after ?? { ...position, state: AIR };
}

// Confirmed and editor revisions are nonnegative. Reserve negative draft revisions for candidate meshes.
let candidateDraftRevision = 0;

export function createCandidatePageRoot(base: ScenePageRoot, changes: readonly SceneBlock[], token: SceneQueryRevision, signal?: PageBuildSignal) {
  candidateDraftRevision--;
  if (candidateDraftRevision === base.token.draftRevision) candidateDraftRevision--;
  return base.withChanges(changes, { ...token, draftRevision: candidateDraftRevision }, signal);
}
