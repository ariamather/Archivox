import { isNonBlankText } from "../../../packages/core/src/workflowGeometry.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { Position, SceneBlock, ScenePart } from "../../../packages/core/src/index.ts";
import { partMatcher } from "../../../packages/core/src/parts.ts";
import { buildAxes, containsBuildPosition, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import { partHierarchy } from "./partHierarchy.ts";

interface ComponentScene {
  projectId: string;
  revision: number;
  blocks: readonly SceneBlock[];
}

export interface ComponentView {
  hidden: readonly string[];
  isolated?: string;
  selected?: string;
}

type Occupancy = { blockCount: number; occupied: { from: Position; to: Position } | null };
type BlockNode = BuildVolume & { blockCount: number } & (
  { start: number; end: number } | { left: BlockNode; right: BlockNode }
);

const pageRows = 64;
const responseBytes = 24 * 1024;
const visibilityBytes = 4 * 1024;
const regionBytes = 2 * 1024;
const blockFilterBytes = 3 * 1024;
const maxPathLength = 1536;
const leafSize = 64;
const encoder = new TextEncoder();
const air = new Set(["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);
const indices = new WeakMap<readonly SceneBlock[], BlockNode | null>();

function wireBox({ min, max }: BuildVolume) {
  return { from: { ...min }, to: { ...max } };
}

function absorb(bounds: BuildVolume, min: Position, max: Position) {
  for (const axis of buildAxes) {
    bounds.min[axis] = Math.min(bounds.min[axis], min[axis]);
    bounds.max[axis] = Math.max(bounds.max[axis], max[axis]);
  }
}

function emptyBounds(): BuildVolume {
  return { min: { x: Infinity, y: Infinity, z: Infinity }, max: { x: -Infinity, y: -Infinity, z: -Infinity } };
}

/** Index contiguous runs of the sparse scene so full runs can be counted in one step. */
function blockIndex(blocks: readonly SceneBlock[]) {
  const cached = indices.get(blocks);
  if (cached !== undefined) return cached;

  function makeNode(start: number, end: number): BlockNode | null {
    if (end - start <= leafSize) {
      const bounds = emptyBounds();
      let blockCount = 0;
      for (let i = start; i < end; i++) {
        const block = blocks[i];
        if (air.has(block.state)) continue;
        blockCount++;
        absorb(bounds, block, block);
      }
      return blockCount ? { ...bounds, blockCount, start, end } : null;
    }
    const middle = start + Math.floor((end - start) / 2);
    const left = makeNode(start, middle);
    const right = makeNode(middle, end);
    if (!left || !right) return left ?? right;
    const bounds = { min: { ...left.min }, max: { ...left.max } };
    absorb(bounds, right.min, right.max);
    return { ...bounds, blockCount: left.blockCount + right.blockCount, left, right };
  }

  const root = makeNode(0, blocks.length);
  indices.set(blocks, root);
  return root;
}

function occupiedIn(box: BuildVolume, blocks: readonly SceneBlock[], root: BlockNode | null, matches?: (block: SceneBlock) => boolean): Occupancy {
  const bounds = emptyBounds();
  let blockCount = 0;

  function visit(node: BlockNode) {
    if (buildAxes.some(axis => node.max[axis] < box.min[axis] || node.min[axis] > box.max[axis])) return;
    if (!matches && containsBuildPosition(box, node.min) && containsBuildPosition(box, node.max)) {
      blockCount += node.blockCount;
      absorb(bounds, node.min, node.max);
    } else if ("left" in node) {
      visit(node.left);
      visit(node.right);
    } else {
      for (let i = node.start; i < node.end; i++) {
        const block = blocks[i];
        if (air.has(block.state) || !containsBuildPosition(box, block) || matches && !matches(block)) continue;
        blockCount++;
        absorb(bounds, block, block);
      }
    }
  }

  if (root) visit(root);
  return { blockCount, occupied: blockCount ? wireBox(bounds) : null };
}

function pageNumber(value: unknown, label: string, minimum: number) {
  if (!integerInRange(value, minimum)) throw new RangeError(`Invalid ${label}.`);
  return value;
}

function bytes(value: unknown) {
  return encoder.encode(JSON.stringify(value)).length;
}

function takeWhileFitting<T>(items: readonly T[], budget: number) {
  const result: T[] = [];
  let used = 2;
  for (const item of items) {
    used += bytes(item) + 1;
    if (used > budget) break;
    result.push(item);
  }
  return result;
}

function escapePathSegment(value: string) {
  return value.replace(/[%/#]/g, token => `%${token.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function readBuildComponents(scene: ComponentScene, parts: readonly ScenePart[], view: ComponentView, options: Record<string, unknown> = {}) {
  const { name, expectedRevision, componentId, offset: start = 0, limit: count = pageRows,
    cellOffset: cellStart = 0, blockOffset: blockStart = 0, cellLimit: cellCount = 128, blockLimit: blockCount = 64 } = options;
  const offset = pageNumber(start, "offset", 0);
  const limit = Math.min(pageRows, pageNumber(count, "limit", 1));
  const cellOffset = pageNumber(cellStart, "cell offset", 0);
  const blockOffset = pageNumber(blockStart, "filter offset", 0);
  const cellLimit = Math.min(512, pageNumber(cellCount, "cell limit", 1));
  const blockLimit = Math.min(64, pageNumber(blockCount, "filter limit", 1));
  if (expectedRevision !== undefined && pageNumber(expectedRevision, "expectedRevision", 0) !== scene.revision) {
    return { error: { code: "stale_revision", message: "Read the current project revision before continuing the component search." } };
  }
  if (name !== undefined && !isNonBlankText(name, 256)) {
    throw new TypeError("Expected an exact component name up to 256 characters.");
  }
  if (componentId !== undefined && !isNonBlankText(componentId, 256)) {
    throw new TypeError("Expected a component ID up to 256 characters.");
  }
  if ((cellOffset || blockOffset) && componentId === undefined) throw new TypeError("Supply componentId to continue paging its cells or block filter.");

  const { ordered, parentOf } = partHierarchy(parts);
  const nameCounts = new Map<string, number>();
  const known = new Set<string>();
  for (const part of parts) {
    nameCounts.set(part.name, (nameCounts.get(part.name) ?? 0) + 1);
    known.add(part.id);
  }
  const hiddenSet = new Set(view.hidden.filter(id => known.has(id)));
  const visiblePart = (id?: string) => id && known.has(id) ? id : null;
  const isolated = visiblePart(view.isolated);
  const selected = visiblePart(view.selected);
  const hiddenIds: string[] = [];
  const hidden = isolated ? [`only:${isolated}`] : [];
  let hiddenBytes = bytes(hidden);
  for (const id of hiddenSet) {
    const key = `component:${id}`;
    hiddenBytes += bytes(id) + bytes(key) + 2;
    if (hiddenBytes > visibilityBytes) break;
    hiddenIds.push(id);
    hidden.push(key);
  }

  function partPath(part: ScenePart) {
    const segments: string[] = [];
    let length = 0;
    let current: ScenePart | undefined = part;
    while (current) {
      const label = escapePathSegment(current.name);
      const segment = (nameCounts.get(current.name) ?? 0) > 1 ? `${label}#${escapePathSegment(current.id)}` : label;
      if (segments.length && length + segment.length + 1 > maxPathLength) break;
      segments.push(segment);
      length += segment.length + 1;
      current = parentOf(current);
    }
    if (current) segments.push("…");
    return { path: segments.reverse().join("/"), pathTruncated: current !== undefined };
  }

  const matches = ordered.filter(part => (name === undefined || part.name === name) && (componentId === undefined || part.id === componentId));
  const allRegions = parts.filter(part => part.id.startsWith("voxel-part:"))
    .map(part => ({ key: `part:${part.id.slice("voxel-part:".length)}`, bounds: wireBox(part) }));
  const regions = takeWhileFitting(allRegions, regionBytes);
  const top = {
    projectId: scene.projectId,
    revision: scene.revision,
    hidden,
    hiddenIds,
    hiddenOmitted: hiddenSet.size - hiddenIds.length,
    isolated,
    selected,
    regions,
    ...(allRegions.length > regions.length ? { regionsTotal: allRegions.length } : {}),
    offset,
    total: matches.length,
    guidance: "Use a stable ID to disambiguate names. Boxes and cells give the component's exact union. Occupied bounds summarize matching scene blocks. " +
      "Use scene_parts to continue: nextOffset pages components, and componentId with cellOffset or blockOffset continues that component's geometry or filter. Keep expectedRevision fixed while paging.",
  };
  const components = [];
  const root = offset < matches.length ? blockIndex(scene.blocks) : null;
  const counts = new Map<string, Occupancy>();
  // Reserve the pagination fields and array separators in addition to the serialized common fields.
  let size = bytes(top) + 128;
  const rowBudget = responseBytes - size;
  for (let index = offset; index < matches.length && components.length < limit; index++) {
    const part = matches[index];
    const exact = Boolean(part.boxes || part.cells || part.blocks);
    const sortedBox = exact ? part.id : JSON.stringify([part.min.x, part.min.y, part.min.z, part.max.x, part.max.y, part.max.z]);
    let occupancy = counts.get(sortedBox);
    if (!occupancy) {
      occupancy = occupiedIn(part, scene.blocks, root, exact ? partMatcher(part) : undefined);
      counts.set(sortedBox, occupancy);
    }
    const details = {
      id: part.id,
      name: part.name,
      parent: parentOf(part)?.id,
      ...partPath(part),
      nameMatches: nameCounts.get(part.name),
      boxes: part.boxes?.map(wireBox) ?? (part.cells ? [] : [wireBox(part)]),
      ...(part.group ? { group: part.group } : {}),
      ...(part.note ? { note: part.note } : {}),
      ...occupancy,
      hidden: hiddenSet.has(part.id),
      isolated: part.id === isolated,
    };
    // Reserve room for both geometry cursors before taking any rows.
    const geometryBudget = Math.max(0, rowBudget - bytes(details) - 256);
    const blockFilter = part.blocks && takeWhileFitting(part.blocks.slice(blockOffset, blockOffset + blockLimit),
      Math.min(blockFilterBytes, Math.floor(geometryBudget / 2)));
    const cells = takeWhileFitting(part.cells?.slice(cellOffset, cellOffset + cellLimit) ?? [],
      geometryBudget - (blockFilter ? bytes(blockFilter) : 0));
    const cellsTotal = part.cells?.length ?? 0;
    const blocksTotal = part.blocks?.length ?? 0;
    const cellsNextOffset = cellOffset + cells.length < cellsTotal ? cellOffset + cells.length : null;
    const blocksNextOffset = blockOffset + (blockFilter?.length ?? 0) < blocksTotal ? blockOffset + (blockFilter?.length ?? 0) : null;
    const component = {
      ...details, cells,
      ...(cellOffset || cellsNextOffset !== null ? { cellsTotal, cellsOffset: cellOffset, cellsNextOffset } : {}),
      ...(blockFilter ? { blocks: blockFilter } : {}),
      ...(blockOffset || blocksNextOffset !== null ? { blocksTotal, blocksOffset: blockOffset, blocksNextOffset } : {}),
    };
    const rowSize = bytes(component) + 1;
    if (components.length && size + rowSize > responseBytes) break;
    components.push(component);
    size += rowSize;
  }
  const nextOffset = offset + components.length < matches.length ? offset + components.length : null;
  return { ...top, components, truncated: nextOffset !== null, nextOffset };
}
