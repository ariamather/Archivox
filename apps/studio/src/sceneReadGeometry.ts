import type { SceneBlock, SceneQueryHandle } from "../../../packages/core/src/index.ts";

export type ReadGeometry = { query?: SceneQueryHandle; blocks?: readonly SceneBlock[] };
export function visitGeometry(source: ReadGeometry, visit: (block: SceneBlock) => void) {
  if (source.query) source.query.forEachBlock(visit);
  else source.blocks!.forEach(visit);
}

/** Page handles are revision-specific. Presentation-only publications keep the same handle. */
export function memoizeQuerySample<S extends object, T>(measure: (source: S) => T) {
  const summaries = new WeakMap<SceneQueryHandle, T>();
  return (source: S) => {
    const query = (source as ReadGeometry).query;
    if (!query) return measure(source);
    let summary = summaries.get(query);
    if (summary === undefined) {
      summary = measure(source);
      summaries.set(query, summary);
    }
    return summary;
  };
}

const air = /^(?:minecraft:)?(?:air|cave_air|void_air)$/u;
export const isAir = (state: string) => air.test(state.split("[", 1)[0]);
function support(state?: string) {
  if (state === undefined || isAir(state)) return;
  const id = state.split("[", 1)[0];
  return id !== "minecraft:water" && id !== "minecraft:lava";
}
export function walkOccupancy(scene: ReadGeometry, key: (x: number, y: number, z: number) => number,
  inside: (x: number, y: number, z: number) => boolean) {
  const query = scene.query;
  if (query) return (x: number, y: number, z: number) => inside(x, y, z) ? support(query.blockAt(x, y, z)?.state) : undefined;
  const cells = new Map<number, boolean>();
  visitGeometry(scene, ({ x, y, z, state }) => {
    const solid = support(state);
    if (inside(x, y, z) && solid !== undefined) cells.set(key(x, y, z), solid);
  });
  return (x: number, y: number, z: number) => cells.get(key(x, y, z));
}

export function equalWriteMask(left?: ReadonlySet<string>, right?: ReadonlySet<string>) {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const key of left) if (!right.has(key)) return false;
  return true;
}
