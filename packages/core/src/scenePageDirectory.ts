import { scenePageCoordsFromKey, scenePageKey, type ClipBounds, type ScenePageCoords, type ScenePageKey } from "./renderProtocol.ts";

// Compressed octree. A branch exists only where occupied page coordinates diverge.
// Bias signed page coordinates before taking octants (voxel positions are safe integers).
const bias = 2 ** 49;
type Leaf<V> = { level: 0; coords: ScenePageCoords; value: V; size: number; bounds?: ClipBounds };
type Branch<V> = { level: number; coords: ScenePageCoords; children: readonly Node<V>[]; size: number; bounds?: ClipBounds };
type Node<V> = Leaf<V> | Branch<V>;

export function validScenePageCoords({ px, py, pz }: ScenePageCoords): boolean {
  return [px, py, pz].every(n => Number.isInteger(n) && n >= -bias && n < bias);
}

function tile(value: number, width: number) {
  return Math.floor((value + bias) / width);
}

function sameTile(a: ScenePageCoords, b: ScenePageCoords, level: number) {
  const width = 2 ** level;
  return tile(a.px, width) === tile(b.px, width) && tile(a.py, width) === tile(b.py, width) &&
    tile(a.pz, width) === tile(b.pz, width);
}

function union(a: ClipBounds | undefined, b: ClipBounds | undefined) {
  if (!a || !b) return a ?? b;
  return Object.freeze({ minX: Math.min(a.minX, b.minX), maxX: Math.max(a.maxX, b.maxX),
    minY: Math.min(a.minY, b.minY), maxY: Math.max(a.maxY, b.maxY),
    minZ: Math.min(a.minZ, b.minZ), maxZ: Math.max(a.maxZ, b.maxZ) });
}

function branch<V>(level: number, children: Node<V>[]): Node<V> | undefined {
  if (children.length < 2) return children[0];
  let size = 0, bounds: ClipBounds | undefined;
  for (const child of children) {
    size += child.size;
    bounds = union(bounds, child.bounds);
  }
  return { level, children, coords: children[0].coords, size, bounds };
}

function replace<V>(node: Node<V> | undefined, at: ScenePageCoords, leaf: Leaf<V> | undefined): Node<V> | undefined {
  if (!node) return leaf;
  let level = node.level;
  while (!sameTile(node.coords, at, level)) level++;
  if (level !== node.level) return leaf ? branch(level, [node, leaf]) : node;
  if (!("children" in node)) return leaf;
  const index = node.children.findIndex(child => sameTile(child.coords, at, level - 1));
  const current = node.children[index];
  const next = replace(current, at, leaf);
  if (next === current) return node;
  const children = node.children.slice();
  if (index < 0) children.push(next!);
  else if (next) children[index] = next;
  else children.splice(index, 1);
  return branch(level, children);
}

function intersects(a: ClipBounds, b: ClipBounds) {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY &&
    a.minZ <= b.maxZ && a.maxZ >= b.minZ;
}

function* leaves<V>(node?: Node<V>, bounds?: ClipBounds): Generator<Leaf<V>> {
  if (!node || bounds && node.bounds && !intersects(node.bounds, bounds)) return;
  if ("children" in node) {
    for (const child of node.children) yield* leaves(child, bounds);
  } else yield node;
}

/** Persistent page-key map. Writes copy at most eight child references per directory level. */
export class ScenePageDirectory<V> implements ReadonlyMap<ScenePageKey, V> {
  #node?: Node<V>;
  constructor() { Object.freeze(this); }
  get size() { return this.#node?.size ?? 0; }
  get bounds() { return this.#node?.bounds; }

  withPage(coords: ScenePageCoords, value: V | undefined, bounds?: ClipBounds) {
    if (!validScenePageCoords(coords)) throw new RangeError("Invalid page coordinates");
    const ownedBounds = bounds && Object.freeze({ ...bounds });
    const leaf = value === undefined ? undefined : { level: 0 as const, coords: Object.freeze({ ...coords }), value, size: 1, bounds: ownedBounds };
    const node = replace(this.#node, coords, leaf);
    if (node === this.#node) return this;
    const next = new ScenePageDirectory<V>();
    next.#node = node;
    return next;
  }

  at(coords: ScenePageCoords): V | undefined {
    let node = this.#node;
    while (node && "children" in node) {
      const level = node.level - 1;
      node = node.children.find(child => sameTile(child.coords, coords, level));
    }
    return node && node.coords.px === coords.px && node.coords.py === coords.py && node.coords.pz === coords.pz ? node.value : undefined;
  }

  get(key: ScenePageKey) { return this.at(scenePageCoordsFromKey(key)); }
  has(key: ScenePageKey) { return this.get(key) !== undefined; }
  *entries(): Generator<[ScenePageKey, V]> {
    for (const leaf of leaves(this.#node)) yield [scenePageKey(leaf.coords), leaf.value];
  }
  *keys(): Generator<ScenePageKey, undefined> { for (const leaf of leaves(this.#node)) yield scenePageKey(leaf.coords); }
  *values(bounds?: ClipBounds): Generator<V, undefined> { for (const leaf of leaves(this.#node, bounds)) yield leaf.value; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(visit: (value: V, key: ScenePageKey, map: ReadonlyMap<ScenePageKey, V>) => void, thisArg?: unknown) {
    for (const [key, value] of this) visit.call(thisArg, value, key, this);
  }
}
