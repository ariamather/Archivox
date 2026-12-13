import type { ScenePart } from "../../../packages/core/src/index.ts";
import { containsBuildPosition } from "@voxel/workflow-kernel/buildInspection";

function volume({ min, max }: ScenePart) {
  return (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
}

/** Resolve the nearest enclosing named box using the Structure panel's ordering. */
export function partHierarchy(parts: readonly ScenePart[]) {
  const byId = new Map(parts.map(part => [part.id, part]));
  const ranked = parts.map(part => ({ part, size: volume(part) })).sort((a, b) => {
    const order = b.size - a.size || a.part.name.localeCompare(b.part.name) || a.part.id.localeCompare(b.part.id);
    if (order || a.part.id === b.part.id) return order;
    return a.part.id < b.part.id ? -1 : 1;
  });
  const lastLarger = new Map<string, number>();
  let firstOfSize = 0;
  for (let i = 0; i < ranked.length; i++) {
    if (ranked[i].size !== ranked[i - 1]?.size) firstOfSize = i;
    lastLarger.set(ranked[i].part.id, firstOfSize - 1);
  }

  const parents = new Map<string, ScenePart | undefined>();
  function parentOf(part: ScenePart) {
    if (parents.has(part.id)) return parents.get(part.id);
    if (part.manual || part.parent !== undefined) {
      let ancestor = part.parent ? byId.get(part.parent) : undefined;
      const visited = new Set([part.id]);
      for (let cursor = ancestor; cursor; cursor = cursor.parent ? byId.get(cursor.parent) : undefined) {
        if (visited.has(cursor.id)) { ancestor = undefined; break; }
        visited.add(cursor.id);
      }
      parents.set(part.id, ancestor);
      return ancestor;
    }
    if (part.id.startsWith("voxel-part:")) {
      const end = part.id.lastIndexOf("/");
      const explicit = end >= 0 ? byId.get(part.id.slice(0, end)) : undefined;
      parents.set(part.id, explicit);
      return explicit;
    }
    let parent: ScenePart | undefined;
    for (let i = lastLarger.get(part.id) ?? -1; i >= 0; i--) {
      const candidate = ranked[i].part;
      if (!candidate.manual && containsBuildPosition(candidate, part.min) && containsBuildPosition(candidate, part.max)) {
        parent = candidate;
        break;
      }
    }
    parents.set(part.id, parent);
    return parent;
  }

  return { ordered: ranked.map(({ part }) => part), parentOf };
}
