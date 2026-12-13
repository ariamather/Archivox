import type { SceneHistorySnapshot } from "../../../packages/core/src/index.ts";
import type { PortableRecipe } from "../../../packages/project-file/src/index.ts";

export function portableProgramState(snapshot: SceneHistorySnapshot, records?: readonly PortableRecipe[]) {
  if (!records?.length) return undefined;
  const markers = new Set(snapshot.entryMeta?.map(entry => entry.meta.marker));
  const recipes = records.filter(record => markers.has(record.marker)).map(({ marker, recipe }) => ({ marker, recipe }));
  return recipes.length ? recipes : undefined;
}
