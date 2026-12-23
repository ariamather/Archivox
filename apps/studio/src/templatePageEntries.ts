import { scenePageCoords, scenePageCoordsFromKey, scenePageKey, scenePageLocalIndex, scenePagePosition,
  type Position, type ScenePageCoords, type ScenePageKey } from "../../../packages/core/src/index.ts";

export type TemplatePageEntries<Entry> = ReadonlyMap<ScenePageKey, ReadonlyMap<number, Entry>>;

function pageKey({ x, y, z }: Position) {
  return scenePageKey(scenePageCoords(x, y, z));
}

export function templatePageEntry<Entry>(pages: TemplatePageEntries<Entry>, position: Position) {
  return pages.get(pageKey(position))?.get(scenePageLocalIndex(position.x, position.y, position.z));
}

export function templatePageEntryAt<Entry>(pages: TemplatePageEntries<Entry>, page: ScenePageCoords, index: number) {
  return pages.get(scenePageKey(page))?.get(index);
}

export function* templatePagePositions(pages: TemplatePageEntries<unknown>) {
  for (const [key, page] of pages) {
    const coords = scenePageCoordsFromKey(key);
    for (const index of page.keys()) yield scenePagePosition(coords, index);
  }
}

/** Populate an unpublished directory and its leaves in place. */
export function addTemplatePageEntry<Entry>(pages: Map<ScenePageKey, Map<number, Entry>>, position: Position, entry: Entry) {
  const key = pageKey(position);
  let page = pages.get(key);
  if (!page) pages.set(key, page = new Map());
  page.set(scenePageLocalIndex(position.x, position.y, position.z), entry);
}

/** Apply net replacements, sharing the directory and leaves that were not changed. */
export function replaceTemplatePageEntries<Entry>(pages: TemplatePageEntries<Entry>,
  changes: Iterable<readonly [Position, Entry | undefined]>): TemplatePageEntries<Entry> {
  const edited = new Map<ScenePageKey, Map<number, Entry>>();
  for (const [position, entry] of changes) {
    const key = pageKey(position);
    const index = scenePageLocalIndex(position.x, position.y, position.z);
    let page = edited.get(key);
    const current = page ?? pages.get(key);
    if (current?.get(index) === entry) continue;
    if (!page) edited.set(key, page = new Map(current));
    if (entry === undefined) page.delete(index);
    else page.set(index, entry);
  }
  if (!edited.size) return pages;
  const next = new Map(pages);
  for (const [key, page] of edited) {
    if (page.size) next.set(key, page);
    else next.delete(key);
  }
  return next;
}
