import { memoizeQuerySample, visitGeometry, type ReadGeometry } from "./sceneReadGeometry.ts";
import type { ProjectCapacity } from "./project/capacity.ts";
import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { boxSpan, containsBox, isWorkflowObject } from "../../../packages/core/src/workflowGeometry.ts";
import type { BuildBlockCatalog } from "../../../packages/agent-tools/src/build-operations.ts";
import { readPosition } from "../../../packages/agent-tools/src/index.ts";
import { readQueryRegion } from "./sceneReadRegion.ts";
import { clipBoundsFromBox, type SceneBlock, type ScenePart, type SceneQueryHandle } from "../../../packages/core/src/index.ts";
import type { BuildRequest, BuildRequestSummary } from "./buildRequests.ts";
import type { structureViewData } from "./agentStructure.ts";
import { buildAxes, buildPositionKey, buildVolume, containsBuildPosition, type BuildPosition, type BuildSelection, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";
import type { Size } from "./scene.ts";
import { preflightSceneTool, preflightSceneVisits, preflightToolRows, sceneToolBudget, SceneToolCapacityError } from "./sceneToolRead.ts";
import type { ApertureCandidate, UnitVersion } from "../../../packages/agent-tools/src/unit-binding.ts";
import type { Box, XYZ } from "../../../packages/masterplan/src/manifest.ts";

export interface BuildScope {
  contextRevision: number;
  reference: BuildSelection | null;
  writeRange: BuildVolume | null;
  writeMask?: ReadonlySet<string>;
  unitScope?: UnitVersion & { inputs?: import("../../../packages/masterplan/src/siteView.ts").UnitBinding["inputs"]; origin: XYZ; halo: Box[]; apertureCandidates: ApertureCandidate[]; maskLimited: boolean };
}

export interface BuildContext extends BuildScope {
  capacity?: ProjectCapacity;
  blockCatalog?: BuildBlockCatalog;
  templateDataVersion?: number;
  expandable?: boolean;
  projectId: string;
  title: string;
  revision: number;
  projectBounds: BuildVolume;
  size: Size;
  view: Omit<ReturnType<typeof structureViewData>, "maxLayer"> & {
    mode: "3d" | "plan"; maxLayer: number | null; block?: string; tool?: string; hidden?: string[];
    section?: { from: BuildPosition; to: BuildPosition } | null;
    dialog?: "none" | "new" | "export" | "help";
  };
  timeline: { position: number; latestPosition: number };
  parts?: readonly ScenePart[];
  blocks: readonly SceneBlock[];
  query?: SceneQueryHandle;
  requests?: readonly BuildRequestSummary[];
  requestTotal?: number;
  pendingRequestTotal?: number;
  live?: boolean;
  finished?: boolean;
  sharedSelection?: BuildVolume | null;
  /** Live canvas selection, independent of the user-locked build scope. */
  canvasRange?: BuildVolume | null;
  canvasMask?: ReadonlySet<string>;
}

export type BuildContextReadTool = "scene_state" | "scene_context" | "inbox.marks" | "scene_box";
export type BuildScopeChange = { target: "reference" | "write"; selection: BuildSelection | null };

export const displayedBuildRequests = 16;
export const emptyBuildScope: BuildScope = { contextRevision: 0, reference: null, writeRange: null, unitScope: undefined };

function comparePositions(a: BuildPosition, b: BuildPosition) {
  return a.x - b.x || a.y - b.y || a.z - b.z;
}

function extendBounds(box: BuildVolume, point: BuildPosition) {
  for (const axis of buildAxes) {
    box.min[axis] = Math.min(box.min[axis], point[axis]);
    box.max[axis] = Math.max(box.max[axis], point[axis]);
  }
  return box;
}

export function buildSelectionBounds(selection: BuildSelection | null): BuildVolume | null {
  if (!selection) return null;
  if (selection.kind === "box") return buildVolume(selection.min, selection.max);
  const first = selection.positions[0];
  if (!first) return null;
  return selection.positions.reduce(extendBounds, buildVolume(first, first));
}

export function snapshotBuildSelection(selection: BuildSelection): BuildSelection | null {
  if (selection.kind === "box") return { kind: "box", ...buildVolume(selection.min, selection.max) };
  if (!selection.positions.length) return null;
  const unique = new Map(selection.positions.map(position => [buildPositionKey(position), { ...position }]));
  return { kind: "blocks", positions: [...unique.values()].sort(comparePositions) };
}

export function updateBuildScope(scope: BuildScope, { target, selection }: BuildScopeChange): BuildScope {
  const snapshot = selection && snapshotBuildSelection(selection);
  if (target === "reference") {
    if (!snapshot && !scope.reference) return scope;
    return { ...scope, contextRevision: scope.contextRevision + 1, reference: snapshot };
  }
  const writeRange = buildSelectionBounds(snapshot);
  if (!writeRange && !scope.writeRange) return scope;
  const writeMask = snapshot?.kind === "blocks" ? new Set(snapshot.positions.map(buildPositionKey)) : undefined;
  return { ...scope, contextRevision: scope.contextRevision + 1, writeRange, writeMask };
}

export function buildWireBox(box: BuildVolume): { from: BuildPosition; to: BuildPosition };
export function buildWireBox(box: BuildVolume | null | undefined): { from: BuildPosition; to: BuildPosition } | null;
export function buildWireBox(box: BuildVolume | null | undefined) {
  return box ? { from: box.min, to: box.max } : null;
}

function volume(box: BuildVolume) {
  return boxSpan(box, "x") * boxSpan(box, "y") * boxSpan(box, "z");
}

export function countBuildSelection(selection: BuildSelection | null) {
  if (!selection) return 0;
  return selection.kind === "blocks" ? selection.positions.length : volume(selection);
}

function cellAt({ min, max }: BuildVolume, index: number): BuildPosition {
  const depth = max.z - min.z + 1;
  const plane = (max.y - min.y + 1) * depth;
  return { x: min.x + Math.floor(index / plane), y: min.y + Math.floor(index % plane / depth), z: min.z + index % depth };
}

/** A workflow guide occupies every cell in its inclusive bounds, including holes in a selection. */
export function assertGuideBox(context: Pick<BuildContext, "projectBounds" | "writeRange" | "writeMask">, box: BuildVolume) {
  const { projectBounds, writeRange = null, writeMask } = context;
  const bounds = buildVolume(box.min, box.max);
  if (![projectBounds, writeRange].every(range => !range || containsBox(range, bounds))) {
    throw new RangeError("A workflow guide or permit is outside the active write range.");
  }
  if (!writeMask) return;
  const cells = volume(box);
  const outside = "A workflow guide or permit is outside the active write mask.";
  if (cells > writeMask.size) throw new RangeError(outside);
  for (let i = 0; i < cells; i++) if (!writeMask.has(buildPositionKey(cellAt(box, i)))) throw new RangeError(outside);
}

function pageOptions(args: Record<string, unknown>) {
  const { offset = 0, limit = 512 } = args;
  if (!integerInRange(offset, 0) || !integerInRange(limit, 1)) {
    throw new RangeError("Expected a nonnegative offset and a positive limit.");
  }
  return { offset, limit: Math.min(limit, 1024) };
}

const encoder = new TextEncoder();
// The relay allows 128 KiB per message. Leave room for the response envelope.
const pageBudget = 64 * 1024;
function takePage<T>(items: Iterable<T>, offset: number, limit: number, byteLimit = pageBudget) {
  const rows: T[] = [];
  let bytes = 0;
  for (const item of items) {
    if (rows.length === limit) return { rows, nextOffset: offset + rows.length };
    bytes += encoder.encode(JSON.stringify(item)).length + 1;
    if (bytes > byteLimit) {
      if (!rows.length) throw new RangeError("One row exceeds the response size limit.");
      return { rows, nextOffset: offset + rows.length };
    }
    rows.push(item);
  }
  return { rows, nextOffset: null };
}

function* markRows(selection: BuildSelection | null, format: "boxes" | "cells", offset: number) {
  if (!selection) return;
  if (selection.kind === "blocks") {
    for (let i = offset; i < selection.positions.length; i++) {
      const point = selection.positions[i];
      yield format === "boxes" ? { from: point, to: point } : point;
    }
  } else if (format === "boxes") {
    if (offset === 0) yield buildWireBox(selection);
  } else {
    const count = volume(selection);
    for (let i = offset; i < count; i++) yield cellAt(selection, i);
  }
}

export function withBuildContext<T extends BuildContext, U extends object>(context: T, changes: U): T & U {
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(context), ...Object.getOwnPropertyDescriptors(changes) }) as T & U;
}

const stateGeometry = memoizeQuerySample((source: ReadGeometry) => {
  const budget = sceneToolBudget("scene_state");
  const { query } = source;
  const blocks = query ? undefined : source.blocks!;
  if (query) preflightSceneTool(query, null, budget);
  else preflightToolRows(blocks!, budget);
  const materialLimit = 64;
  const counts = new Map<string, number>();
  let bounds: BuildVolume | undefined;
  let blockCount = 0;
  let materialsTruncated = false;
  const inspect = (block: SceneBlock) => {
    blockCount++;
    bounds = extendBounds(bounds ?? buildVolume(block, block), block);
    const count = counts.get(block.state) ?? 0;
    if (count || counts.size < materialLimit && block.state.length <= 256) {
      counts.set(block.state, count + 1);
    } else materialsTruncated = true;
  };
  visitGeometry({ query, blocks }, inspect);
  return { blockCount, bounds: buildWireBox(bounds), materialsTruncated,
    materials: Array.from(counts, ([id, count]) => ({ id, count })) };
});

function readState(context: BuildContext) {
  const { projectId, title, revision, contextRevision, projectBounds, size, view, timeline, parts, capacity,
    pendingRequestTotal, live, finished, blockCatalog } = context;
  const { blockCount, bounds, materialsTruncated, materials } = stateGeometry(context);
  const partLimit = 32;
  return {
    projectId, name: title.slice(0, 512), revision, contextRevision, storageRevision: revision,
    size: { x: size.width, y: size.height, z: size.length }, blockCount, bounds, capacity, materials, view,
    ...(context.unitScope && { unitScope: context.unitScope }),
    history: { cursor: timeline.position, length: timeline.latestPosition },
    parts: parts?.slice(0, partLimit).map(part => ({ name: part.name.slice(0, 256), bounds: buildWireBox(part) })),
    ...(pendingRequestTotal === undefined ? {} : { pendingRequests: pendingRequestTotal }),
    ...(live === undefined ? {} : { live, finished }),
    voxelStudio: {
      plotBounds: buildWireBox(projectBounds), materialsTruncated, partsTruncated: (parts?.length ?? 0) > partLimit,
      ...(blockCatalog && { modBlocks: {
        writable: Object.keys(blockCatalog).length,
        namespaces: [...new Set(Object.keys(blockCatalog).map(id => id.split(":", 1)[0]))].sort(),
      } }),
    },
  };
}

function error(code: string, message: string) {
  return { error: { code, message } };
}

function* regionRows(blocks: readonly SceneBlock[]): Iterable<[number, number, number, string]> {
  for (const block of blocks) yield [block.x, block.y, block.z, block.state.replace(/^minecraft:/u, "")];
}

function arrayRegion(blocks: readonly SceneBlock[], box: BuildVolume, offset: number, limit: number) {
  const selected: SceneBlock[] = [];
  let total = 0;
  for (const block of blocks) {
    if (!containsBuildPosition(box, block)) continue;
    if (total++ >= offset && selected.length < limit) selected.push(block);
  }
  return { selected, total };
}

function readRegion(context: BuildContext, args: Record<string, unknown>) {
  const { revision, projectBounds, query } = context;
  if (args.expectedRevision !== revision) return error("stale_revision", "Read the current build revision before reading a region.");
  if (!isWorkflowObject(args.box)) {
    throw new TypeError("Expected a box with from and to corners.");
  }
  const { from, to } = args.box;
  const box = { min: readPosition(from, "box.from"), max: readPosition(to, "box.to") };
  if (buildAxes.some(axis => box.min[axis] > box.max[axis])) {
    return error("invalid_read", "Box corners must have from <= to on every axis.");
  }
  if (!containsBox(projectBounds, box)) {
    return error("region_outside_project", "The region must be inside the current project bounds.");
  }
  const { offset, limit } = pageOptions(args);
  const budget = sceneToolBudget("scene_box", { entities: false });
  if (query) preflightSceneVisits(query, clipBoundsFromBox(box), budget);
  else preflightToolRows(context.blocks, budget);
  const { selected, total } = query ? readQueryRegion(query, box, offset, limit) : arrayRegion(context.blocks, box, offset, limit);
  const { rows } = takePage(regionRows(selected), offset, limit);
  const end = offset + rows.length;
  return { revision, box: buildWireBox(box), total, offset, blocks: rows, nextOffset: end < total ? end : null };
}

function requestSummary(request: BuildRequestSummary) {
  const { id, text, created, referenceBounds, referenceCells, referenceBox, markedBlocks, revision, photoCount } = request;
  const maskBounds = referenceBounds && buildWireBox(referenceBounds);
  const textBudget = 1024;
  let summary = text.slice(0, 512);
  for (let bytes = encoder.encode(JSON.stringify(summary)).length; bytes > textBudget;) {
    summary = summary.slice(0, Math.floor(summary.length * textBudget / bytes));
    bytes = encoder.encode(JSON.stringify(summary)).length;
  }
  return {
    id, text: summary, done: false, ...(markedBlocks === undefined ? {} : { marked: markedBlocks }),
    ...(photoCount ? { images: photoCount, imageHint: `Call inbox.images for ${photoCount} attached photos.` } : {}),
    context: { ...(revision === undefined ? {} : { revision }), selection: referenceBox ? maskBounds : null,
      maskCells: referenceCells, ...(maskBounds ? { maskBounds } : {}) },
    voxelStudio: { created, ...(text.length > summary.length ? { textTruncated: true } : {}) },
  };
}

export function readBuildContextTool(name: BuildContextReadTool, args: Record<string, unknown>, context: BuildContext, request?: BuildRequest) {
  try {
    if (name === "scene_state") return readState(context);
    if (name === "scene_box") return readRegion(context, args);

    const { projectId, revision, contextRevision, reference, writeRange, writeMask } = context;
    if (name === "scene_context") {
      const recorded = (context.requests?.filter(item => item.projectId === projectId) ?? []).slice(-displayedBuildRequests);
      const selected = writeRange ?? context.sharedSelection;
      const state = { projectId, revision, contextRevision, selection: buildWireBox(selected), restricted: writeRange !== null,
        ...(context.unitScope && { unitScope: context.unitScope }),
        ...(context.live === undefined ? {} : { live: context.live, finished: context.finished }),
        requests: recorded.map(requestSummary), voxelStudio: {
          restrictionCells: writeMask?.size ?? (writeRange ? volume(writeRange) : 0),
          requestCount: context.requestTotal ?? recorded.length,
        } };
      const format = args.marks ?? "boxes";
      if (format !== "boxes" && format !== "cells" && format !== "summary") throw new TypeError("Expected marks to be boxes, cells, or summary.");
      const bounds = buildSelectionBounds(reference);
      const maskCells = countBuildSelection(reference);
      if (!bounds) return { ...state, mask: [], maskCells };
      const mask = { maskCells, maskBounds: buildWireBox(bounds) };
      if (format === "summary") return { ...state, ...mask };
      const maskHint = "Page through the full reference marks with inbox.marks.";
      const envelope = format === "boxes" ? { ...state, ...mask, maskBoxes: [], maskBoxesTotal: maskCells, maskHint }
        : { ...state, ...mask, mask: [], maskHint };
      // Leave room for the enclosing tool result inside the model's 48 KiB read limit.
      const markBudget = 44 * 1024 - encoder.encode(JSON.stringify(envelope)).length;
      const { rows, nextOffset } = takePage(markRows(reference, format, 0), 0, format === "boxes" ? 400 : 512, markBudget);
      if (format === "cells") return { ...state, mask: rows, ...nextOffset === null ? {} : { ...mask, maskHint } };
      return { ...state, ...mask, maskBoxes: rows, ...nextOffset === null ? {} : { maskBoxesTotal: maskCells, maskHint } };
    }

    const requestId = args.requestId;
    let selection = reference;
    if (requestId !== undefined) {
      if (!request || request.id !== requestId || request.projectId !== projectId) {
        return error("request_not_found", "The build request does not belong to the active project.");
      }
      selection = request.reference;
    }
    const maskCells = countBuildSelection(selection);
    const format = args.format ?? "boxes";
    if (format !== "boxes" && format !== "cells") throw new TypeError("Expected format to be boxes or cells.");
    const { offset, limit } = pageOptions(args);
    const { rows, nextOffset } = takePage(markRows(selection, format, offset), offset, limit);
    const total = format === "cells" || selection?.kind === "blocks" ? maskCells : selection ? 1 : 0;
    const page = { requestId: typeof requestId === "string" ? requestId : null, format, cells: maskCells, total, offset, nextOffset };
    return format === "boxes" ? { ...page, boxes: rows } : { ...page, items: rows };
  } catch (failure) {
    if (failure instanceof SceneToolCapacityError) return error(failure.code, failure.message);
    return error("invalid_read", failure instanceof Error ? failure.message : "The build could not be read.");
  }
}
