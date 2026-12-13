import { SCENE_PAGE_SIZE, scenePageCoords, scenePageCoordsFromKey, scenePageLocalIndex,
  type ReadonlyScenePage, type SceneBlock, type SceneQueryHandle } from "../../../packages/core/src/index.ts";
import type { BuildVolume } from "@voxel/workflow-kernel/buildInspection";

const ascending = (a: number, b: number) => a - b;

function* intersectingPages(query: SceneQueryHandle, { min, max }: BuildVolume) {
  const first = scenePageCoords(min.x, min.y, min.z), last = scenePageCoords(max.x, max.y, max.z);
  const volume = (last.px - first.px + 1) * (last.py - first.py + 1) * (last.pz - first.pz + 1);
  // Small boxes need only direct page lookups. Wide boxes may span arbitrarily large empty distances.
  if (volume <= 64) {
    for (let x = first.px; x <= last.px; x++) for (let y = first.py; y <= last.py; y++) {
      for (let z = first.pz; z <= last.pz; z++) {
        const page = query.pageAt(x, y, z);
        if (page) yield page;
      }
    }
    return;
  }
  for (const key of query.pageKeys()) {
    const { px, py, pz } = scenePageCoordsFromKey(key);
    if (px >= first.px && px <= last.px && py >= first.py && py <= last.py && pz >= first.pz && pz <= last.pz) {
      yield query.pageAt(px, py, pz)!;
    }
  }
}

function groupPages(query: SceneQueryHandle, box: BuildVolume) {
  const columns = new Map<number, Map<number, ReadonlyScenePage[]>>();
  for (const page of intersectingPages(query, box)) {
    const column = columns.get(page.px) ?? new Map<number, ReadonlyScenePage[]>();
    const row = column.get(page.py) ?? [];
    row.push(page);
    column.set(page.py, row);
    columns.set(page.px, column);
  }
  return columns;
}

function* axis(page: number, min: number, max: number) {
  const start = page * SCENE_PAGE_SIZE;
  for (let pos = Math.max(start, min); pos <= Math.min(start + SCENE_PAGE_SIZE - 1, max); pos++) yield pos;
}

/** Order the occupied page rows, count palette IDs, and retain block states only in the requested window. */
export function readQueryRegion(query: SceneQueryHandle, box: BuildVolume, offset: number, limit: number) {
  const { min, max } = box;
  const columns = groupPages(query, box);
  const selected: SceneBlock[] = [];
  let total = 0;
  for (const px of [...columns.keys()].sort(ascending)) {
    const column = columns.get(px)!;
    const ordered = [...column.keys()].sort(ascending).map(py => ({
      py, pages: column.get(py)!.sort((a, b) => a.pz - b.pz),
    }));
    for (const x of axis(px, min.x, max.x)) for (const { py, pages } of ordered) {
      for (const y of axis(py, min.y, max.y)) for (const page of pages) {
        for (const z of axis(page.pz, min.z, max.z)) {
          const id = page.stateIdAt(scenePageLocalIndex(x, y, z));
          if (!id) continue;
          if (total >= offset && selected.length < limit) selected.push({ x, y, z, state: page.stateForId(id)! });
          total++;
        }
      }
    }
  }
  return { total, selected };
}
