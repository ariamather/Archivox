import type { Position } from "../../core/src/parts.ts";
import type { OwnedSpan, PartOwnershipRecord } from "../../core/src/workflow.ts";
import { sameWorkflowValue } from "../../core/src/workflowScene.ts";
import { appendIndexed } from "../../core/src/workflowGeometry.ts";

export const rowKey = ({ y, z }: Position) => `${y},${z}`;
export const spanEnd = (span: OwnedSpan) => span.start.x + span.length;
export const spanTouchesPart = (span: OwnedSpan, owner: string, partId: string) =>
  owner === partId || span.under.some(layer => layer.partId === partId);
type SpanEntry = { partId: string; span: OwnedSpan };
export type SpanRows = Map<string, SpanEntry[]>;
type OwnershipLayer = OwnedSpan["under"][number];

export function lastMatchingLayer(layers: readonly OwnershipLayer[], matches: (layer: OwnershipLayer) => boolean) {
  for (let i = layers.length - 1; i >= 0; i--) {
    if (matches(layers[i])) return layers[i];
  }
}

export function indexSpan(rows: SpanRows, partId: string, span: OwnedSpan) {
  appendIndexed(rows, rowKey(span.start), { partId, span });
}

export function sortSpanRow(row: { span: OwnedSpan }[]) {
  row.sort((a, b) => a.span.start.x - b.span.start.x);
}

export function ownedSpanAt(rows: SpanRows, position: Position) {
  const row = rows.get(rowKey(position));
  if (!row) return;
  let low = 0, high = row.length;
  while (low < high) {
    const i = (low + high) >>> 1, entry = row[i];
    if (position.x < entry.span.start.x) high = i;
    else if (position.x >= spanEnd(entry.span)) low = i + 1;
    else return entry;
  }
}

/** Index each selected span once. Never expand long rows into individual voxel entries. */
function indexOwnershipRows<T extends { span: OwnedSpan }>(parts: readonly PartOwnershipRecord[],
  entryFor: (span: OwnedSpan, partId: string) => T | undefined, visit = () => {}) {
  const rows = new Map<string, T[]>();
  for (const part of parts) for (const span of part.spans) {
    visit();
    const entry = entryFor(span, part.partId);
    if (entry) appendIndexed(rows, rowKey(span.start), entry);
  }
  for (const row of rows.values()) sortSpanRow(row);
  return rows;
}

export function ownershipIndex(parts: readonly PartOwnershipRecord[], visit?: () => void,
  include: (span: OwnedSpan, partId: string) => boolean = () => true) {
  const rows = indexOwnershipRows(parts, (span, partId) => include(span, partId) ? { partId, span } : undefined, visit);
  return (p: Position) => ownedSpanAt(rows, p);
}

type OwnedRange = { start: number; end: number; owner: string; span: OwnedSpan };
type Ownership = readonly PartOwnershipRecord[];
const rangeFor = (span: OwnedSpan, owner: string): OwnedRange =>
  ({ owner, start: span.start.x, end: spanEnd(span), span });

export function sameVisibleSpan(a: OwnedSpan, b: OwnedSpan) {
  return a.state === b.state && a.priority === b.priority && a.entityHash === b.entityHash;
}

export function sameUnder(a: OwnedSpan["under"], b: OwnedSpan["under"]): boolean {
  return a.length === b.length && a.every((layer, i) => layer.state === b[i].state && layer.partId === b[i].partId && layer.priority === b[i].priority);
}

export function adjacentOwnershipSpans(previous: OwnedSpan | undefined, span: OwnedSpan): previous is OwnedSpan {
  return !!previous && rowKey(previous.start) === rowKey(span.start) && spanEnd(previous) === span.start.x &&
    sameVisibleSpan(previous, span) && sameUnder(previous.under, span.under);
}

function sameRange(a?: OwnedRange, b?: OwnedRange) {
  if (!a || !b) return a === b;
  return a.owner === b.owner && sameVisibleSpan(a.span, b.span) &&
    sameWorkflowValue(a.span.under, b.span.under);
}

function rangeAt(row: readonly OwnedRange[], index: number, x: number) {
  const next = row[index];
  if (!next) return { active: undefined, boundary: Infinity };
  if (next.start <= x) return { active: next, boundary: next.end };
  return { active: undefined, boundary: next.start };
}

export function* changedOwnershipRanges(before: Ownership, after: Ownership) {
  const previous = indexOwnershipRows(before, rangeFor), current = indexOwnershipRows(after, rangeFor);
  for (const key of new Set([...previous.keys(), ...current.keys()])) {
    const a = previous.get(key), b = current.get(key);
    const { y, z } = (a ?? b)![0].span.start;
    const old = a ?? [], next = b ?? [];
    let oi = 0, ni = 0, at = Math.min(old[0]?.start ?? Infinity, next[0]?.start ?? Infinity);
    while (at !== Infinity) {
      const { active: os, boundary: oldBoundary } = rangeAt(old, oi, at);
      const { active: ns, boundary: nextBoundary } = rangeAt(next, ni, at);
      const boundary = Math.min(oldBoundary, nextBoundary);
      if (!sameRange(os, ns)) yield { before: os, after: ns, min: { x: at, y, z }, max: { x: boundary - 1, y, z } };
      if (os?.end === boundary) oi++;
      if (ns?.end === boundary) ni++;
      at = boundary;
    }
  }
}
