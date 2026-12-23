import type { PartBox } from "./parts.ts";
import type { OwnedSpan, PartOwnershipRecord, WorkflowSize } from "./workflow.ts";
import { appendIndexed, compareRowPositions, lowerBound, choice, guideLimit, integer, invalid, label, object, position, readList,
  readOptional, readOptionalField, readSha256, uniqueBy, workflowExtents } from "./workflowGeometry.ts";

const statePattern = /^[a-z0-9_.-]+:[a-z0-9_./-]+(?:\[[^=[\],\s]+=[^=[\],\s]+(?:,[^=[\],\s]+=[^=[\],\s]+)*\])?$/u;
export const ownershipSpanLimit = 1_500_000;
export const ownershipCellLimit = 10_000_000;
export const ownershipFields = Object.freeze({
  part: Object.freeze(["partId", "guideId", "engineVersion", "seed", "inputHash", "historyMarker", "spans"]),
  span: Object.freeze(["start", "length", "state", "priority", "under", "entityHash"]),
  start: Object.freeze(["x", "y", "z"]),
  layer: Object.freeze(["state", "partId", "priority"]),
});

export function readOwnershipBlockState(input: unknown, path: string): string {
  const state = label(input, path, 2048);
  if (statePattern.exec(state)?.[0] !== state) invalid(path, "invalid block state");
  return state;
}

/** Lock visible and covered non-air owners belonging to the approved exterior guides. */
export function shellLockPartIds(ownership: readonly PartOwnershipRecord[], exteriorGuideIds: Iterable<string>,
  lockedPartIds: Iterable<string> = ownership.map(part => part.partId)): string[] {
  const locked = new Set(lockedPartIds), exterior = new Set(exteriorGuideIds);
  const geometry = new Set<string>();
  for (const { partId, spans } of ownership) for (const span of spans) {
    if (span.state !== "minecraft:air") geometry.add(partId);
    for (const layer of span.under) if (layer.partId && layer.state !== "minecraft:air") geometry.add(layer.partId);
  }
  return ownership.filter(part => locked.has(part.partId) && exterior.has(part.guideId) && geometry.has(part.partId))
    .map(part => part.partId).sort();
}

/** Returns independent RLE records or throws for malformed, out-of-bounds or multiply owned cells. */
export function validatePartOwnership(input: unknown, size?: WorkflowSize): PartOwnershipRecord[] {
  const extents = workflowExtents(size);
  const allSpans: OwnedSpan[] = [];
  let cells = 0;
  const records = readList(input, "ownership", guideLimit * 4, (entry, path): PartOwnershipRecord => {
    const value = object(entry, path, ownershipFields.part);
    const partId = label(value.partId, `${path}.partId`);
    const spans = readList(value.spans, `${path}.spans`, ownershipSpanLimit - allSpans.length, (entry, row): OwnedSpan => {
      const span = object(entry, row, ownershipFields.span);
      const start = position(span.start, `${row}.start`, extents);
      const length = integer(span.length, `${row}.length`, 1, extents.x - start.x);
      cells += length;
      if (cells > ownershipCellLimit) invalid("ownership", "owned cell limit exceeded");
      const owners = new Set([partId]);
      const under = readList(span.under, `${row}.under`, 64, (entry, path): OwnedSpan["under"][number] => {
        const layer = object(entry, path, ownershipFields.layer);
        const state = readOwnershipBlockState(layer.state, `${path}.state`);
        const result: OwnedSpan["under"][number] = { state };
        readOptionalField(layer, "partId", path + ".partId", (raw, at) => {
          result.partId = label(raw, at);
          if (owners.has(result.partId)) invalid(path, "duplicate layer owner");
          owners.add(result.partId);
        });
        readOptionalField(layer, "priority", path + ".priority", (raw, at) => {
          result.priority = integer(raw, at, Number.MIN_SAFE_INTEGER);
        });
        return result;
      });
      const { entityHash } = span;
      const digest = readOptional(entityHash, row + ".entityHash", (raw, at) => readSha256(raw, at, "expected a SHA-256 digest"));
      const result = { start, length, state: readOwnershipBlockState(span.state, `${row}.state`),
        priority: integer(span.priority, `${row}.priority`, Number.MIN_SAFE_INTEGER), under, ...(digest !== undefined && { entityHash: digest }) };
      allSpans.push(result);
      return result;
    });
    return { partId, guideId: label(value.guideId, `${path}.guideId`),
      engineVersion: choice(value.engineVersion, `${path}.engineVersion`, ["scoped_v2"]),
      seed: integer(value.seed, `${path}.seed`, 0, 0xffffffff), inputHash: label(value.inputHash, `${path}.inputHash`),
      historyMarker: label(value.historyMarker, `${path}.historyMarker`), spans };
  });
  uniqueBy(records, record => record.partId, "ownership");
  allSpans.sort((a, b) => compareRowPositions(a.start, b.start));
  for (let index = 1; index < allSpans.length; index++) {
    const previous = allSpans[index - 1], next = allSpans[index];
    if (previous.start.y === next.start.y && previous.start.z === next.start.z && previous.start.x + previous.length > next.start.x) {
      invalid("ownership", `overlapping visible spans at ${next.start.x},${next.start.y},${next.start.z}`);
    }
  }
  return records;
}

type Interval = { min: number; end: number };
type Rows = Map<string, Interval[]>;

/** Indexes a previously validated set of spans for closed-box coverage tests on accepted shell parts. */
export function hostCoverage(ownership: readonly PartOwnershipRecord[], hosts: ReadonlySet<string>): (host: string, target: PartBox) => boolean {
  const parts = new Map<string, Rows>();
  function add(host: string, row: string, interval: Interval) {
    let rows = parts.get(host);
    if (!rows) parts.set(host, rows = new Map());
    appendIndexed(rows, row, interval);
  }
  for (const { partId, spans } of ownership) {
    for (const { start, state, length, under } of spans) {
      const row = `${start.y},${start.z}`;
      const interval = { min: start.x, end: start.x + length };
      if (hosts.has(partId) && state !== "minecraft:air") add(partId, row, interval);
      for (const layer of under) {
        if (layer.partId !== undefined && hosts.has(layer.partId) && layer.state !== "minecraft:air") add(layer.partId, row, interval);
      }
    }
  }
  for (const rows of parts.values()) {
    for (const intervals of rows.values()) {
      intervals.sort((a, b) => a.min - b.min);
      let length = 0;
      for (const interval of intervals) {
        const previous = intervals[length - 1];
        if (previous && previous.end === interval.min) previous.end = interval.end;
        else intervals[length++] = { ...interval };
      }
      intervals.length = length;
    }
  }
  return (host, { min, max }) => {
    const rows = parts.get(host);
    if (!rows || max.y - min.y + 1 > rows.size / (max.z - min.z + 1)) return false;
    for (let y = min.y; y <= max.y; y++) {
      for (let z = min.z; z <= max.z; z++) {
        const intervals = rows.get(`${y},${z}`);
        if (!intervals) return false;
        const interval = intervals[lowerBound(intervals, item => item.end > min.x)];
        if (!interval || interval.min > min.x || interval.end <= max.x) return false;
      }
    }
    return true;
  };
}
