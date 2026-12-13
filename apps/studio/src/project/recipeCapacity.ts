import type { SceneHistory } from "../../../../packages/core/src/index.ts";
import {
  maxRecipeCount, maxRecipeSourceCharacters, measureProjectedRecipe, type PortableProject, type PortableRecipe,
} from "../../../../packages/project-file/src/index.ts";
import type { ProjectHead } from "../projectPersistenceProtocol.ts";
import type { ProjectRecord } from "../storage.ts";
import { previewMeasurement, type PayloadBudget, type sceneProjection } from "./capacity.ts";

type Size = PortableProject["size"];
type Mode = "full" | "current";

type RecipeMeasurement = ReturnType<typeof measureProjectedRecipe>;
interface RecipeCache {
  baseId: string;
  size: Size;
  stateId: ProjectHead["programStateId"];
  markers: Set<string>;
  bytes: Map<string, RecipeMeasurement>;
}
const recipeSizes = new WeakMap<SceneHistory, RecipeCache>();
function savedRecipeSizes(history: SceneHistory, head: ProjectHead, size: Size, saved: ReadonlyMap<string, PortableRecipe>) {
  let cache = recipeSizes.get(history);
  if (!cache || cache.baseId !== head.baseId || cache.size.width > size.width ||
      cache.size.height > size.height || cache.size.length > size.length) {
    cache = { baseId: head.baseId, size, stateId: head.programStateId, markers: new Set(saved.keys()), bytes: new Map() };
    recipeSizes.set(history, cache);
  }
  if (cache.stateId !== head.programStateId) {
    // A program append preserves saved records by their unique preview markers and drops the redo suffix.
    // An independent attachment replacement has no such continuity.
    const appended = history.entryMeta(history.version)?.marker;
    if (!appended || !saved.has(appended) || cache.markers.has(appended)) cache.bytes.clear();
    else for (const marker of cache.bytes.keys()) if (!saved.has(marker)) cache.bytes.delete(marker);
    cache.markers = new Set(saved.keys());
    cache.stateId = head.programStateId;
  }
  cache.size = { ...size };
  return cache.bytes;
}
export function projectedRecipeSizes(history: SceneHistory, head: ProjectHead, size: Size,
  saved: ReadonlyMap<string, PortableRecipe>, records: Iterable<PortableRecipe>, retainsRecipe: (marker: string) => boolean,
  currentMarker?: string) {
  const cache = savedRecipeSizes(history, head, size, saved);
  const seen = new Set<string>();
  let sourceCharacters = 0;
  const recipeTotals = {
    full: { bytes: 0, containers: 1, depth: 1, unmeasured: false }, current: { bytes: 0, containers: 1, depth: 1, unmeasured: false },
  };
  for (const record of records) {
    if (!retainsRecipe(record.marker)) continue;
    const persisted = saved.get(record.marker) === record;
    let bytes = persisted ? cache.get(record.marker) : undefined;
    if (bytes === undefined) {
      bytes = previewMeasurement(() => measureProjectedRecipe(record, size));
      if (bytes && persisted) cache.set(record.marker, bytes);
    }
    sourceCharacters += bytes?.sourceCharacters ?? 0;
    if (seen.has(record.marker)) recipeTotals.full.unmeasured = recipeTotals.current.unmeasured = true;
    seen.add(record.marker);
    for (const mode of ["full", "current"] as const) {
      if (mode === "current" && record.marker !== currentMarker) continue;
      if (!bytes) {
        recipeTotals[mode].unmeasured = true;
        continue;
      }
      recipeTotals[mode].bytes += bytes.bytes + 1;
      recipeTotals[mode].containers += bytes.containers;
      recipeTotals[mode].depth = Math.max(recipeTotals[mode].depth, bytes.depth + 1);
    }
  }
  if (seen.size > maxRecipeCount || sourceCharacters > maxRecipeSourceCharacters) recipeTotals.full.unmeasured = true;
  return recipeTotals;
}

export function addRecipeBudget(payload: PayloadBudget, totals: ReturnType<typeof projectedRecipeSizes>[Mode], identity: string) {
  if (!totals.bytes && !totals.unmeasured) return;
  payload.identity.entries["recipes.json"] = identity;
  if (!totals.unmeasured) payload.entryBytes!["recipes.json"] = 1 + totals.bytes;
  payload.structure = { "recipes.json": totals };
}

interface OpenRecipes {
  records: PortableRecipe[];
  saved: Map<string, PortableRecipe>;
  projection?: { markerSetVersion: object; selection: string; identity: string; sizes: ReturnType<typeof projectedRecipeSizes> };
}
const recipesByHead = new WeakMap<ProjectHead, OpenRecipes>();

export function openedRecipes(head: ProjectHead) {
  return recipesByHead.get(head);
}

export function rememberOpenRecipes(head: ProjectHead, records: ProjectRecord["programState"]) {
  if (!head.programStateId || !records || recipesByHead.has(head)) return;
  const recipes = structuredClone(records.map(({ marker, recipe }) => ({ marker, recipe })));
  recipesByHead.set(head, { records: recipes, saved: new Map(recipes.map(record => [record.marker, record])) });
}

export function recipeProjection(head: ProjectHead, history: SceneHistory, recipes: OpenRecipes, scene: ReturnType<typeof sceneProjection>) {
  const { input, markerSetVersion, currentMarker, retainsRecipe } = scene;
  const selection = JSON.stringify([input.size, currentMarker]);
  const cached = recipes.projection;
  if (cached?.markerSetVersion === markerSetVersion && cached.selection === selection) return cached;
  const sizes = projectedRecipeSizes(history, head, input.size, recipes.saved, recipes.records, retainsRecipe, currentMarker);
  return recipes.projection = { markerSetVersion, selection, identity: head.programStateId + ":" + crypto.randomUUID(), sizes };
}

export function inheritOpenRecipes(source: ProjectHead, head: ProjectHead) {
  const recipes = recipesByHead.get(source);
  if (recipes && head.programStateId === source.programStateId) recipesByHead.set(head, recipes);
}
