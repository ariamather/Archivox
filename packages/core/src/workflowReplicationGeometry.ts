import type { PartBox } from "./parts.ts";
import type { MacroSpatialSpec, PartOwnershipRecord, WorkflowFront, WorkflowGuide, WorkflowSize } from "./workflow.ts";
import type { SceneBlock } from "./index.ts";
import { readBlock } from "./sceneOverlay.ts";
import { appendIndexed, axes, boxSpan as width, compareRowPositions, compareWorkflowText, coveredThrough, frontFrame,
  horizontalAxes, integer, invalid, lowerBound, readBoundedPosition, readOptional, strictBox, uniqueBy } from "./workflowGeometry.ts";
import { ownershipFields, validatePartOwnership } from "./workflowOwnership.ts";
import { entries, readId, record, replicationCoordinateLimit, replicationGeometryGuides } from "./workflowReplicationValidation.ts";
import type { ReplicationGeometry, ReplicationObserved, ReplicationRoofForm } from "./workflowReplicationTypes.ts";

export type ReplicationScenePart = { partId: string; guideId: string; boxes: readonly PartBox[] };
export type ReplicationCandidateSource =
  | { kind: "ownership"; ownership: readonly PartOwnershipRecord[]; size?: WorkflowSize }
  | { kind: "scene"; blocks: readonly SceneBlock[]; parts: readonly ReplicationScenePart[]; size?: WorkflowSize };

type Region = Readonly<{ boxes: readonly PartBox[]; partIds: readonly string[] }>;
export type ReplicationCandidateGeometry = {
  source: ReplicationCandidateSource;
  region: (guideId: string) => Region;
  /** Canonical content of relevant parts, including buried blocks and their positions. */
  related: (guideIds: readonly string[]) => unknown;
};
export type ReplicationMeasurement = {
  observed: ReplicationObserved;
  /** Operand measurements in the order returned by replicationGeometryGuides. */
  operands: readonly (string | number)[];
  measurementBasis?: "guide-envelope";
};
const unknown: ReplicationMeasurement = { observed: { kind: "unknown" }, operands: [] };
const empty: Region = { boxes: [], partIds: [] };
const air = new Set(["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);
const coordinateExtents = { x: replicationCoordinateLimit, y: replicationCoordinateLimit, z: replicationCoordinateLimit };
const rasterLimit = 262_144;
const workLimit = 2_000_000;
const recordLimit = 500_000;
const stateTextLimit = 16 * 1024 * 1024;
const footprintNeighbors = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;

function extent(input: unknown) {
  if (input === undefined) return coordinateExtents;
  const size = record(input, "source.size", ["width", "height", "length"]);
  return {
    x: integer(size.width, "source.size.width", 1, replicationCoordinateLimit),
    y: integer(size.height, "source.size.height", 1, replicationCoordinateLimit),
    z: integer(size.length, "source.size.length", 1, replicationCoordinateLimit),
  };
}

function bounds(boxes: readonly PartBox[]): PartBox | undefined {
  if (!boxes.length) return;
  const { min, max } = { min: { ...boxes[0].min }, max: { ...boxes[0].max } };
  for (const box of boxes) {
    for (const axis of axes) {
      min[axis] = Math.min(min[axis], box.min[axis]);
      max[axis] = Math.max(max[axis], box.max[axis]);
    }
  }
  return { min, max };
}

const footprint = (box: PartBox) => width(box, "x") * width(box, "z");
const boxOrder = (a: PartBox, b: PartBox) => compareRowPositions(a.min, b.min) || compareRowPositions(a.max, b.max);

type OwnedRow = { box: PartBox; state: string; priority?: number; entityHash?: string };

function stateTextBudget() {
  let length = 0;
  return (state: unknown, path: string) => {
    if (typeof state !== "string" || state.length > 2048) invalid(path, "invalid block state");
    length += state.length;
    if (length > stateTextLimit) invalid(path, "state text limit exceeded");
  };
}

function indexOwned(source: Extract<ReplicationCandidateSource, { kind: "ownership" }>, extents: ReturnType<typeof extent>) {
  const size = { width: extents.x, height: extents.y, length: extents.z };
  // Bound nested work before the core validator clones and sorts the span registry.
  let complexity = 0;
  function reserve(rows: unknown, path: string, message: string, max = recordLimit) {
    if (!Array.isArray(rows) || rows.length > Math.min(max, recordLimit - complexity)) invalid(path, message);
    complexity += rows.length;
    return rows;
  }
  const trackState = stateTextBudget();
  const input = entries(source.ownership, "source.ownership", 1024, (entry, path) => {
    const part = record(entry, path, ownershipFields.part);
    part.partId = readId(part.partId, `${path}.partId`);
    part.guideId = readId(part.guideId, `${path}.guideId`);
    const spans = reserve(part.spans, path, "ownership limit exceeded");
    part.spans = entries(spans, `${path}.spans`, recordLimit, (entry, path) => {
      const span = record(entry, path, ownershipFields.span);
      trackState(span.state, path);
      const under = reserve(span.under, path, "ownership layer limit exceeded", 64);
      span.under = entries(under, `${path}.under`, 64, (entry, path) => {
        const layer = record(entry, path, ownershipFields.layer);
        trackState(layer.state, path);
        readOptional(layer.partId, `${path}.partId`, (raw, at) => { layer.partId = readId(raw, at); });
        return layer;
      });
      span.start = record(span.start, `${path}.start`, axes);
      return span;
    });
    return part;
  });
  const ownership = validatePartOwnership(input, size).sort((a, b) => compareWorkflowText(a.partId, b.partId));
  const owners = new Map(ownership.map(part => [part.partId, part]));
  const rows = new Map<string, OwnedRow[]>();
  for (const part of ownership) {
    part.spans.sort((a, b) => compareRowPositions(a.start, b.start));
    for (const { start, length, state, priority, under, entityHash } of part.spans) {
      const box = { min: start, max: { ...start, x: start.x + length - 1 } };
      appendIndexed(rows, part.partId, { box, state, priority, ...(entityHash && { entityHash }) });
      for (const layer of under) {
        if (layer.partId !== undefined && owners.has(layer.partId)) {
          appendIndexed(rows, layer.partId, { box, state: layer.state, priority: layer.priority });
        }
      }
    }
  }
  for (const values of rows.values()) {
    values.sort((a, b) => boxOrder(a.box, b.box));
    let count = 0;
    for (const row of values) {
      const previous = values[count - 1];
      if (previous && previous.state === row.state && previous.priority === row.priority && previous.entityHash === row.entityHash &&
          previous.box.max.y === row.box.min.y && previous.box.max.z === row.box.min.z &&
          previous.box.max.x + 1 === row.box.min.x) {
        previous.box.max.x = row.box.max.x;
      } else {
        values[count++] = { ...row, box: { min: row.box.min, max: { ...row.box.max } } };
      }
    }
    values.length = count;
  }
  const byGuide = new Map<string, PartOwnershipRecord[]>();
  for (const part of ownership) appendIndexed(byGuide, part.guideId, part);
  return {
    source: { kind: "ownership", ownership, ...(source.size !== undefined && { size }) } as const,
    region(guideId: string): Region {
      const parts = byGuide.get(guideId);
      if (!parts) return empty;
      return { partIds: parts.map(part => part.partId),
        boxes: parts.flatMap(part => (rows.get(part.partId) ?? []).filter(row => !air.has(row.state)).map(row => row.box)) };
    },
    related(guideIds: readonly string[]) {
      return guideIds.flatMap(id => (byGuide.get(id) ?? []).map(({ partId }) => ({ partId, guideId: id, rows: rows.get(partId) ?? [] })));
    },
  };
}

function indexScene(source: Extract<ReplicationCandidateSource, { kind: "scene" }>, extents: ReturnType<typeof extent>) {
  let entityBytes = 0;
  const trackState = stateTextBudget();
  const blocks = entries(source.blocks, "source.blocks", recordLimit, (input, path): SceneBlock => {
    const value = record(input, path, [...axes, "state", "entity"]);
    const { entity, state } = value;
    if (entity !== undefined && !(entity instanceof Uint8Array)) invalid(path, "expected typed entity bytes");
    entityBytes += entity?.byteLength ?? 0;
    if (entityBytes > 8_388_608) invalid(path, "entity byte limit exceeded");
    trackState(state, path);
    return readBlock({ ...readBoundedPosition(value, path, extents), state, entity });
  }).sort(compareRowPositions);
  const rows = new Map<number, SceneBlock[]>();
  let previous: SceneBlock | undefined;
  for (const block of blocks) {
    if (previous && compareRowPositions(previous, block) === 0) invalid("source.blocks", "duplicate voxel");
    previous = block;
    if (air.has(block.state)) continue;
    const key = block.y * extents.z + block.z;
    appendIndexed(rows, key, block);
  }
  let regionWork = 0;
  const parts = entries(source.parts, "source.parts", 1024, (input, path): ReplicationScenePart => {
    const value = record(input, path, ["partId", "guideId", "boxes"]);
    const boxes = entries(value.boxes, `${path}.boxes`, 64, (input, path) => strictBox(input, path, extents), 1).sort(boxOrder);
    regionWork += boxes.reduce((sum, box) => sum + width(box, "y") * width(box, "z"), 0);
    if (regionWork > workLimit) invalid(path, "scene part sampling limit exceeded");
    return { partId: readId(value.partId, `${path}.partId`), guideId: readId(value.guideId, `${path}.guideId`), boxes };
  }).sort((a, b) => compareWorkflowText(a.partId, b.partId));
  uniqueBy(parts, part => part.partId, "source.parts");
  const partCells = new Map<string, SceneBlock[]>();
  let visits = 0;
  function cells(part: ReplicationScenePart): SceneBlock[] {
    const cached = partCells.get(part.partId);
    if (cached) return cached;
    const found = new Set<SceneBlock>();
    for (const box of part.boxes) {
      for (let y = box.min.y; y <= box.max.y; y++) for (let z = box.min.z; z <= box.max.z; z++) {
        const row = rows.get(y * extents.z + z);
        if (!row) continue;
        const low = lowerBound(row, block => block.x >= box.min.x);
        for (let index = low; index < row.length && row[index].x <= box.max.x; index++) {
          if (++visits > workLimit) invalid("source.parts", "scene part sampling limit exceeded");
          found.add(row[index]);
        }
      }
    }
    const result = [...found].sort(compareRowPositions);
    partCells.set(part.partId, result);
    return result;
  }
  const size = { width: extents.x, height: extents.y, length: extents.z };
  return {
    source: { kind: "scene", blocks, parts, ...(source.size !== undefined && { size }) } as const,
    region(guideId: string): Region {
      const related = parts.filter(part => part.guideId === guideId);
      return { partIds: related.map(part => part.partId), boxes: related.flatMap(part => cells(part).map(({ x, y, z }) => {
        const position = { x, y, z };
        return { min: position, max: position };
      })) };
    },
    related(guideIds: readonly string[]) {
      return parts.filter(part => guideIds.includes(part.guideId)).map(part => ({ ...part, blocks: cells(part) }));
    },
  };
}

/** Index actual ownership (including hidden layers) or a complete voxel snapshot with authoritative part regions. */
export function indexReplicationCandidate(input: ReplicationCandidateSource): ReplicationCandidateGeometry {
  const head = record(input, "source", ["kind", "size", "ownership", "blocks", "parts"]);
  const extents = extent(head.size);
  let indexed: ReplicationCandidateGeometry;
  if (head.kind === "ownership") {
    record(input, "source", ["kind", "size", "ownership"]);
    indexed = indexOwned(input as Extract<ReplicationCandidateSource, { kind: "ownership" }>, extents);
  } else if (head.kind === "scene") {
    record(input, "source", ["kind", "size", "blocks", "parts"]);
    indexed = indexScene(input as Extract<ReplicationCandidateSource, { kind: "scene" }>, extents);
  } else invalid("source.kind", "expected ownership or scene");
  const regions = new Map<string, Region>();
  return { ...indexed, region(guideId) {
    let region = regions.get(guideId);
    if (!region) {
      region = indexed.region(guideId);
      regions.set(guideId, region);
    }
    return region;
  } };
}

/** Distinguishes a measured span from the bounding box of isolated cells. */
function projectedCoverage(boxes: readonly PartBox[], axis: typeof axes[number]): number {
  const intervals = new Map<number, number>();
  for (const { min, max } of boxes) {
    const start = min[axis], end = max[axis];
    intervals.set(start, Math.max(intervals.get(start) ?? end, end));
  }
  let covered = 0, last = -1;
  for (const [start, end] of [...intervals].sort(([a], [b]) => a - b)) {
    if (end <= last) continue;
    covered += end - Math.max(start - 1, last);
    last = end;
  }
  return covered;
}

function footprintWorkFits(boxes: readonly PartBox[]) {
  return boxes.reduce((total, box) => total + footprint(box), 0) <= workLimit;
}

function sampleFootprints(boxes: readonly PartBox[], boundary: PartBox, sample: (cell: number, box: PartBox) => void) {
  const row = width(boundary, "x");
  for (const box of boxes) {
    const { min, max } = box;
    for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
      const cell = (z - boundary.min.z) * row + x - boundary.min.x;
      sample(cell, box);
    }
  }
}

/** Looks for repeated slope transitions across occupied lines, so isolated caps and decorations cannot define the form. */
function roofSurface(boxes: readonly PartBox[], boundary: PartBox): ReplicationRoofForm | undefined {
  const nx = width(boundary, "x"), nz = width(boundary, "z");
  if (Math.min(nx, nz) < 3 || footprint(boundary) > rasterLimit || !footprintWorkFits(boxes)) return;
  const heights = new Int32Array(footprint(boundary)).fill(-1);
  sampleFootprints(boxes, boundary, (cell, box) => { heights[cell] = Math.max(heights[cell], box.max.y); });
  let min = Infinity, max = -Infinity, occupied = 0;
  for (const y of heights) {
    if (y >= 0) { occupied++; min = Math.min(min, y); max = Math.max(max, y); }
  }
  if (occupied / heights.length < 0.5) return;
  if (min === max) return "flat";

  function section(length: number, count: number, columnStep: number, rowStep: number) {
    let peaks = 0, up = 0, down = 0, usable = 0;
    const peaksByLine: number[] = [];
    for (let row = 0; row < count; row++) {
      const line = Array.from({ length }, (_, col) => heights[row * rowStep + col * columnStep]);
      const filled = line.filter(value => value >= 0);
      if (filled.length < Math.max(3, length * 0.45)) { peaksByLine.push(-1); continue; }
      const ledge = Math.max(1, Math.floor(filled.length * 0.2));
      const left = Math.max(...filled.slice(0, ledge)), right = Math.max(...filled.slice(-ledge));
      const center = Math.max(...filled.slice(ledge, -ledge));
      peaksByLine.push(Math.max(left, right, center));
      usable++;
      if (center > Math.max(left, right)) peaks++;
      else if (center >= Math.min(left, right)) {
        up += Number(right > left);
        down += Number(left > right);
      }
    }
    return { usable, peaks, up, down, lines: peaksByLine };
  }
  function ridgeReachesEnds({ lines }: ReturnType<typeof section>) {
    const window = Math.max(1, Math.floor(lines.length * 0.2));
    const tip = Math.max(...lines.slice(0, window)), tail = Math.max(...lines.slice(-window));
    const middle = Math.max(...lines.slice(window, -window));
    return Math.min(tip, tail) >= Math.max(0, middle);
  }
  const x = section(nx, nz, 1, nx), z = section(nz, nx, nx, 1);
  const across = [x, z].filter(profile => profile.usable >= 3 && profile.peaks >= Math.ceil(profile.usable * 0.5));
  if (across.length === 2) return "hip";
  if (across.length === 1) {
    const slope = across[0], along = slope === x ? z : x;
    if (ridgeReachesEnds(slope) && along.peaks <= Math.floor(along.usable * 0.25)) return "gable";
    if (along.peaks >= Math.max(2, Math.ceil(along.usable * 0.25))) return "hip";
    return;
  }
  if ([x, z].some(profile => profile.usable >= 3 && Math.max(profile.up, profile.down) >= Math.ceil(profile.usable * 0.75))) return "shed";
}

function roofGuide(guide: WorkflowGuide): ReplicationRoofForm | undefined {
  const boundary = guide.kind === "roof" ? bounds(guide.boxes) : undefined;
  if (!boundary) return;
  if (guide.boxes.length > 1 || width(boundary, "y") === 1) return roofSurface(guide.boxes, boundary);
  // A single envelope describes a shape only when bounded rise and profile evidence agree.
  const profile = guide.roofProfile;
  if (!profile || horizontalAxes.some(axis => width(boundary, axis) < 3)) return;
  const { style, pitch, ridgeAxis, eaveY } = profile;
  if (eaveY === undefined || eaveY < boundary.min.y || eaveY > boundary.max.y) return;
  if (style === "flat" && eaveY === boundary.max.y && (pitch === undefined || pitch === 0)) return "flat";
  if (eaveY >= boundary.max.y || pitch === undefined || pitch <= 0) return;
  if (style === "hip") return "hip";
  if ((style === "gable" || style === "shed") && ridgeAxis !== undefined) return style;
}

function countColumns(boxes: readonly PartBox[], boundary: PartBox): number | undefined {
  const height = width(boundary, "y"), nx = width(boundary, "x"), nz = width(boundary, "z");
  if (height < 3 || footprint(boundary) > rasterLimit) return;
  const inset = Math.floor(height * 0.2);
  const low = boundary.min.y + inset, high = boundary.max.y - inset;
  const columns = new Map<number, [number, number][]>();
  const overlapping = boxes.filter(({ min, max }) => min.y <= high && max.y >= low);
  if (!footprintWorkFits(overlapping)) return;
  sampleFootprints(overlapping, boundary, (index, { min, max }) =>
    appendIndexed(columns, index, [Math.max(min.y, low), Math.min(max.y, high)]));
  const vertical = new Set<number>();
  for (const [index, ranges] of columns) {
    ranges.sort((a, b) => a[0] - b[0]);
    if (coveredThrough(ranges, low, high) >= high) vertical.add(index);
  }
  if (!vertical.size) return;
  let count = 0;
  while (vertical.size) {
    const first = vertical.values().next().value!;
    const pending = [first];
    vertical.delete(first);
    let minX = nx, maxX = 0, minZ = nz, maxZ = 0;
    while (pending.length) {
      const index = pending.pop()!, x = index % nx, z = Math.floor(index / nx);
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);
      for (const [dx, dz] of footprintNeighbors) {
        const nextX = x + dx, nextZ = z + dz;
        if (nextX < 0 || nextX >= nx || nextZ < 0 || nextZ >= nz) continue;
        const next = index + dx + dz * nx;
        if (vertical.delete(next)) pending.push(next);
      }
    }
    const xSpan = maxX - minX + 1, zSpan = maxZ - minZ + 1;
    if (Math.max(xSpan, zSpan) * 2 <= height) count++;
  }
  return count;
}

function supportedSpan(boxes: readonly PartBox[], boundary: PartBox, axis: typeof axes[number]) {
  const span = width(boundary, axis);
  return span >= 2 && projectedCoverage(boxes, axis) >= span * 0.75 ? span : undefined;
}

function measure(
  geometry: ReplicationGeometry, front: WorkflowFront, getBoxes: (id: string) => readonly PartBox[],
  getGuide?: (id: string) => WorkflowGuide | undefined,
): ReplicationMeasurement {
  const ids = replicationGeometryGuides(geometry);
  const primary = getBoxes(ids[0]), first = bounds(primary);
  if (!first) return unknown;
  const { lateral, normal: depth, sign, edge } = frontFrame(front);
  const secondary = ids.length > 1 ? getBoxes(ids[1]) : [];
  const second = bounds(secondary);
  switch (geometry.kind) {
    case "roofForm": {
      const guide = getGuide?.(geometry.roof);
      const form = guide ? roofGuide(guide) : roofSurface(primary, first);
      return form ? { observed: { kind: "enum", value: form }, operands: [form] } : unknown;
    }
    case "columnCount": {
      const count = countColumns(primary, first);
      return count === undefined ? unknown : { observed: { kind: "count", value: count }, operands: [count] };
    }
    case "stairWidthRatio": {
      const stair = supportedSpan(primary, first, lateral), facade = second && supportedSpan(secondary, second, lateral);
      return stair === undefined || facade === undefined ? unknown :
        { observed: { kind: "ratio", value: stair / facade }, operands: [stair, facade] };
    }
    case "towerRatio": {
      const height = supportedSpan(primary, first, "y"), side = supportedSpan(primary, first, lateral);
      return height === undefined || side === undefined ? unknown :
        { observed: { kind: "ratio", value: height / side }, operands: [`${height}:${side}`] };
    }
    case "porchProtrusion": {
      if (!second || width(first, lateral) < 2 || width(second, lateral) < 2) return unknown;
      const porch = first[edge][depth], facade = second[edge][depth];
      const sufficientlySupported = (boxes: readonly PartBox[], region: PartBox, coordinate: number) =>
        projectedCoverage(boxes.filter(box => box[edge][depth] === coordinate), lateral) >= Math.max(2, width(region, lateral) * 0.15);
      if (!sufficientlySupported(primary, first, porch) || !sufficientlySupported(secondary, second, facade)) return unknown;
      const difference = (porch - facade) * sign;
      return { observed: { kind: "enum", value: difference > 0 ? "protruding" : difference < 0 ? "recessed" : "flush" },
        operands: [porch, facade] };
    }
  }
}

export function measureReplicationLayout(geometry: ReplicationGeometry, macro: MacroSpatialSpec): ReplicationMeasurement {
  const guides = new Map(macro.guides.map(guide => [guide.guideId, guide]));
  const profiled = replicationGeometryGuides(geometry).some(id => guides.get(id)?.loftProfile);
  if (profiled && geometry.kind !== "towerRatio") return unknown;
  const measured = measure(geometry, macro.front, id => guides.get(id)?.boxes ?? [], id => guides.get(id));
  return profiled ? { ...measured, measurementBasis: "guide-envelope" } : measured;
}

export function measureReplicationBuild(
  geometry: ReplicationGeometry, front: WorkflowFront, candidate: ReplicationCandidateGeometry,
): ReplicationMeasurement {
  return measure(geometry, front, id => candidate.region(id).boxes);
}
