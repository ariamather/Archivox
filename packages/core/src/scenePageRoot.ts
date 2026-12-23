import type { Position, SceneBlock } from "./index.ts";
import { ScenePageDirectory, validScenePageCoords } from "./scenePageDirectory.ts";
import { ownScenePage, ScenePage, type ScenePageSource, type SealedScenePage } from "./scenePage.ts";
import type { ScenePatch } from "./sceneOverlay.ts";
import { AIR, sameBlock, validCoordinates } from "./sceneValues.ts";
import { SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoords, scenePageCoordsFromKey, scenePageKey, scenePageLocalIndex, scenePagePosition,
  type ClipBounds, type ReadonlyScenePage, type SceneBlockVisitor, type SceneLayerVisitor, type ScenePageKey, type ScenePageCoords, type ScenePageSnapshot,
  type SceneQueryHandle, type SceneQueryRevision } from "./renderProtocol.ts";

// Core also builds against ES alone. Both browser and Node AbortSignal implement this method.
export type Stop = { throwIfAborted(): void };
export type PageReplacement = Readonly<{ key: ScenePageKey; before: ReadonlyScenePage | null; after: ReadonlyScenePage | null }>;
type Cell = Omit<SceneBlock, "entity"> & { entity?: ArrayLike<number> };
type Pages = ScenePageDirectory<SealedScenePage>;
type Layers = ScenePageDirectory<readonly number[]>;
const emptyLayerCounts = Object.freeze(Array<number>(SCENE_PAGE_SIZE).fill(0));

function layerCoords(py: number) { return { px: 0, py, pz: 0 }; }

class RootUpdate {
  readonly changed = new Set<ScenePageKey>();
  readonly counts = new Map<number, number[]>();
  pages: Pages;
  layers: Layers;
  blockCount: number;

  constructor(pages: Pages, layers: Layers, blockCount: number) {
    this.pages = pages;
    this.layers = layers;
    this.blockCount = blockCount;
  }

  replace(coords: ScenePageCoords, key: ScenePageKey, before?: SealedScenePage, after?: SealedScenePage) {
    if (before === after) return;
    this.pages = this.pages.withPage(coords, after, after?.bounds);
    this.changed.add(key);
    this.blockCount += (after?.owner.nonEmptyCount ?? 0) - (before?.owner.nonEmptyCount ?? 0);
    const old = before?.layerCounts ?? emptyLayerCounts;
    const next = after?.layerCounts ?? emptyLayerCounts;
    if (old.every((count, i) => count === next[i])) return;
    const { py } = coords;
    const counts = this.counts.get(py) ?? (this.layers.at(layerCoords(py)) ?? emptyLayerCounts).slice();
    for (let i = 0; i < SCENE_PAGE_SIZE; i++) counts[i] += next[i] - old[i];
    this.counts.set(py, counts);
  }

  finish(stop?: Stop) {
    for (const [py, counts] of this.counts) {
      stop?.throwIfAborted();
      this.layers = this.layers.withPage(layerCoords(py), counts.some(Boolean) ? Object.freeze(counts) : undefined);
    }
    stop?.throwIfAborted();
  }
}

/** Groups unordered cells so each touched page is copied and sealed once. */
class PageWrites {
  readonly #touched = new Map<ScenePageKey, ScenePage>();
  readonly #base: Pages;

  constructor(base: Pages) { this.#base = base; }

  write({ x, y, z, state, entity }: Cell) {
    if (!validCoordinates(x, y, z)) throw new RangeError("Scene coordinates must be safe integers");
    const coords = scenePageCoords(x, y, z);
    const key = scenePageKey(coords);
    let owner = this.#touched.get(key);
    if (!owner) {
      const before = this.#base.at(coords);
      if (!before && (!state || state === AIR)) return;
      owner = before?.owner.clone() ?? new ScenePage(coords);
      this.#touched.set(key, owner);
    }
    owner.set(scenePageLocalIndex(x, y, z), state && state !== AIR ? state : undefined, entity);
  }

  seal(update: RootUpdate, stop?: Stop) {
    for (const [key, owner] of this.#touched) {
      stop?.throwIfAborted();
      this.#touched.delete(key);
      update.replace(owner.coords, key, this.#base.at(owner.coords), owner.seal());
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

  static from(source: ScenePageSource, token: SceneQueryRevision, stop?: Stop) {
    stop?.throwIfAborted();
    const update = new RootUpdate(new ScenePageDirectory(), new ScenePageDirectory(), 0);
    const writes = new PageWrites(update.pages);
    let builder: PageWrites | undefined = writes;
    let count = 0;
    try {
      source.forEachBlock(cell => {
        if (!builder) return;
        if (++count % 256 === 0) stop?.throwIfAborted();
        builder.write(cell);
      });
    } finally {
      builder = undefined;
    }
    writes.seal(update, stop);
    update.finish(stop);
    return new ScenePageRoot(update, token);
  }

  /** Imports transfer pages one at a time without flattening them into scene blocks. */
  static fromPages(pages: Iterable<ScenePageSnapshot>, token: SceneQueryRevision, stop?: Stop) {
    stop?.throwIfAborted();
    const update = new RootUpdate(new ScenePageDirectory(), new ScenePageDirectory(), 0);
    const seen = new Set<ScenePageKey>();
    for (const snapshot of pages) {
      stop?.throwIfAborted();
      const { px, py, pz } = snapshot;
      const coords = { px, py, pz };
      const key = scenePageKey(coords);
      if (!validScenePageCoords(coords) || seen.has(key)) throw new RangeError(`Invalid or duplicate scene page: ${key}`);
      seen.add(key);
      update.replace(coords, key, undefined, ScenePage.fromSnapshot(snapshot).seal());
    }
    update.finish(stop);
    return new ScenePageRoot(update, token);
  }

  /** A capture can update publication metadata for this exact scene. */
  withToken(token: SceneQueryRevision) {
    const next = { ...token };
    if (next.projectId !== this.token.projectId || next.cursor !== this.token.cursor || next.blockRevision !== this.token.blockRevision) {
      throw new RangeError("Scene capture token does not match the current root");
    }
    return new ScenePageRoot(new RootUpdate(this.#pages, this.#layers, this.blockCount), next, Object.freeze([]));
  }

  /** Replaces whole pages against their exact prior root views. A missing page is null. */
  withPages(pages: Iterable<PageReplacement>, token: SceneQueryRevision, stop?: Stop): ScenePageRoot {
    stop?.throwIfAborted();
    const update = new RootUpdate(this.#pages, this.#layers, this.blockCount);
    const seen = new Set<ScenePageKey>();
    for (const { key, before, after } of pages) {
      stop?.throwIfAborted();
      const coords = scenePageCoordsFromKey(key);
      if (!validScenePageCoords(coords) || key !== scenePageKey(coords) || seen.has(key)) {
        throw new RangeError(`Invalid or duplicate scene page: ${key}`);
      }
      seen.add(key);
      const current = this.#pages.at(coords);
      if ((current?.view ?? null) !== before) throw new RangeError(`Scene replacement does not match the current page: ${key}`);
      const replacement = after === null ? undefined : ownScenePage(after);
      if (after !== null && (!replacement || scenePageKey(after) !== key || scenePageKey(replacement.owner.coords) !== key)) {
        throw new RangeError(`Invalid scene page replacement: ${key}`);
      }
      update.replace(coords, key, current, replacement);
    }
    update.finish(stop);
    return new ScenePageRoot(update, token, Object.freeze([...update.changed]));
  }

  withChanges(changes: Iterable<Cell>, token: SceneQueryRevision, stop?: Stop) {
    stop?.throwIfAborted();
    const update = new RootUpdate(this.#pages, this.#layers, this.blockCount);
    const builder = new PageWrites(this.#pages);
    let writes = 0;
    for (const cell of changes) {
      if (++writes % 256 === 0) stop?.throwIfAborted();
      builder.write(cell);
    }
    builder.seal(update, stop);
    update.finish(stop);
    return new ScenePageRoot(update, token, Object.freeze([...update.changed]));
  }

  /** Builds one replacement for a checked batch of local writes. The live root stays pinned. */
  rewritePage(key: ScenePageKey, changes: Iterable<Cell>, stop?: Stop): ReadonlyScenePage | null {
    const coords = scenePageCoordsFromKey(key);
    const page = this.#pages.at(coords)?.owner.clone() ?? new ScenePage(coords);
    let count = 0;
    for (const { x, y, z, state, entity } of changes) {
      if (++count % 256 === 0) stop?.throwIfAborted();
      if (!validCoordinates(x, y, z) || scenePageKey(scenePageCoords(x, y, z)) !== key) throw new RangeError("Rewrite contains a foreign page cell");
      page.set(scenePageLocalIndex(x, y, z), state === AIR ? undefined : state, entity);
    }
    stop?.throwIfAborted();
    return page.seal()?.view ?? null;
  }

  applyPatch(patch: ScenePatch | undefined, token: SceneQueryRevision) {
    if (!patch) return this.withToken(token);
    for (const { position: { x, y, z }, before, after } of patch.cells) {
      if (!validCoordinates(x, y, z)) throw new RangeError("Scene coordinates must be safe integers");
      const page = this.#pages.at(scenePageCoords(x, y, z))?.owner;
      const matches = page ? page.matches(scenePageLocalIndex(x, y, z), before) : before === undefined;
      if (!matches || after?.state === AIR) throw new RangeError("Scene patch does not match the current page root");
    }
    return this.withChanges(patchCells(patch), token);
  }

  get query() { return this; }
  get pageCount() { return this.#pages.size; }
  get bounds() { return this.#pages.bounds; }
  pageAt(px: number, py: number, pz: number) { return this.#pages.at({ px, py, pz })?.view; }
  /** Evaluate a state predicate once per palette entry, then inspect only occupied indices. */
  *matchingIndices(coords: ScenePageCoords, include: (state: string) => boolean) {
    const page = this.#pages.at(coords)?.owner;
    if (!page) return;
    const included = Array.from({ length: page.paletteSize }, (_, index) => include(page.stateForId(index + 1)!));
    if (!included.some(Boolean)) return;
    for (const index of page.occupiedIndices()) if (included[page.stateIdAt(index) - 1]) yield index;
  }

  changedPageKeys() { return this.#changedKeys ?? this.pageKeys(); }
  pageKeys() { return this.#pages.keys(); }
  page(key: ScenePageKey) { return this.#pages.get(key)?.view; }
  getBlock({ x, y, z }: Position) { return this.blockAt(x, y, z); }
  blockAt(x: number, y: number, z: number) {
    if (!validCoordinates(x, y, z)) return undefined;
    return this.#pages.at(scenePageCoords(x, y, z))?.owner.blockAt(scenePageLocalIndex(x, y, z));
  }

  forEachBlock(visit: SceneBlockVisitor, bounds?: ClipBounds) {
    if (bounds) return this.forEachInBounds(bounds, visit);
    for (const { owner } of this.#pages.values()) owner.forEachBlock(visit);
  }
  *blockValues() {
    for (const { owner } of this.#pages.values()) {
      for (const index of owner.occupiedIndices()) yield owner.blockAt(index)!;
    }
  }
  forEachInBounds(bounds: ClipBounds, visit: SceneBlockVisitor) {
    if (![bounds.minX, bounds.minY, bounds.minZ, bounds.maxX, bounds.maxY, bounds.maxZ].every(Number.isSafeInteger)) throw new RangeError("Clip bounds must be safe integers");
    if (bounds.minX > bounds.maxX || bounds.minY > bounds.maxY || bounds.minZ > bounds.maxZ) return;
    for (const { owner } of this.#pages.values(bounds)) visitClipped(owner, bounds, visit);
  }
  layerCount(y: number) {
    if (!Number.isSafeInteger(y)) return 0;
    return this.#layers.at(layerCoords(Math.floor(y / 16)))?.[y & 15] ?? 0;
  }
  forEachInLayer(y: number, visit: SceneBlockVisitor) {
    if (this.bounds && this.layerCount(y)) this.forEachInBounds({ ...this.bounds, minY: y, maxY: y }, visit);
  }
  /** Shares the occupied pages in one horizontal page band for layer-only replay. */
  pageBand(py: number, stop?: Stop) {
    const update = new RootUpdate(new ScenePageDirectory(), new ScenePageDirectory(), 0);
    if (this.bounds) {
      const minY = py * SCENE_PAGE_SIZE, maxY = minY + (SCENE_PAGE_SIZE - 1);
      for (const page of this.#pages.values({ ...this.bounds, minY, maxY })) {
        stop?.throwIfAborted();
        update.replace(page.owner.coords, scenePageKey(page.owner.coords), undefined, page);
      }
    }
    update.finish(stop);
    return new ScenePageRoot(update, this.token);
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

/** Exact cell comparison independent of runtime palette IDs or storage layout. */
export function sameHistoryPage(a: ReadonlyScenePage | null, b: ReadonlyScenePage | null, stop?: Stop): boolean {
  if (a === b) return true;
  if (!a || !b || a.nonEmptyCount !== b.nonEmptyCount || scenePageKey(a) !== scenePageKey(b)) return false;
  for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
    if (index % 256 === 0) stop?.throwIfAborted();
    const left = a.stateIdAt(index), right = b.stateIdAt(index);
    if (!left && !right) continue;
    if (!left || !right || a.stateForId(left) !== b.stateForId(right) || !sameBlock(a.blockAt(index), b.blockAt(index))) return false;
  }
  return true;
}

const pageCosts = new WeakMap<ReadonlyScenePage, number>();

/** Raw palette, compact cell layout, BE references and their uncompressed records. */
export function historyPageBytes(page: ReadonlyScenePage) {
  const cached = pageCosts.get(page);
  if (cached !== undefined) return cached;
  let bytes = 8;
  for (let id = 1; id <= page.paletteSize; id++) {
    bytes += 4;
    for (const char of page.stateForId(id)!) {
      const code = char.codePointAt(0)!;
      bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
  }
  const uniform = page.paletteSize === 1 && page.nonEmptyCount === SCENE_PAGE_VOLUME;
  bytes += uniform ? 2 : Math.min(page.nonEmptyCount * 4, page.paletteSize <= 255 ? SCENE_PAGE_VOLUME : 2 * SCENE_PAGE_VOLUME);
  const owner = ownScenePage(page)!.owner;
  const expected = { state: "" };
  for (const index of owner.occupiedIndices()) {
    expected.state = owner.stateForId(owner.stateIdAt(index))!;
    if (!owner.matches(index, expected)) bytes += 38;
  }
  bytes += owner.entityBytes;
  pageCosts.set(page, bytes);
  return bytes;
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
  for (const { after, position } of patch.cells) yield { ...position, state: after?.state ?? AIR, entity: after?.entity };
}

// Confirmed and editor revisions are nonnegative. Reserve negative draft revisions for candidate meshes.
let candidateDraftRevision = 0;

export function createCandidatePageRoot(base: ScenePageRoot, changes: readonly SceneBlock[], token: SceneQueryRevision, signal?: Stop) {
  candidateDraftRevision--;
  if (candidateDraftRevision === base.token.draftRevision) candidateDraftRevision--;
  return base.withChanges(changes, { ...token, draftRevision: candidateDraftRevision }, signal);
}
