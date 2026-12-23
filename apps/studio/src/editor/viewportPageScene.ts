import { type Position, type SceneBlock, type SceneCellChange, type ScenePageKey } from "../../../../packages/core/src/index.ts";
import { encodeBlock } from "../../../../packages/core/src/sceneOverlay.ts";
import { pageSceneFromRoot, previewTemplateCells, sceneCellEffects, type PageScene } from "../projectSceneProjection.ts";

type Preview = { source: PageScene; changes: readonly SceneBlock[]; coveredPages: Iterable<ScenePageKey>; revision: number };
const previews = new WeakMap<PageScene, Preview>();
let previewRevision = Number.MIN_SAFE_INTEGER;

function previewEffects(source: PageScene, root: PageScene["pageRoot"], changes: readonly SceneBlock[], earlier: PageScene) {
  const prior = previews.get(earlier);
  const base = prior?.source ?? earlier;
  const baseEffects = base !== source ? source.effectsSince(base) : undefined;
  if (base !== source && !baseEffects) return;
  const cells: SceneCellChange[] = [];
  const collect = (position: Position) => {
    const { x, y, z } = position;
    const before = earlier.query.blockAt(x, y, z), after = root.blockAt(x, y, z);
    cells.push({ position: { x, y, z }, before: before && encodeBlock(before), after: after && encodeBlock(after) });
  };
  for (const cell of baseEffects?.cells ?? []) collect(cell.position);
  for (const cell of prior?.changes ?? []) collect(cell);
  for (const cell of changes) collect(cell);
  return sceneCellEffects(cells);
}

/** Circuit and workflow previews own Core pages for their touched cells and share the other pages. */
export function overlayPageScene(source: PageScene, changes: readonly SceneBlock[], previous?: PageScene): PageScene {
  const prior = previous && previews.get(previous);
  if (previous && prior?.source === source && prior.changes === changes) return previous;
  if (!changes.length && !prior) return source;

  const token = source.query.token;
  const root = changes.length ? source.pageRoot.withChanges(changes, token) : source.pageRoot;
  const coveredPages = changes.length ? root.changedPageKeys() : [];
  const effectsSince = (earlier: PageScene) => previewEffects(source, root, changes, earlier);
  const effects = previous && effectsSince(previous);
  // A shared source directory also permits template reuse after a cold geometry transition.
  const sharedSource = prior && prior.source.templateCells === source.templateCells;
  const templateBase = effects || sharedSource ? previous?.templateCells : undefined;
  const templatePages = effects?.dirtyPages ?? (sharedSource ? new Set([...prior.coveredPages, ...coveredPages]) : coveredPages);
  const templateCells = previewTemplateCells(root, source.templateCells, coveredPages, templateBase, templatePages);
  const revision = changes.length ? prior && effects && !effects.cells.length ? prior.revision : previewRevision++ : token.blockRevision;
  const projectedRoot = changes.length ? root.withPages([], { ...token, blockRevision: revision }) : root;
  const scene = previous && effects
    ? pageSceneFromRoot(projectedRoot, previous, effects.dirtyPages, effectsSince, effects, { templateCells })
    : pageSceneFromRoot(projectedRoot, source, coveredPages, effectsSince, undefined, { templateCells });
  previews.set(scene, { source, changes, coveredPages, revision });
  return scene;
}
