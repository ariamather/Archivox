import type { PartBox, Position } from "./parts.ts";
import type { AperturePermit, InteriorLayoutSpec, MacroSpatialSpec, PartOwnershipRecord, ShellLock, WorkflowGuide, WorkflowRoofProfile,
  WorkflowScopeLock, WorkflowSize, WorkflowStorey } from "./workflow.ts";
import { axes, booleanField, box, boxes, choice, containsBox, covers, definedFields, finite, fronts, frontTopEdge,
  guideLimit, horizontalAxes, integer, intersects, invalid, label, list, object, optionalFields, position, readList, readOptional, record, requireEntry,
  sameWorkflowValue, uniqueBy, uniqueList, workflowExtents, type Extents } from "./workflowGeometry.ts";
import { hostCoverage, validatePartOwnership } from "./workflowOwnership.ts";
import { outsidePortalEndpoint, readInteriorPortals } from "./workflowPortalValidation.ts";
import { loftBoxCenter, loftOutlineLines, loftProfileBudget, readLoftProfile, sampleLoftProfile,
  type EvaluatedLoftSlice, type LoftProfileBudget } from "./workflowGuideProfiles.ts";

const exteriorKinds = ["mass", "foundation", "shell", "roof", "floor"] as const;
const interiorKinds = ["room", "corridor", "stair", "mechanical"] as const;
const guideKinds = [...exteriorKinds, ...interiorKinds, "opening"] as const;
const clearanceKinds = new Set<WorkflowGuide["kind"]>(["corridor", "stair", "opening"]);
const mechanicalKinds = new Set<WorkflowGuide["kind"]>(["mechanical"]);
const roomKinds = new Set<WorkflowGuide["kind"]>(["room", "corridor"]);
const exclusiveRoomPairs: Partial<Record<WorkflowGuide["kind"], readonly WorkflowGuide["kind"][]>> = {
  room: ["room", "corridor"], corridor: ["room"],
};
const aperturePurposes = ["stairwell", "doorway", "shaft"] as const;
const apertureHostKinds: Record<AperturePermit["purpose"], readonly WorkflowGuide["kind"][]> = {
  stairwell: ["floor"], doorway: ["shell"], shaft: ["floor", "shell"],
};
const plotFields = ["front", "storeys", "guides", "bays"] as const;
const macroFields = [...plotFields, "eaveY"] as const;

function guideIntent(input: unknown, path: string) {
  return label(input, path, 1024);
}

function readRoofProfile(input: unknown, path: string, extents: Extents): WorkflowRoofProfile {
  const value = object(input, path, ["style", "pitch", "ridgeAxis", "eaveY"]);
  return optionalFields(value, path, { style: label, pitch: finite,
    ridgeAxis: (v, at) => choice(v, at, horizontalAxes), eaveY: (v, at) => integer(v, at, 0, extents.y) });
}

export function readGuides(input: unknown, path: string, extents: Extents, reserveHistory?: LoftProfileBudget): WorkflowGuide[] {
  const reserveLayout = loftProfileBudget(path, guideLimit * 64, 2_000_000);
  const reserve: LoftProfileBudget = (slices, work) => {
    reserveLayout(slices, work);
    reserveHistory?.(slices, work);
  };
  return readList(input, path, guideLimit, (input, at) => {
    const value = record(input, at, ["guideId", "name", "parentId", "kind", "boxes", "front", "storeyId",
      "zoneIntent", "roofProfile", "loftProfile", "layoutFeature", "openingIntent", "symmetryIntent", "surfaceTreatment"]);
    const guideId = label(value.guideId, `${at}.guideId`);
    if (guideId === outsidePortalEndpoint) invalid(`${at}.guideId`, "reserved portal endpoint");
    const name = label(value.name, `${at}.name`, 1024);
    const kind = choice(value.kind, `${at}.kind`, guideKinds);
    const volumes = boxes(value.boxes, `${at}.boxes`, extents);
    const loftProfile = Object.hasOwn(value, "loftProfile") && readGuideLoft();
    function readGuideLoft() {
      const path = `${at}.loftProfile`;
      if (kind !== "mass" && kind !== "shell") invalid(path, "only mass and shell guides support loft profiles");
      if (value.roofProfile !== undefined || value.layoutFeature !== undefined) invalid(path, "conflicts with roofProfile or layoutFeature");
      return readLoftProfile(value.loftProfile, path, extents, volumes, reserve);
    }
    return { guideId, name, kind, boxes: volumes, ...(loftProfile && { loftProfile }),
      ...optionalFields(value, at, {
        parentId: label, front: (v, at) => choice(v, at, fronts), storeyId: label, zoneIntent: guideIntent,
        roofProfile: (v, at) => readRoofProfile(v, at, extents),
        layoutFeature: (v, at) => choice(v, at, ["column_axis", "stair_edge"]),
        openingIntent: guideIntent, symmetryIntent: booleanField, surfaceTreatment: guideIntent,
      }) };
  });
}

/** Returns the validated registry indexed by stable guide ID. */
export function indexWorkflowGuides(guides: readonly WorkflowGuide[]): Map<string, WorkflowGuide> {
  if (guides.length > guideLimit) invalid("guides", "guide limit exceeded");
  const byId = uniqueBy(guides, guide => guide.guideId, "guides");
  const ancestors = new Map<string, Set<string>>();
  function parents(guide: WorkflowGuide, visiting: Set<string>): Set<string> {
    const cached = ancestors.get(guide.guideId);
    if (cached) return cached;
    if (visiting.has(guide.guideId)) invalid("guides", `parent cycle at ${guide.guideId}`);
    visiting.add(guide.guideId);
    const all = new Set<string>();
    if (guide.parentId !== undefined) {
      const parent = requireEntry(byId, guide.parentId, "guides", `unknown parent ${guide.parentId} of ${guide.guideId}`);
      all.add(parent.guideId);
      parents(parent, visiting).forEach(ancestor => all.add(ancestor));
      if (guide.boxes.some(child => !covers(child, parent.boxes))) invalid("guides", `${guide.guideId} extends outside parent ${parent.guideId}`);
    }
    visiting.delete(guide.guideId);
    ancestors.set(guide.guideId, all);
    return all;
  }
  for (const guide of guides) parents(guide, new Set());

  // Wings within one mass may intersect, and shell, roof, floor and foundation
  // may share structure. Corridors can join. Service guides may overlay rooms.
  const rootMasses = new Set(guides.filter(guide => guide.kind === "mass" && !guide.parentId));
  for (let index = 0; index < guides.length; index++) {
    const first = guides[index];
    for (let peer = index + 1; peer < guides.length; peer++) {
      const second = guides[peer];
      const bothRootMasses = rootMasses.has(first) && rootMasses.has(second);
      const roomAndCirculation = exclusiveRoomPairs[first.kind]?.includes(second.kind);
      if (!bothRootMasses && !roomAndCirculation) continue;
      if (ancestors.get(first.guideId)?.has(second.guideId) || ancestors.get(second.guideId)?.has(first.guideId)) continue;
      if (first.boxes.some(a => second.boxes.some(b => intersects(a, b)))) invalid("guides", `${first.guideId} overlaps ${second.guideId}`);
    }
  }
  return byId;
}

/** Throws if a stable ID changes its recorded parent. */
export function checkGuideParents(prior: ReadonlyMap<string, string | undefined>, after: readonly WorkflowGuide[]): void {
  for (const guide of after) {
    if (prior.has(guide.guideId) && prior.get(guide.guideId) !== guide.parentId) {
      invalid("guides", `parentId is immutable for ${guide.guideId}`);
    }
  }
}

export type WorkflowGuidePatch = { upsert?: readonly WorkflowGuide[]; remove?: readonly string[] };

/** Returns a new validated guide registry. Existing IDs retain their parents. Removing an absent ID is a no-op. */
export function applyWorkflowGuidePatch(guides: readonly WorkflowGuide[], patch: WorkflowGuidePatch, size: WorkflowSize): WorkflowGuide[] {
  const extents = workflowExtents(size);
  const current = readGuides(guides, "guides", extents);
  const result = indexWorkflowGuides(current);
  const { upsert: replacements = [], remove = [] } = object(patch, "guidePatch", ["upsert", "remove"]);
  const upsert = uniqueBy(readGuides(replacements, "guidePatch.upsert", extents), guide => guide.guideId, "guidePatch.upsert");
  const removals = uniqueList(readList(remove, "guidePatch.remove", guideLimit, label), id => id, "guidePatch.remove");
  checkGuideParents(new Map(current.map(guide => [guide.guideId, guide.parentId])), [...upsert.values()]);
  for (const id of removals) {
    if (upsert.has(id)) invalid("guidePatch", `${id} cannot be upserted and removed in the same patch`);
    result.delete(id);
  }
  for (const [id, guide] of upsert) result.set(id, guide);
  const next = [...result.values()];
  indexWorkflowGuides(next);
  return next.some(guide => guide.loftProfile) ? readGuides(next, "guides", extents) : next;
}

function readStorey(input: unknown, path: string, extents: Extents): WorkflowStorey {
  const value = object(input, path, ["storeyId", "floor", "surfaceY", "nextFloorBottomY"]);
  const floor = box(value.floor, `${path}.floor`, extents);
  const surfaceY = finite(value.surfaceY, `${path}.surfaceY`, floor.max.y, floor.max.y + 1);
  if (surfaceY === floor.max.y) {
    invalid(`${path}.surfaceY`, "expected a surface above the top floor cell and within its upper face");
  }
  const nextFloorBottomY = integer(value.nextFloorBottomY, `${path}.nextFloorBottomY`, Math.ceil(surfaceY) + 1, extents.y);
  return { storeyId: label(value.storeyId, `${path}.storeyId`), floor, surfaceY, nextFloorBottomY };
}

function levelFor(guide: WorkflowGuide, storeys: ReadonlyMap<string, WorkflowStorey>): WorkflowStorey | undefined {
  if (guide.storeyId === undefined) return;
  return requireEntry(storeys, guide.storeyId, "guides", `${guide.guideId} references unknown storey ${guide.storeyId}`);
}

function storeyVolume({ floor, surfaceY, nextFloorBottomY }: WorkflowStorey): PartBox {
  return { min: { ...floor.min, y: Math.ceil(surfaceY) }, max: { ...floor.max, y: nextFloorBottomY - 1 } };
}

export function buildingBoxes(guides: readonly WorkflowGuide[] = []): PartBox[] {
  const masses = guides.filter(guide => guide.kind === "mass");
  return (masses.length ? masses : guides.filter(guide => guide.kind === "shell")).flatMap(guide => guide.boxes);
}

function plotGuide({ width, height, length }: WorkflowSize) {
  const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: width - 1, y: height - 1, z: length - 1 } };
  return { guideId: "plot", name: "Plot", kind: "mass", boxes: [bounds] };
}

function readGeneratedPlot(value: Record<string, unknown>, size: WorkflowSize): MacroSpatialSpec {
  const guides = [plotGuide(size)];
  if (!sameWorkflowValue(guides, value.guides)) invalid("macro.guides", "expected the unchanged full plot");
  readOptional(value.bays, "macro.bays", (raw, at) => list(raw, at, 0));
  return validateMacroSpatialSpec({ ...value, guides }, size);
}

/** Builds the one origin-aligned plot, or rechecks a previously generated plot at the current size. */
export function createWorkflowPlot(size: WorkflowSize, macro: unknown = {}): MacroSpatialSpec {
  const value = record(macro, "macro", plotFields);
  if ("guides" in value || "bays" in value) return readGeneratedPlot(value, size);
  const { front = "+z", storeys = [] } = value;
  return validateMacroSpatialSpec({ guides: [plotGuide(size)], front, storeys }, size);
}

export function validateWorkflowPlot(input: unknown, size?: WorkflowSize): MacroSpatialSpec {
  const value = record(input, "macro", plotFields);
  return readGeneratedPlot(value, size ?? inferPlotSize(value.guides));
}

function inferPlotSize(input: unknown): WorkflowSize {
  const [guide] = readGuides(input, "macro.guides", workflowExtents());
  if (!guide) invalid("macro.guides", "a mass or shell guide is required");
  const { x, y, z } = guide.boxes[0].max;
  return { width: x + 1, height: y + 1, length: z + 1 };
}

/** Validates a macro layout against project dimensions and returns an independent normalized plan. Invalid input throws TypeError. */
export function validateMacroSpatialSpec(input: unknown, size?: WorkflowSize, reserveHistory?: LoftProfileBudget): MacroSpatialSpec {
  const extents = workflowExtents(size);
  const value = object(input, "macro", macroFields);
  const guides = readGuides(value.guides, "macro.guides", extents, reserveHistory);
  const byId = indexWorkflowGuides(guides);
  const envelope = buildingBoxes(guides);
  if (!envelope.length) invalid("macro.guides", "a mass or shell guide is required");
  for (const guide of guides) {
    const exteriorSteps = guide.kind === "stair" && guide.layoutFeature === "stair_edge";
    if (!exteriorSteps && interiorKinds.some(kind => kind === guide.kind)) invalid("macro.guides", `${guide.guideId} belongs to interior planning`);
  }

  const storeys = readList(value.storeys, "macro.storeys", guideLimit, (input, at) => readStorey(input, at, extents));
  const byStorey = uniqueBy(storeys, storey => storey.storeyId, "macro.storeys");
  const sorted = [...storeys].sort((a, b) => a.floor.min.y - b.floor.min.y);
  for (const { floor, storeyId, nextFloorBottomY } of sorted) {
    const above = sorted.find(other => other.storeyId !== storeyId && other.floor.min.y >= floor.min.y &&
      intersects(other.floor, floor, horizontalAxes));
    if (above && nextFloorBottomY !== above.floor.min.y) {
      invalid("macro.storeys", `${storeyId} nextFloorBottomY must equal the next floor's bottom`);
    }
    if (!covers(floor, envelope)) invalid("macro.storeys", `${storeyId} floor lies outside the building mass`);
  }
  for (const guide of guides) {
    const storey = levelFor(guide, byStorey);
    if (storey && guide.kind === "floor" && guide.boxes.some(part => !containsBox(storey.floor, part))) {
      invalid("macro.guides", `${guide.guideId} lies outside its storey floor`);
    }
  }

  const { bays: bayRows = [] } = value;
  const bays = readList(bayRows, "macro.bays", guideLimit * 2, (input, path) => {
    const value = object(input, path, ["guideId", "axis", "stride", "postWidth", "exempt", "symmetryIntent"]);
    const guideId = label(value.guideId, `${path}.guideId`);
    if (!byId.has(guideId)) invalid(`${path}.guideId`, "unknown facade guide");
    const axis = choice(value.axis, `${path}.axis`, horizontalAxes);
    const stride = integer(value.stride, `${path}.stride`, 1, extents[axis]);
    const postWidth = integer(value.postWidth, `${path}.postWidth`, 1, stride);
    return { guideId, axis, stride, postWidth, ...optionalFields(value, path, { exempt: booleanField, symmetryIntent: booleanField }) };
  });
  uniqueBy(bays, bay => `${bay.axis}:${bay.guideId}`, "macro.bays");
  const front = choice(value.front, "macro.front", fronts);
  const eaveY = readOptional(value.eaveY, "macro.eaveY", (value, path) => integer(value, path, Math.min(...envelope.map(box => box.min.y)),
    Math.max(...guides.flatMap(guide => guide.boxes.map(box => box.max.y))) + 1));
  return { guides, storeys, front, ...definedFields({ eaveY }), bays };
}

/** Minimum origin-aligned size for all coordinates and extents in a validated macro plan. */
export function requiredMacroBounds(macro: MacroSpatialSpec, current: WorkflowSize): WorkflowSize {
  const size = { ...current };
  function include({ max }: PartBox) {
    size.width = Math.max(size.width, max.x + 1);
    size.height = Math.max(size.height, max.y + 1);
    size.length = Math.max(size.length, max.z + 1);
  }
  for (const guide of macro.guides) {
    for (const volume of guide.boxes) include(volume);
    size.height = Math.max(size.height, guide.roofProfile?.eaveY ?? 0);
  }
  for (const storey of macro.storeys) {
    include(storey.floor);
    size.height = Math.max(size.height, storey.nextFloorBottomY);
  }
  for (const bay of macro.bays ?? []) {
    const side = bay.axis === "x" ? "width" : "length";
    size[side] = Math.max(size[side], bay.stride);
  }
  return size;
}

export interface WorkflowLayoutLine {
  guideId: string;
  kind: "roof_ridge" | "column_axis" | "stair_edge" | "loft_meridian";
  from: Position;
  to: Position;
}

/** Legacy lines use guide-cell coordinates. Loft meridians use horizontal cell centers and vertical faces. */
export function workflowLayoutLines(macro: MacroSpatialSpec, loftSamples?: ReadonlyMap<string, readonly EvaluatedLoftSlice[]>): WorkflowLayoutLine[] {
  const lines: WorkflowLayoutLine[] = [];
  for (const { guideId, layoutFeature, boxes, roofProfile, loftProfile, front = macro.front } of macro.guides) {
    if (loftProfile) {
      const samples = loftSamples ? loftSamples.get(guideId) ?? [] : sampleLoftProfile(loftProfile, 8, loftBoxCenter(boxes));
      for (const line of loftOutlineLines(samples)) lines.push({ guideId, kind: "loft_meridian", ...line });
      continue;
    }
    for (const box of boxes) {
      const { min, max } = box;
      const top = { x: (min.x + max.x) / 2, y: max.y, z: (min.z + max.z) / 2 };
      if (roofProfile?.ridgeAxis && roofProfile.pitch !== 0) {
        const axis = roofProfile.ridgeAxis;
        lines.push({ guideId, kind: "roof_ridge", from: { ...top, [axis]: min[axis] }, to: { ...top, [axis]: max[axis] } });
      }
      if (layoutFeature === "column_axis") {
        lines.push({ guideId, kind: layoutFeature, from: { ...top, y: min.y }, to: top });
      }
      if (layoutFeature === "stair_edge") {
        lines.push({ guideId, kind: layoutFeature, ...frontTopEdge(box, front) });
      }
    }
  }
  return lines;
}

export function interiorMatchesShell(layout: InteriorLayoutSpec | undefined, marker?: string, partIds?: readonly string[]) {
  return !!layout && !!marker && layout.baseMarker === marker && layout.permits.every(permit =>
    permit.baseMarker === marker && (!partIds || partIds.includes(permit.hostPartId)));
}

export type InteriorValidationContext = {
  /** Project bounds in cells, starting at the world origin. */
  size?: WorkflowSize;
  /** Macro plan used to resolve shell parents, room volumes and storeys. */
  macro: MacroSpatialSpec;
  /** The shell accepted by its review. Its marker must match the plan and every permit. */
  shellLock?: ShellLock;
  macroMarker?: string;
  /** Exact accepted part ownership, including covered shell layers in a replayed scene. */
  ownership: readonly PartOwnershipRecord[];
};

/** Returns an independent interior plan validated against the context's accepted shell. Invalid input throws TypeError. */
export function validateInteriorLayoutSpec(input: unknown, context: InteriorValidationContext): InteriorLayoutSpec {
  return readInterior(input, validateMacroSpatialSpec(context.macro, context.size), context.shellLock && readShellLock(context.shellLock),
    validatePartOwnership(context.ownership, context.size), workflowExtents(context.size), context.macroMarker);
}

export function readShellLock(input: unknown): ShellLock {
  return readLockParts(object(input, "shellLock", ["baseMarker", "partIds"]), "shellLock");
}

export function readWorkflowScopeLock(input: unknown): WorkflowScopeLock {
  const value = object(input, "scopeLock", ["scopeId", "baseMarker", "partIds"]);
  return { ...readLockParts(value, "scopeLock"), scopeId: label(value.scopeId, "scopeLock.scopeId") };
}

function readLockParts(value: Record<string, unknown>, path: string): ShellLock {
  const partsPath = `${path}.partIds`;
  const partIds = uniqueList(readList(value.partIds, partsPath, guideLimit * 4, label), id => id, partsPath);
  return { baseMarker: label(value.baseMarker, `${path}.baseMarker`), partIds };
}

function requireGuideKind(guides: ReadonlyMap<string, WorkflowGuide>, id: string, kinds: ReadonlySet<WorkflowGuide["kind"]>,
  path: string, message: string) {
  const guide = guides.get(id);
  if (!guide || !kinds.has(guide.kind)) invalid(path, message);
  return guide;
}

export function readInterior(input: unknown, macro: MacroSpatialSpec, shell: ShellLock | undefined, ownership: readonly PartOwnershipRecord[],
  extents: Extents, macroMarker?: string, reserveHistory?: LoftProfileBudget): InteriorLayoutSpec {
  const value = object(input, "interior", ["baseMarker", "guides", "entry", "portals", "clearances", "mechanicalAxes", "permits"]);
  const baseMarker = label(value.baseMarker, "interior.baseMarker");
  if (shell) {
    if (baseMarker !== shell.baseMarker) invalid("interior.baseMarker", "does not match the accepted shell");
  } else if (baseMarker !== macroMarker || !/^macro:[0-9a-f]{64}$/u.test(baseMarker)) {
    invalid("interior.baseMarker", "does not match the approved macro layout");
  }
  const guides = readGuides(value.guides, "interior.guides", extents, reserveHistory);
  const byId = indexWorkflowGuides([...macro.guides, ...guides]);
  const byStorey = new Map(macro.storeys.map(storey => [storey.storeyId, storey]));
  const envelope = buildingBoxes(macro.guides);
  for (const guide of guides) {
    if (exteriorKinds.some(kind => kind === guide.kind)) invalid("interior.guides", `${guide.guideId} belongs to macro planning`);
    if (!guide.boxes.every(box => covers(box, envelope))) invalid("interior.guides", `${guide.guideId} extends outside the building mass`);
    const storey = levelFor(guide, byStorey);
    if (roomKinds.has(guide.kind) && macro.storeys.length) {
      const levels = storey ? [storey] : macro.storeys;
      if (!levels.some(level => {
        const volume = storeyVolume(level);
        return guide.boxes.every(box => containsBox(volume, box));
      })) {
        invalid("interior.guides", `${guide.guideId} extends outside its storey's usable volume`);
      }
    }
  }

  const entry = position(value.entry, "interior.entry", extents);
  const portals = readInteriorPortals(value.portals, entry, extents, guides, byId, envelope);

  const clearances = readList(value.clearances, "interior.clearances", guideLimit, (input, path) => {
    const value = object(input, path, ["guideId", "boxes"]);
    const guideId = label(value.guideId, `${path}.guideId`);
    const guide = requireGuideKind(byId, guideId, clearanceKinds, path, "expected a circulation clearance guide");
    const volumes = boxes(value.boxes, `${path}.boxes`, extents);
    const adjacent = volumes.flatMap(({ min, max }) => [-1, 1].map(offset => ({
      min: { ...min, y: min.y + offset }, max: { ...max, y: max.y + offset },
    })));
    for (const volume of volumes) {
      if (!covers(volume, guide.boxes)) invalid(path, "clearance extends outside its guide");
      if (volume.min.y === volume.max.y && !covers(volume, adjacent)) invalid(path, "clearance must provide two vertically adjacent cells");
    }
    return { guideId, boxes: volumes };
  });
  uniqueBy(clearances, clearance => clearance.guideId, "interior.clearances");

  const mechanicalAxes = readList(value.mechanicalAxes, "interior.mechanicalAxes", guideLimit * 4, (input, path) => {
    const value = object(input, path, ["guideId", "from", "to"]);
    const guideId = label(value.guideId, `${path}.guideId`);
    const guide = requireGuideKind(byId, guideId, mechanicalKinds, path, "expected a mechanical guide");
    const from = position(value.from, `${path}.from`, extents), to = position(value.to, `${path}.to`, extents);
    const along = axes.filter(axis => from[axis] !== to[axis]);
    if (along.length !== 1) invalid(path, "axis must have distinct, grid-aligned endpoints");
    const axis = along[0];
    const segment = from[axis] < to[axis] ? { min: from, max: to } : { min: to, max: from };
    if (!covers(segment, guide.boxes)) invalid(path, "axis extends outside its mechanical guide");
    return { guideId, from, to };
  });

  const permitRows = list(value.permits, "interior.permits", guideLimit * 4);
  if (!shell && permitRows.length) invalid("interior.permits", "preconstruction plans cannot authorize shell apertures");
  const shellParts = new Set(shell?.partIds);
  const covered = permitRows.length ? hostCoverage(ownership, shellParts) : undefined;
  const parts = new Map(ownership.map(part => [part.partId, part]));
  const permits = permitRows.map((input, index): AperturePermit => {
    const path = `interior.permits[${index}]`;
    const value = object(input, path, ["apertureId", "hostPartId", "boxes", "purpose", "baseMarker"]);
    const apertureId = label(value.apertureId, `${path}.apertureId`);
    const hostPartId = label(value.hostPartId, `${path}.hostPartId`);
    if (value.baseMarker !== baseMarker) invalid(`${path}.baseMarker`, "does not match the accepted shell");
    const host = parts.get(hostPartId);
    const guide = host && byId.get(host.guideId);
    const purpose = choice(value.purpose, `${path}.purpose`, aperturePurposes);
    if (!shellParts.has(hostPartId) || !guide) invalid(path, "host must be an owned part of the accepted shell");
    if (!apertureHostKinds[purpose].includes(guide.kind)) {
      invalid(path, "host kind does not allow this aperture purpose");
    }
    const volumes = boxes(value.boxes, `${path}.boxes`, extents);
    if (volumes.some(volume => !covered?.(hostPartId, volume))) invalid(path, "aperture extends outside the host's owned cells");
    return { apertureId, hostPartId, boxes: volumes, purpose, baseMarker };
  });
  uniqueBy(permits, permit => permit.apertureId, "interior.permits");
  return { baseMarker, guides, entry, portals, clearances, mechanicalAxes, permits };
}
