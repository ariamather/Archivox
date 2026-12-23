import type { SceneBlock } from "./index.ts";
import { SCENE_PAGE_SHIFT, SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePagePosition, type ClipBounds, type ReadonlyScenePage,
  type SceneBlockVisitor, type ScenePageAxis, type ScenePageCoords, type ScenePageDirection, type ScenePageSnapshot } from "./renderProtocol.ts";
import { AIR, sameEntity, type BlockValue } from "./sceneValues.ts";

const MAX_UINT8_ID = 255;
const LAYER_SIZE = SCENE_PAGE_SIZE ** 2;
const LOCAL_MASK = SCENE_PAGE_SIZE - 1;
// Hysteresis keeps pages near the cutoff from switching storage on successive edits.
const SPARSE_PROMOTION_COUNT = 64;
const SPARSE_DEMOTION_COUNT = 32;

export interface ScenePageSource {
  forEachBlock(visit: SceneBlockVisitor): void;
}

export type SealedScenePage = Readonly<{
  owner: ScenePage;
  view: ReadonlyScenePage;
  bounds: ClipBounds;
  layerCounts: readonly number[];
}>;

const sealedPages = new WeakMap<ReadonlyScenePage, SealedScenePage>();
const permanent = () => {};

export class ScenePage {
  readonly coords: ScenePageCoords;
  readonly #palette: string[] = [];
  readonly #ids = new Map<string, number>();
  readonly #stateCounts: number[] = [];
  #nonEmptyCount = 0;
  // A full uniform page has no state buffer. Sparse pages keep only occupied indices.
  #storage: Map<number, number> | Uint8Array | Uint16Array | undefined = new Map();
  #wasSparse = true;
  #entities?: Map<number, Uint8Array>;
  #sealed?: SealedScenePage;

  constructor(coords: ScenePageCoords) {
    const { px, py, pz } = coords;
    this.coords = Object.freeze({ px, py, pz });
  }

  static fromSnapshot(snapshot: ScenePageSnapshot): ScenePage {
    const { palette, stateIds, entities, nonEmptyCount } = snapshot;
    if (!(stateIds instanceof Uint8Array || stateIds instanceof Uint16Array) || stateIds.length !== SCENE_PAGE_VOLUME ||
        palette.length > SCENE_PAGE_VOLUME || new Set(palette).size !== palette.length ||
        !palette.every(state => typeof state === "string" && state !== "" && state !== AIR)) {
      throw new RangeError("Invalid scene page dictionary or state buffer");
    }
    const page = new ScenePage(snapshot);
    const entityByIndex = new Map<number, Uint8Array>();
    for (const { index, bytes } of entities ?? []) {
      checkLocalIndex(index);
      if (!stateIds[index] || entityByIndex.has(index) || !(bytes instanceof Uint8Array)) {
        throw new RangeError("Invalid scene page block entity");
      }
      entityByIndex.set(index, bytes);
    }
    for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
      const id = stateIds[index];
      if (id === 0) continue;
      const state = palette[id - 1];
      if (state === undefined) throw new RangeError("Invalid scene page state ID");
      page.set(index, state, entityByIndex.get(index));
    }
    if (page.nonEmptyCount !== nonEmptyCount) throw new RangeError("Invalid scene page occupancy");
    return page;
  }

  get nonEmptyCount() { return this.#nonEmptyCount; }
  get paletteSize() { return this.#palette.length; }
  stateForId(id: number) { return this.#palette[id - 1]; }

  get storageKind() {
    if (this.#storage === undefined) return "uniform";
    if (this.#storage instanceof Map) return "sparse";
    return this.#storage instanceof Uint8Array ? "uint8" : "uint16";
  }

  get stateBytes() {
    return ArrayBuffer.isView(this.#storage) ? this.#storage.byteLength : 0;
  }

  get hasEntities() { return !!this.#entities; }

  get entityBytes() {
    let total = 0;
    if (this.#entities) for (const bytes of this.#entities.values()) total += bytes.byteLength;
    return total;
  }

  entityByteLengthAt(index: number): number {
    checkLocalIndex(index);
    return this.#entities?.get(index)?.byteLength ?? 0;
  }

  clone(): ScenePage {
    const copy = new ScenePage(this.coords);
    copy.#palette.push(...this.#palette);
    copy.#stateCounts.push(...this.#stateCounts);
    for (const [state, id] of this.#ids) copy.#ids.set(state, id);
    copy.#nonEmptyCount = this.#nonEmptyCount;
    copy.#storage = this.#storage instanceof Map ? new Map(this.#storage) : this.#storage?.slice();
    copy.#wasSparse = this.#wasSparse;
    // Stored entity bytes are owned and are always replaced as a unit.
    if (this.#entities) copy.#entities = new Map(this.#entities);
    return copy;
  }

  stateIdAt(index: number): number {
    if (this.#storage === undefined) return 1;
    return this.#storage instanceof Map ? this.#storage.get(index) ?? 0 : this.#storage[index];
  }

  copyStateIds(axis?: ScenePageAxis, direction?: ScenePageDirection): Uint8Array | Uint16Array {
    if (axis === undefined && direction === undefined) return this.#denseStateIds();
    if ((axis !== "x" && axis !== "y" && axis !== "z") || (direction !== -1 && direction !== 1)) {
      throw new RangeError("Invalid scene page face");
    }
    const ids = this.#palette.length <= MAX_UINT8_ID ? new Uint8Array(LAYER_SIZE) : new Uint16Array(LAYER_SIZE);
    const storage = this.#storage;
    if (storage === undefined) return ids.fill(1);

    const edge = direction === 1 ? LOCAL_MASK : 0;
    const start = edge * (axis === "x" ? 1 : axis === "y" ? LAYER_SIZE : SCENE_PAGE_SIZE);
    const stride = axis === "x" ? SCENE_PAGE_SIZE : 1;
    const rowStride = axis === "y" ? SCENE_PAGE_SIZE : LAYER_SIZE;
    const sparse = storage instanceof Map;
    if (axis === "y" && !sparse) {
      ids.set(storage.subarray(start, start + LAYER_SIZE));
      return ids;
    }
    let dest = 0;
    for (let row = 0; row < SCENE_PAGE_SIZE; row++) {
      let cell = start + row * rowStride;
      for (let col = 0; col < SCENE_PAGE_SIZE; col++, cell += stride) {
        ids[dest++] = sparse ? storage.get(cell) ?? 0 : storage[cell];
      }
    }
    return ids;
  }

  blockAt(index: number): SceneBlock | undefined {
    const id = this.stateIdAt(index);
    return id === 0 ? undefined : this.#readBlock(index, id);
  }

  #readBlock(index: number, id: number): SceneBlock {
    const position = scenePagePosition(this.coords, index);
    const block = { ...position, state: this.#palette[id - 1] };
    const entity = this.#entities?.get(index);
    return entity === undefined ? block : { ...block, entity: new Uint8Array(entity) };
  }

  matches(index: number, expected: BlockValue | undefined): boolean {
    const id = this.stateIdAt(index);
    if (expected === undefined) return id === 0;
    if (id === 0 || this.#palette[id - 1] !== expected.state) return false;
    return sameEntity(this.#entities?.get(index), expected.entity);
  }

  set(index: number, state: string | undefined, entity: ArrayLike<number> | undefined): number {
    if (this.#sealed) throw new Error("Cannot write to a sealed scene page");
    checkLocalIndex(index);
    const oldId = this.stateIdAt(index);
    let id = state === undefined ? 0 : this.#ids.get(state);
    if (id === undefined) {
      if (oldId !== 0 && this.#stateCounts[oldId - 1] === 1) {
        this.#ids.delete(this.#palette[oldId - 1]);
        this.#palette[oldId - 1] = state!;
        id = oldId;
      } else {
        id = this.#palette.push(state!);
        this.#stateCounts.push(0);
      }
      this.#ids.set(state!, id);
    }

    const delta = Number(id !== 0) - Number(oldId !== 0);
    if (id !== oldId) {
      this.#writeId(index, id);
      this.#nonEmptyCount += delta;
      if (id !== 0) this.#stateCounts[id - 1]++;
      if (oldId !== 0 && --this.#stateCounts[oldId - 1] === 0) this.#removeState(oldId);
    }
    if (entity !== undefined && id !== 0) {
      (this.#entities ??= new Map()).set(index, new Uint8Array(entity));
    } else if (this.#entities?.delete(index) && this.#entities.size === 0) {
      this.#entities = undefined;
    }
    return delta;
  }

  #writeId(index: number, id: number): void {
    if (this.#storage === undefined) this.#storage = new Uint8Array(SCENE_PAGE_VOLUME).fill(1);
    if (this.#storage instanceof Map) {
      if (id === 0) this.#storage.delete(index);
      else this.#storage.set(index, id);
      if (this.#storage.size > SPARSE_PROMOTION_COUNT) this.#storage = this.#denseStateIds();
      return;
    }
    if (id > MAX_UINT8_ID && this.#storage instanceof Uint8Array) this.#storage = new Uint16Array(this.#storage);
    this.#storage[index] = id;
  }

  #removeState(id: number): void {
    const lastId = this.#palette.length;
    const state = this.#palette[lastId - 1];
    this.#ids.delete(this.#palette[id - 1]);
    if (lastId !== id) {
      this.#palette[id - 1] = state;
      this.#ids.set(state, id);
      this.#stateCounts[id - 1] = this.#stateCounts[lastId - 1];
      const storage = this.#storage!;
      if (storage instanceof Map) {
        for (const [index, value] of storage) if (value === lastId) storage.set(index, id);
      } else {
        for (let index = 0; index < storage.length; index++) if (storage[index] === lastId) storage[index] = id;
      }
    }
    this.#palette.pop();
    this.#stateCounts.pop();
  }

  compact(): void {
    if (this.#sealed) return;
    // Take the hysteresis decision once per batch, using the last compacted representation.
    const sparseLimit = this.#wasSparse ? SPARSE_PROMOTION_COUNT : SPARSE_DEMOTION_COUNT;
    if (this.#nonEmptyCount === SCENE_PAGE_VOLUME && this.#palette.length === 1) {
      this.#storage = undefined;
    } else if (this.#nonEmptyCount <= sparseLimit &&
        this.#storage !== undefined && !(this.#storage instanceof Map)) {
      const sparse = new Map<number, number>();
      for (let index = 0; index < this.#storage.length; index++) {
        if (this.#storage[index] !== 0) sparse.set(index, this.#storage[index]);
      }
      this.#storage = sparse;
    } else if (this.#storage instanceof Uint16Array && this.#palette.length <= MAX_UINT8_ID) {
      this.#storage = new Uint8Array(this.#storage);
    }
    this.#wasSparse = this.#storage instanceof Map;
  }

  seal(): SealedScenePage | undefined {
    if (!this.#nonEmptyCount) return undefined;
    if (this.#sealed) return this.#sealed;
    this.compact();
    const { bounds, layerCounts } = pageSummary(this);
    const view = readonlyScenePage(this, permanent);
    this.#sealed = Object.freeze({ owner: this, view, bounds, layerCounts });
    sealedPages.set(view, this.#sealed);
    Object.freeze(this);
    return this.#sealed;
  }

  *occupiedIndices(): Iterable<number> {
    if (this.#storage instanceof Map) yield* this.#storage.keys();
    else for (let index = 0; index < SCENE_PAGE_VOLUME; index++) if (this.stateIdAt(index)) yield index;
  }

  forEachBlock(visit: SceneBlockVisitor): void {
    if (this.#storage instanceof Map) {
      for (const [index, id] of this.#storage) visit(this.#readBlock(index, id));
    } else {
      this.visitRange(0, SCENE_PAGE_VOLUME, visit);
    }
  }

  /** Visits one contiguous run of local indices, with an exclusive end. */
  visitRange(start: number, end: number, visit: SceneBlockVisitor): void {
    for (let index = start; index < end; index++) {
      const id = this.stateIdAt(index);
      if (id !== 0) visit(this.#readBlock(index, id));
    }
  }

  #denseStateIds(): Uint8Array | Uint16Array {
    const ids = this.#palette.length <= MAX_UINT8_ID
      ? new Uint8Array(SCENE_PAGE_VOLUME)
      : new Uint16Array(SCENE_PAGE_VOLUME);
    if (this.#storage === undefined) ids.fill(1);
    else if (this.#storage instanceof Map) {
      for (const [index, id] of this.#storage) ids[index] = id;
    } else ids.set(this.#storage);
    return ids;
  }

  exportSnapshot(): ScenePageSnapshot {
    return {
      ...this.coords,
      nonEmptyCount: this.#nonEmptyCount,
      palette: this.#palette.slice(),
      stateIds: this.#denseStateIds(),
      ...(this.#entities && {
        entities: [...this.#entities].map(([index, bytes]) => ({ index, bytes: new Uint8Array(bytes) })),
      }),
    };
  }
}

/** Share a sealed page. Borrowed or external views are imported into new storage. */
export function ownScenePage(view: ReadonlyScenePage): SealedScenePage | undefined {
  return sealedPages.get(view) ?? ScenePage.fromSnapshot(view.exportSnapshot()).seal();
}

function pageSummary(page: ScenePage) {
  const first = scenePagePosition(page.coords, 0);
  const layerCounts = Array<number>(SCENE_PAGE_SIZE).fill(0);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  if (page.nonEmptyCount === SCENE_PAGE_VOLUME) {
    layerCounts.fill(LAYER_SIZE);
    ({ x: minX, y: minY, z: minZ } = first);
    maxX = minX + LOCAL_MASK;
    maxY = minY + LOCAL_MASK;
    maxZ = minZ + LOCAL_MASK;
  } else {
    for (const index of page.occupiedIndices()) {
      const ly = index >> (2 * SCENE_PAGE_SHIFT);
      const x = first.x + (index & LOCAL_MASK), y = first.y + ly, z = first.z + ((index >> SCENE_PAGE_SHIFT) & LOCAL_MASK);
      layerCounts[ly]++;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
      minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
    }
  }
  if (![minX, minY, minZ, maxX, maxY, maxZ].every(Number.isSafeInteger)) {
    throw new RangeError("Scene coordinates must be safe integers");
  }
  return { bounds: Object.freeze({ minX, minY, minZ, maxX, maxY, maxZ }), layerCounts: Object.freeze(layerCounts) };
}

function checkLocalIndex(index: number): void {
  if (!Number.isInteger(index) || index < 0 || index >= SCENE_PAGE_VOLUME) throw new RangeError("Invalid scene page index");
}

export function readonlyScenePage(page: ScenePage, check: () => void): ReadonlyScenePage {
  return Object.freeze({
    get px() { check(); return page.coords.px; },
    get py() { check(); return page.coords.py; },
    get pz() { check(); return page.coords.pz; },
    get nonEmptyCount() { check(); return page.nonEmptyCount; },
    get paletteSize() { check(); return page.paletteSize; },
    get hasEntities() { check(); return page.hasEntities; },
    stateIdAt(index: number) {
      check();
      checkLocalIndex(index);
      return page.stateIdAt(index);
    },
    stateForId(id: number) {
      check();
      return page.stateForId(id);
    },
    copyStateIds(axis?: ScenePageAxis, direction?: ScenePageDirection) {
      check();
      return page.copyStateIds(axis, direction);
    },
    entityByteLengthAt(index: number) {
      check();
      return page.entityByteLengthAt(index);
    },
    blockAt(index: number) {
      check();
      checkLocalIndex(index);
      return page.blockAt(index);
    },
    exportSnapshot() {
      check();
      return page.exportSnapshot();
    },
  });
}
