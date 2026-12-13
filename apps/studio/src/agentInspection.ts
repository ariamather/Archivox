import { memoizeQuerySample } from "./sceneReadGeometry.ts";
import { contains, readPosition, type ScopedEditContext } from "../../../packages/agent-tools/src/index.ts";
import { SCENE_PAGE_VOLUME, scenePageCoordsFromKey, type SceneBlock, type ScenePart, type SceneQueryHandle } from "../../../packages/core/src/index.ts";
import { parseBlockState } from "../../../packages/mod-resources/src/blockstates.ts";
import { air, type Size } from "./scene.ts";

export type AgentProjectView = {
  size: Size;
  generation: number;
  parts: readonly ScenePart[];
} & ({ query: SceneQueryHandle } | { blocks: readonly Pick<SceneBlock, "state">[] });

const materialScanLimit = 50_000;
const materialRowLimit = 24;
const partLimit = 16;
const positionLimit = 64;
// Leave room in the relay's 128 KiB request limit for the Studio result envelope.
const responseLimit = 96 * 1024;

function bounds({ width, height, length }: Size) {
  return { min: { x: 0, y: 0, z: 0 }, max: { x: width - 1, y: height - 1, z: length - 1 } };
}

function revisions({ projectId, generation, selectionRevision }: ScopedEditContext) {
  return { projectId, generation, selectionRevision };
}

function error(code: string, message: string) {
  return { error: { code, message } };
}

function boundedResult<T>(value: T, message: string) {
  return new TextEncoder().encode(JSON.stringify(value)).length <= responseLimit
    ? value : error("inspection_result_too_large", message);
}

function sampleMaterials(view: AgentProjectView) {
  const blockCount = "query" in view ? view.query.blockCount : view.blocks.length;
  const materialBlocksScanned = Math.min(blockCount, materialScanLimit);
  const counts = new Map<string, number>();
  let scanned = 0;
  const inspect = (state: string) => {
    const id = state.split("[", 1)[0];
    counts.set(id, (counts.get(id) ?? 0) + 1);
    scanned++;
  };
  if ("query" in view) {
    for (const key of view.query.pageKeys()) {
      if (scanned >= materialBlocksScanned) break;
      const { px, py, pz } = scenePageCoordsFromKey(key);
      const page = view.query.pageAt(px, py, pz)!;
      for (let cell = 0; cell < SCENE_PAGE_VOLUME && scanned < materialBlocksScanned; cell++) {
        const state = page.stateForId(page.stateIdAt(cell));
        if (state) inspect(state);
      }
    }
  } else for (let index = 0; index < materialBlocksScanned; index++) inspect(view.blocks[index].state);
  const materials = [...counts].sort(([leftId, leftCount], [rightId, rightCount]) =>
    rightCount - leftCount || leftId.localeCompare(rightId))
    .slice(0, materialRowLimit).map(([blockId, count]) => ({ blockId, count }));

  return { materials, materialBlocksScanned, materialTypesInSample: counts.size, blockCount };
}

const overviewGeometry = memoizeQuerySample(sampleMaterials);

export function readProjectOverview(context: ScopedEditContext, projectTitle: string, view: AgentProjectView) {
  if (context.generation !== view.generation) return error("project_refreshing", "The Studio project is refreshing. Retry the read.");

  const { size, parts } = view;
  return boundedResult({
    ...revisions(context), projectTitle, size, bounds: bounds(size), ...overviewGeometry(view),
    selection: context.selection && {
      range: context.selection,
      maskedPositions: context.selectionMask?.size ?? null,
    },
    parts: parts.slice(0, partLimit), partCount: parts.length,
  }, "The project overview exceeds the Studio response size limit.");
}

export function readSelectedBlocks(context: ScopedEditContext, size: Size, input: unknown) {
  if (!Array.isArray(input) || input.length < 1 || input.length > positionLimit) {
    return error("invalid_positions", `Provide between 1 and ${positionLimit} explicit positions.`);
  }
  const selection = context.selection;
  if (!selection) return error("no_selection", "Select a block, part, or region in Archivox first.");

  const projectBounds = bounds(size);
  const positions = input.map((item: unknown, index) => readPosition(item, `positions[${index}]`));
  for (const position of positions) {
    const { x, y, z } = position;
    const key = `${x},${y},${z}`;
    if (!contains(projectBounds, position)) return error("position_outside_project", `Position (${key}) is outside the project bounds.`);
    if (!contains(selection, position) || context.selectionMask && !context.selectionMask.has(key)) {
      return error("position_outside_selection", `Position (${key}) is outside the active selection.`);
    }
  }

  if (!context.scene.blockAt) return error("block_lookup_unavailable", "Exact block lookup is unavailable in this Studio scene.");
  const blocks = [];
  for (const position of positions) {
    const block = context.scene.blockAt(position);
    const state = block?.state ?? air;
    const parsed = parseBlockState(state);
    blocks.push({ position, state, blockId: parsed?.id ?? state.split("[", 1)[0],
      properties: parsed?.properties ?? null, hasBlockEntity: block?.entity !== undefined });
  }

  return boundedResult({ ...revisions(context), blocks }, "The requested block states exceed the Studio response size limit. Try fewer positions.");
}
