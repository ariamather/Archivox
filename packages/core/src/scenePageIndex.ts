import {
  SCENE_PAGE_SIZE, scenePageCoords, scenePageKey, scenePageLocalIndex,
  summarizeScenePatches,
  type ClipBounds, type ReadonlyScenePage, type SceneBlockVisitor, type SceneLayerVisitor,
  type ScenePageCoords, type ScenePageKey, type ScenePatchEffects,
  type SceneQueryHandle, type SceneQueryRevision, type SceneQuerySnapshot,
} from "./renderProtocol.ts";
import type { ScenePatch } from "./sceneOverlay.ts";
import { ScenePage, readonlyScenePage, type ScenePageSource } from "./scenePage.ts";
import { AIR, validCoordinates, isInteger } from "./sceneValues.ts";

export { ScenePage, readonlyScenePage, type ScenePageSource } from "./scenePage.ts";

const LAYER_SIZE = SCENE_PAGE_SIZE ** 2;
const MAX_LOCAL = SCENE_PAGE_SIZE - 1;

export interface ScenePageMemoryUsage {
  readonly pageCount: number;
  readonly uniformPages: number;
  readonly sparsePages: number;
  readonly uint8Pages: number;
  readonly uint16Pages: number;
  readonly stateBytes: number;
  readonly entityBytes: number;
  readonly typedArrayBytes: number;
}

export interface ScenePageUpdate {
  readonly effects: ScenePatchEffects;
  readonly token: SceneQueryRevision;
}

/** Occupied coordinates, with a sorted key cache for wide ranges on a sparse axis. */
class PageAxis<T> {
  readonly entries = new Map<number, T>();
  #sortedKeys?: number[];

  set(key: number, value: T): void {
    this.entries.set(key, value);
    this.#sortedKeys = undefined;
  }

  delete(key: number): void {
    this.entries.delete(key);
    this.#sortedKeys = undefined;
  }

  *inRange(min: number, max: number): Iterable<T> {
    if (max - min + 1 <= this.entries.size) {
      for (let key = min; key <= max; key++) {
        const value = this.entries.get(key);
        if (value !== undefined) yield value;
      }
      return;
    }

    const keys = this.#sortedKeys ??= [...this.entries.keys()].sort((a, b) => a - b);
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (keys[mid] < min) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < keys.length && keys[i] <= max; i++) yield this.entries.get(keys[i])!;
  }
}

/** Mutable owner of the page index. Consumers read through a revision-bound handle. */
export class ScenePageIndex {
  #pages = new PageAxis<PageAxis<PageAxis<ScenePage>>>();
  #layers = new Map<number, number>();
  #blockCount = 0;
  #token: SceneQueryRevision;
  #epoch = {};
  #handle?: SceneQueryHandle;
  #borrowed = new WeakMap<ScenePage, ReadonlyScenePage>();

  constructor(source: ScenePageSource, token: SceneQueryRevision) {
    this.#token = Object.freeze({ ...token });
    let accepting = true;
    try {
      source.forEachBlock(({ x, y, z, state, entity }) => {
        if (!accepting) return;
        if (!validCoordinates(x, y, z)) throw new RangeError("Scene coordinates must be safe integers");
        this.#write(x, y, z, state === AIR ? undefined : state, entity);
      });
    } finally {
      accepting = false;
    }
    for (const page of this.#allPages()) page.compact();
  }

  /** Replaces the scene atomically and invalidates all previous borrows. */
  rebuild(source: ScenePageSource, nextToken: SceneQueryRevision): void {
    const replacement = new ScenePageIndex(source, nextToken);
    this.#invalidate();
    this.#pages = replacement.#pages;
    this.#layers = replacement.#layers;
    this.#blockCount = replacement.#blockCount;
    this.#token = replacement.#token;
  }

  handle(): SceneQueryHandle {
    if (this.#handle) return this.#handle;
    const index = this;
    const token = this.#token;
    const check = this.#borrowCheck();
    const guardedVisit = (visit: SceneBlockVisitor): SceneBlockVisitor => block => {
      visit(block);
      check();
    };
    return this.#handle = Object.freeze({
      get token() { check(); return token; },
      get blockCount() { check(); return index.#blockCount; },
      blockAt(x: number, y: number, z: number) {
        check();
        if (!validCoordinates(x, y, z)) return undefined;
        return index.#findPage(scenePageCoords(x, y, z))?.blockAt(scenePageLocalIndex(x, y, z));
      },
      pageAt(px: number, py: number, pz: number) {
        check();
        const page = index.#findPage({ px, py, pz });
        return page && index.#borrow(page, check);
      },
      pageKeys() {
        check();
        return {
          *[Symbol.iterator]() {
            check();
            for (const page of index.#allPages()) {
              yield scenePageKey(page.coords);
              check();
            }
          },
        };
      },
      forEachInBounds(bounds: ClipBounds, visit: SceneBlockVisitor) {
        check();
        index.#forEachInBounds(bounds, guardedVisit(visit));
      },
      forEachBlock(visit: SceneBlockVisitor) {
        check();
        for (const page of index.#allPages()) page.forEachBlock(guardedVisit(visit));
      },
      layerCount(y: number) {
        check();
        return index.#layers.get(y) ?? 0;
      },
      forEachInLayer(y: number, visit: SceneBlockVisitor) {
        check();
        index.#forEachInLayer(y, guardedVisit(visit));
      },
      forEachLayer(visit: SceneLayerVisitor) {
        check();
        for (const [y, count] of index.#layers) {
          visit(y, count);
          check();
        }
      },
      exportSnapshot() {
        check();
        return { token: { ...token }, blockCount: index.#blockCount,
          pages: Array.from(index.#allPages(), page => page.exportSnapshot()) };
      },
    });
  }

  applyPatch(patch: ScenePatch, nextToken: SceneQueryRevision): ScenePageUpdate {
    return this.#apply(summarizeScenePatches(patch, "forward"), nextToken);
  }

  applyPatches(patches: readonly ScenePatch[], nextToken: SceneQueryRevision): ScenePageUpdate {
    return this.#apply(summarizeScenePatches(patches, "forward"), nextToken);
  }

  /** Supply the discarded drafts in their original chronological order. */
  revertPatches(patches: readonly ScenePatch[], previousToken: SceneQueryRevision): ScenePageUpdate {
    return this.#apply(summarizeScenePatches(patches, "reverse"), previousToken, patches.length !== 0);
  }

  /** Advances metadata for unchanged blocks, e.g. when an already visible edit is confirmed. */
  updateToken(nextToken: SceneQueryRevision): ScenePageUpdate {
    return this.#apply(summarizeScenePatches([], "forward"), nextToken);
  }

  memoryUsage(): ScenePageMemoryUsage {
    const pages = { uniform: 0, sparse: 0, uint8: 0, uint16: 0 };
    let stateBytes = 0;
    let entityBytes = 0;
    for (const page of this.#allPages()) {
      pages[page.storageKind]++;
      stateBytes += page.stateBytes;
      entityBytes += page.entityBytes;
    }
    const { uniform: uniformPages, sparse: sparsePages, uint8: uint8Pages, uint16: uint16Pages } = pages;
    return { pageCount: uniformPages + sparsePages + uint8Pages + uint16Pages,
      uniformPages, sparsePages, uint8Pages, uint16Pages, stateBytes, entityBytes, typedArrayBytes: stateBytes + entityBytes };
  }

  typedArrayBytes(): number {
    return this.memoryUsage().typedArrayBytes;
  }

  #apply(effects: ScenePatchEffects, nextToken: SceneQueryRevision, discard = false): ScenePageUpdate {
    for (const { position: { x, y, z }, before, after } of effects.cells) {
      if (!validCoordinates(x, y, z)) throw new RangeError("Scene coordinates must be safe integers");
      const page = this.#findPage(scenePageCoords(x, y, z));
      const matches = page ? page.matches(scenePageLocalIndex(x, y, z), before) : before === undefined;
      if (!matches || after?.state === AIR) throw new RangeError("Scene patch does not match the current page index");
    }

    const token = Object.freeze({ ...nextToken });
    if (discard || effects.cells.length !== 0) this.#invalidate();
    if (effects.cells.length !== 0) {
      const touched = new Set<ScenePage>();
      for (const { position: { x, y, z }, after } of effects.cells) {
        const page = this.#write(x, y, z, after?.state, after?.entity);
        if (page) touched.add(page);
      }
      for (const page of touched) page.compact();
    }
    this.#handle = undefined;
    this.#token = token;
    return { effects, token };
  }

  #invalidate(): void {
    this.#epoch = {};
    this.#handle = undefined;
    this.#borrowed = new WeakMap();
  }

  #borrowCheck(): () => void {
    const epoch = this.#epoch;
    return () => {
      if (this.#epoch !== epoch) throw new Error("Stale scene query handle or page: acquire a new handle from the index");
    };
  }

  #borrow(page: ScenePage, check: () => void): ReadonlyScenePage {
    const existing = this.#borrowed.get(page);
    if (existing) return existing;
    const view = readonlyScenePage(page, check);
    this.#borrowed.set(page, view);
    return view;
  }

  #findPage({ px, py, pz }: ScenePageCoords): ScenePage | undefined {
    return this.#pages.entries.get(py)?.entries.get(px)?.entries.get(pz);
  }

  *#allPages(): Iterable<ScenePage> {
    for (const xPages of this.#pages.entries.values()) {
      for (const zPages of xPages.entries.values()) yield* zPages.entries.values();
    }
  }

  #forEachInLayer(y: number, visit: SceneBlockVisitor): void {
    if (!this.#layers.has(y)) return;
    const { py } = scenePageCoords(0, y, 0);
    const xPages = this.#pages.entries.get(py)!;
    const start = scenePageLocalIndex(0, y, 0);
    for (const zPages of xPages.entries.values()) {
      for (const page of zPages.entries.values()) page.visitRange(start, start + LAYER_SIZE, visit);
    }
  }

  #forEachInBounds({ minX, minY, minZ, maxX, maxY, maxZ }: ClipBounds, visit: SceneBlockVisitor): void {
    if (![minX, minY, minZ, maxX, maxY, maxZ].every(isInteger)) throw new RangeError("Clip bounds must be safe integers");
    if (minX > maxX || minY > maxY || minZ > maxZ) return;
    const min = scenePageCoords(minX, minY, minZ);
    const max = scenePageCoords(maxX, maxY, maxZ);
    for (const xPages of this.#pages.inRange(min.py, max.py)) {
      for (const zPages of xPages.inRange(min.px, max.px)) {
        for (const page of zPages.inRange(min.pz, max.pz)) {
          const { px, py, pz } = page.coords;
          const x = px * SCENE_PAGE_SIZE, y = py * SCENE_PAGE_SIZE, z = pz * SCENE_PAGE_SIZE;
          const firstX = Math.max(0, minX - x), lastX = Math.min(MAX_LOCAL, maxX - x);
          const firstY = Math.max(0, minY - y), lastY = Math.min(MAX_LOCAL, maxY - y);
          const firstZ = Math.max(0, minZ - z), lastZ = Math.min(MAX_LOCAL, maxZ - z);
          for (let ly = firstY; ly <= lastY; ly++) {
            for (let lz = firstZ; lz <= lastZ; lz++) {
              const row = ly * LAYER_SIZE + lz * SCENE_PAGE_SIZE;
              page.visitRange(row + firstX, row + lastX + 1, visit);
            }
          }
        }
      }
    }
  }

  #write(x: number, y: number, z: number, state: string | undefined, entity: ArrayLike<number> | undefined): ScenePage | undefined {
    const coords = scenePageCoords(x, y, z);
    const { px, py, pz } = coords;
    let xPages = this.#pages.entries.get(py);
    let zPages = xPages?.entries.get(px);
    let page = zPages?.entries.get(pz);
    if (!page) {
      if (state === undefined) return;
      if (!xPages) {
        xPages = new PageAxis();
        this.#pages.set(py, xPages);
      }
      if (!zPages) {
        zPages = new PageAxis();
        xPages.set(px, zPages);
      }
      page = new ScenePage(coords);
      zPages.set(pz, page);
    }

    const delta = page.set(scenePageLocalIndex(x, y, z), state, entity);
    if (delta !== 0) {
      this.#blockCount += delta;
      const count = (this.#layers.get(y) ?? 0) + delta;
      if (count === 0) this.#layers.delete(y);
      else this.#layers.set(y + 0, count);
    }
    if (page.nonEmptyCount !== 0) return page;

    page.compact();
    zPages!.delete(pz);
    if (zPages!.entries.size === 0) {
      xPages!.delete(px);
      if (xPages!.entries.size === 0) this.#pages.delete(py);
    }
  }
}
