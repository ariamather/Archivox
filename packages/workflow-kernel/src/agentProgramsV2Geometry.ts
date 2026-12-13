import { finiteInRange, integerInRange } from "./workflowNumbers.ts";
import { boxCorners, boxSpan, isWorkflowObject, mapPosition, samePosition, workflowExtents } from "../../core/src/workflowGeometry.ts";
import type { PartBox, Position } from "../../core/src/parts.ts";
import { horizontalOffsets, isHorizontalDirection, rotateBlockState, type QuarterTurn } from "../../mod-resources/src/state-rotation.ts";
import { AIR, blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import type { createWorkflowOwnership } from "./agentProgramsOwnership.ts";
import { buildAxes, buildPositionKey, buildVolume, containsBuildPosition } from "./buildInspection.ts";
import { findBoxCell, forEachBoxCell } from "./workflowBoxCells.ts";
import { boundsOf, union } from "./workflowGeometry.ts";
import { programCache, programLimits } from "./agentProgramsModel.ts";
import { workflowPrimitives } from "./agentProgramsV2Primitives.ts";
import { workflowEngineLimits, type CompileWorkflowCandidateRequest, type workflowBudget, type workflowMaterials } from "./agentProgramsV2Model.ts";

import { applyAffine, applyBasis, classifyBasis, compose, effectiveBasis, euler, orientState, snapOrigin,
  templateOrientation, transpose, type Basis, type TemplateOrientation } from "./agentProgramsV2Transform.ts";
import { blockTemplate, reflectedTemplatePropertiesX, rotatedTemplateProperties } from "../../mod-resources/src/block-templates.ts";
import type { TemplateProfile } from "../../mod-resources/src/template-profiles.ts";
import { readWorkflowTemplate } from "./agentProgramsV2Templates.ts";
import { surfaceOperations } from "./agentProgramsV2Surfaces.ts";
import { workflowGuideReads } from "./agentProgramsV2Guides.ts";
import { workflowLoft } from "./agentProgramsV2Loft.ts";
import { stairRun } from "./primitives/stairRun.ts";
import { buildFieldShell } from "./agentProgramsFieldShell.ts";
import type { workflowDiagnostics } from "./agentProgramsV2Diagnostics.ts";
import { protectedPlans } from "./agentProgramsProtectedPlans.ts";

type Frame = {
  // The affine pose stays unsnapped through composition and ordinary grid rounding.
  basis?: Basis;
  inverseBasis?: Basis;
  accepts?: (p: Position) => boolean;
  iterate?: (visit: (p: Position) => void) => void;
  turns: QuarterTurn;
  origin: Position;
  size: Position;
  priority: number;
  aperture?: string;
  boxes: PartBox[];
};

const zero = { x: 0, y: 0, z: 0 };
const plus = (a: Position, b: Position): Position => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const subtract = (a: Position, b: Position): Position => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const inverseTurn = (turns: QuarterTurn) => ((4 - turns) % 4) as QuarterTurn;
const round = ({ x, y, z }: Position): Position => ({ x: Math.round(x) + 0, y: Math.round(y) + 0, z: Math.round(z) + 0 });
const validAperture = (value: unknown): value is string =>
  typeof value === "string" && integerInRange(value.length, 1, 256);

const quarterTurns: readonly { spin: (p: Position) => Position; originCorner: readonly [0 | 1, 0 | 1] }[] = [
  { spin: ({ x, y, z }) => ({ x, y, z }), originCorner: [0, 0] },
  { spin: ({ x, y, z }) => ({ x: -z, y, z: x }), originCorner: [1, 0] },
  { spin: ({ x, y, z }) => ({ x: -x, y, z: -z }), originCorner: [1, 1] },
  { spin: ({ x, y, z }) => ({ x: z, y, z: -x }), originCorner: [0, 1] },
];

function world(frame: Frame, position: Position): Position {
  return frame.basis ? applyAffine(frame.basis, frame.origin, position) : plus(frame.origin, quarterTurns[frame.turns].spin(position));
}

function frameBasis(parent: Frame, local: Basis) {
  const basis = compose(effectiveBasis(parent), local);
  return { basis, inverseBasis: transpose(basis) };
}

function loftFrame(frame: Frame) {
  return { basis: effectiveBasis(frame), origin: frame.origin,
    world: (position: Position) => world(frame, position) };
}

function inFrame(frame: Frame, position: Position): Position {
  const delta = subtract(position, frame.origin);
  return frame.inverseBasis ? applyBasis(frame.inverseBasis, delta) : quarterTurns[inverseTurn(frame.turns)].spin(delta);
}

function point(x: unknown, y: unknown, z: unknown): Position {
  if (![x, y, z].every(value => finiteInRange(value, -2 * programLimits.maxPlotAxis, 2 * programLimits.maxPlotAxis))) {
    throw new RangeError("Workflow coordinates must be finite and within the supported axis limit.");
  }
  return { x: x as number, y: y as number, z: z as number };
}

function object(value: unknown): Record<string, unknown> {
  if (!isWorkflowObject(value)) throw new TypeError("Expected a workflow options or coordinate object.");
  return value;
}

function pointObject(value: unknown): Position {
  const { x, y, z } = object(value);
  return point(x, y, z);
}

function explicitBox({ min, max, from, to }: Record<string, unknown>): PartBox {
  return buildVolume(pointObject(min ?? from), pointObject(max ?? to));
}

function eachBox(box: PartBox, visit: (position: Position) => void) {
  forEachBoxCell(box, (x, y, z) => visit({ x, y, z }));
}

function enclosing(boxes: readonly PartBox[]): PartBox {
  if (!boxes.length || boxes.length > workflowEngineLimits.boxes) throw new RangeError("Invalid number of boxes in a workflow scope.");
  return union(boxes)!;
}

function corners(box: PartBox, map: (p: Position) => Position): PartBox {
  return boundsOf(boxCorners(box), map)!;
}

function uniqueCells(visit: (p: Position) => void, limit = Infinity) {
  const seen = new Set<string>();
  return (p: Position) => {
    const key = buildPositionKey(p);
    if (seen.has(key)) return;
    if (seen.size >= limit) throw new RangeError("Surface operation exceeds the cell budget.");
    seen.add(key);
    visit(p);
  };
}

/** Returns the host implementations for synchronous voxel methods and the current scope size. */
export function workflowGeometry(
  request: CompileWorkflowCandidateRequest, materials: ReturnType<typeof workflowMaterials>,
  ownership: ReturnType<typeof createWorkflowOwnership>, budget: ReturnType<typeof workflowBudget>,
  diagnostics: ReturnType<typeof workflowDiagnostics>,
) {
  const { width, height, length } = request.scope.size;
  const guides = new Map(request.scene.guides.map(guide => [guide.guideId, guide]));
  const rotated = programCache((_, state: string, turns: Exclude<QuarterTurn, 0>, verify: boolean) => {
    const profile = blockTemplate(state, request.scope.templateDataVersion);
    let result: string;
    if (profile) {
      const { name, properties } = stateParts(state);
      result = blockState(name, rotatedTemplateProperties(profile, properties, turns === 3 ? -1 : turns));
    } else result = rotateBlockState(state, turns, materials.catalogEntry);
    return verify ? materials.normalize(result, false) : result;
  });
  const root: Frame = { turns: 0, origin: zero, size: { x: width, y: height, z: length }, priority: 0, boxes: [] };
  const protectedGeometry = protectedPlans(ownership, budget.visit, diagnostics.adjustBytes);
  const frames: Frame[] = [root];
  const scopes: Frame[] = [];
  const frame = () => frames[frames.length - 1];

  const guideReads = workflowGuideReads(request, guides, budget, () => scopes);
  let explicitLoftFrame: Frame | undefined;

  function parentFrame(): Frame {
    budget.visit();
    if (frames.length >= programLimits.maxParts) throw new RangeError("Too many nested voxel scopes.");
    return frame();
  }

  function within(next: Frame, run: () => void): void {
    frames.push(next);
    try { run(); } finally { frames.pop(); }
  }

  function transformed(origin: unknown, input: unknown, run: () => void): void {
    const parent = parentFrame();
    const options = object(input);
    const next: Frame = { ...parent, origin: world(parent, pointObject(origin)), ...frameBasis(parent, euler(options)),
      boxes: [], accepts: undefined, iterate: undefined };
    const previous = explicitLoftFrame;
    explicitLoftFrame = next;
    try { within(next, run); }
    finally { explicitLoftFrame = previous; }
  }

  function scope(boxOrGuide: unknown, input: unknown, run: () => void): void {
    const parent = parentFrame();
    const options = input === undefined ? {} : object(input);
    if (Object.keys(options).some(key => !["rotate", "priority", "carve"].includes(key))) {
      throw new TypeError("Unknown voxel.scope option.");
    }
    const turns = options.rotate === undefined ? 0 : options.rotate;
    if (!integerInRange(turns, 0, 3)) throw new RangeError("Scope rotation must be 0, 1, 2, or 3 quarter turns.");
    const priority = options.priority === undefined ? parent.priority : options.priority;
    if (!integerInRange(priority)) throw new RangeError("Scope priority must be a safe integer.");
    const aperture = options.carve ?? parent.aperture;
    if (aperture !== undefined && !validAperture(aperture)) throw new TypeError("Invalid scope aperture ID.");
    const descriptor = typeof boxOrGuide === "string" ? { guideId: boxOrGuide } : object(boxOrGuide);
    const guideId = descriptor.guideId;
    let guide: (typeof request.scene.guides)[number] | undefined;
    let boxes: PartBox[];
    if (typeof guideId === "string") {
      guide = guides.get(guideId);
      if (!guide) throw new Error(`Unknown voxel scope guide ${guideId}.`);
      boxes = guide.boxes.map(box => corners(box, p => inFrame(parent, p)));
      if (parent.basis) boxes = boxes.map(({ min, max }) => ({
        min: mapPosition(axis => Math.floor(min[axis])),
        max: mapPosition(axis => Math.ceil(max[axis])),
      }));
    } else {
      boxes = [explicitBox(descriptor)];
    }
    const limits = enclosing(boxes);
    const sides = mapPosition(axis => boxSpan(limits, axis));
    if (!buildAxes.every(axis => integerInRange(sides[axis], 1, programLimits.maxPlotAxis))) {
      throw new RangeError("Each workflow scope axis needs a whole number of cells within the build axis limit.");
    }
    const size = turns % 2 ? { x: sides.z, y: sides.y, z: sides.x } : sides;
    const [dx, dz] = quarterTurns[turns].originCorner;
    const shift = { x: dx * (sides.x - 1), y: 0, z: dz * (sides.z - 1) };
    const next: Frame = { turns: ((parent.turns + turns) % 4) as QuarterTurn, origin: world(parent, plus(limits.min, shift)), size, priority,
      boxes: boxes.map(({ min, max }) => buildVolume(round(world(parent, min)), round(world(parent, max)))), aperture };
    if (parent.basis) {
      Object.assign(next, frameBasis(parent, effectiveBasis({ turns: turns as QuarterTurn })));
      if (guide) next.boxes = guide.boxes;
      else {
        const bounds = boxes[0];
        next.boxes = [corners(bounds, p => round(world(parent, p)))];
        // A world cell belongs to this resampled scope if a source lattice point maps to it.
        next.accepts = p => {
          const local = subtract(inFrame(parent, p), bounds.min);
          const min = mapPosition(axis => Math.floor(local[axis]));
          const max = mapPosition(axis => Math.ceil(local[axis]));
          return findBoxCell({ min, max }, (x, y, z) => {
            const q = plus(bounds.min, { x, y, z });
            if (containsBuildPosition(bounds, q) && samePosition(round(world(parent, q)), p)) return true;
          }) === true;
        };
        next.iterate = visit => eachBox(bounds, p => visit(round(world(parent, p))));
      }
    }
    scopes.push(next);
    try { within(next, run); }
    finally { scopes.pop(); }
  }

  function contains(position: Position, activeScopes = scopes): boolean {
    if (request.expandStandalonePlot && activeScopes.length && !ownership.insideGuide(position, budget.visit, true)) return false;
    for (const scope of activeScopes) {
      if (scope.accepts && !scope.accepts(position)) return false;
      if (!scope.boxes.some(box => { budget.visit(); return containsBuildPosition(box, position); })) return false;
    }
    return true;
  }

  function assertInScope(position: Position): void {
    if (!contains(position)) throw new RangeError(`Position (${buildPositionKey(position)}) is outside the active voxel scope.`);
  }

  function transformState(state: string, turns: QuarterTurn, verify: boolean): string {
    if (turns === 0 || state === AIR) return state;
    return rotated(`${turns}:${Number(verify)}:${state}`, state, turns, verify);
  }

  function orientedTemplateShell(state: string, profile: TemplateProfile, { turn, reflectX }: TemplateOrientation, verify: boolean): string {
    if (!reflectX) return transformState(state, turn, verify);
    const { name, properties } = stateParts(state);
    const reflected = blockState(name, reflectedTemplatePropertiesX(profile, properties));
    const result = transformState(reflected, turn, false);
    return verify ? materials.normalize(result, false) : result;
  }

  function oriented(state: string, inverse = false): string {
    const f = frame();
    if (!f.basis) return transformState(state, inverse ? inverseTurn(f.turns) : f.turns, !inverse);
    if (state === AIR) return state;
    const basis = inverse ? f.inverseBasis! : f.basis;
    const profile = blockTemplate(state, request.scope.templateDataVersion);
    if (profile) {
      const orientation = templateOrientation(basis);
      if (orientation) return orientedTemplateShell(state, profile, orientation, !inverse);
    }
    const result = orientState(state, basis, materials);
    return inverse ? result : materials.normalize(result, false);
  }

  function localPoint(args: readonly unknown[], offset = 0): Position {
    return round(world(frame(), point(args[offset], args[offset + 1], args[offset + 2])));
  }

  function localBox(args: readonly unknown[], offset = 0): PartBox {
    return buildVolume(localPoint(args, offset), localPoint(args, offset + 3));
  }

  function eachLocalBox(args: readonly unknown[], offset: number, visit: (p: Position) => void) {
    if (!frame().basis) return eachBox(localBox(args, offset), visit);
    const bounds = buildVolume(round(point(args[offset], args[offset + 1], args[offset + 2])),
      round(point(args[offset + 3], args[offset + 4], args[offset + 5])));
    eachBox(bounds, p => visit(round(world(frame(), p))));
  }

  function scopeCells(visit: (position: Position) => void, active = scopes.at(-1)): void {
    if (!active) throw new Error("A whole-scope edit needs voxel.scope().");
    if (active.iterate) return active.iterate(visit);
    const { boxes } = active;
    let include = visit;
    if (boxes.length > 1) {
      const unique = uniqueCells(visit);
      include = position => { budget.visit(); unique(position); };
    }
    for (const box of boxes) eachBox(box, include);
  }

  function template(x: unknown, y: unknown, z: unknown, spec: unknown): void {
    const position = localPoint([x, y, z]);
    assertInScope(position);
    const active = frame();
    const orientation = templateOrientation(effectiveBasis(active));
    if (!orientation) throw new Error("unsupported_transform: templates require an upright cardinal basis.");
    const { state, intent } = readWorkflowTemplate(spec, materials, orientation, request.scope.templateDataVersion);
    ownership.write(position, { kind: "place", state, priority: active.priority, template: intent });
  }

  function placement(material: unknown, noun = "blocks") {
    const state = materials.normalize(material);
    if (state === AIR) throw new Error(`Use voxel.clearOwn or voxel.carve to remove ${noun}.`);
    return { kind: "place", state: oriented(state), priority: frame().priority } as const;
  }

  function nativeBlock(...args: unknown[]): void {
    const position = localPoint(args);
    assertInScope(position);
    ownership.write(position, placement(args[3], "a block"));
  }

  function get(...args: unknown[]): string {
    budget.visit();
    const position = localPoint(args);
    if (!contains(position)) return AIR;
    return oriented(ownership.read(position), true);
  }

  function box(...args: unknown[]): void {
    const intent = placement(args[6]);
    eachLocalBox(args, 0, position => { assertInScope(position); ownership.write(position, intent); });
  }

  function editCells(args: readonly unknown[], start: number, visit: (p: Position) => void, usage: string) {
    switch (args.length - start) {
      case 0: return scopeCells(visit);
      case 3: return visit(localPoint(args, start));
      case 6: return eachLocalBox(args, start, visit);
      default: throw new TypeError(usage);
    }
  }

  function clearOwn(...args: unknown[]): void {
    editCells(args, 0, position => {
      assertInScope(position);
      ownership.write(position, { kind: "clearOwn" });
    }, "voxel.clearOwn takes zero, three, or six coordinates.");
  }

  function carve(...args: unknown[]): void {
    const named = typeof args[0] === "string";
    const apertureId = named ? args[0] as string : frame().aperture;
    if (apertureId === undefined ? !request.shellBaseline : !validAperture(apertureId)) throw new TypeError("voxel.carve needs an aperture ID.");
    editCells(args, Number(named), position => {
      assertInScope(position);
      ownership.write(position, { kind: "carve", apertureId, priority: frame().priority });
    }, "voxel.carve takes an aperture ID and zero, three, or six coordinates.");
  }

  function multi(kind: "door" | "bed", x: unknown, y: unknown, z: unknown, material: unknown, side?: unknown): void {
    const start = point(x, y, z);
    let { name, properties } = stateParts(materials.normalize(material));
    if (kind === "door" && name.endsWith("_planks")) ({ name, properties } = stateParts(materials.normalize(name.replace(/_planks$/u, "_door"), false)));
    const facing = side ?? properties.facing;
    if (!name.endsWith(`_${kind}`) || !isHorizontalDirection(facing)) throw new TypeError(`voxel.${kind} needs a ${kind} state and horizontal facing.`);
    const dir = horizontalOffsets[facing];
    const second = kind === "door" ? { ...start, y: start.y + 1 } : plus(start, { ...dir, y: 0 });
    const positions = [start, second].map(position => round(world(frame(), position)));
    positions.forEach(assertInScope);
    if (buildPositionKey(positions[0]) === buildPositionKey(positions[1])) throw new RangeError(`Both ${kind} cells map to the same block.`);
    const states = kind === "door" ? [{ half: "lower" }, { half: "upper" }] : [{ part: "foot" }, { part: "head" }];
    if (frame().basis) {
      const delta = subtract(positions[1], positions[0]);
      const first = stateParts(oriented(blockState(name, { ...properties, facing, ...states[0] } as Record<string, string>))).properties;
      const offset = horizontalOffsets[first.facing as keyof typeof horizontalOffsets];
      const expected = kind === "door" ? { x: 0, y: first.half === "lower" ? 1 : -1, z: 0 } : offset && { ...offset, y: 0 };
      if (!expected || !samePosition(delta, expected)) throw new RangeError("Transformed " + kind + " cells must remain adjacent and aligned.");
    }
    ownership.writeGroup(positions.map((position, index) => {
      const state = materials.normalize(blockState(name, { ...properties, facing, ...states[index] } as Record<string, string>), false);
      return { position, intent: { kind: "place", state: oriented(state), priority: frame().priority } };
    }));
  }

  function state(id: unknown, props: unknown): string {
    const { name, properties } = stateParts(materials.normalize(id));
    for (const [key, value] of Object.entries(object(props))) {
      if (!["number", "string", "boolean"].includes(typeof value)) throw new TypeError("Invalid block property value.");
      properties[key] = String(value);
    }
    return materials.normalize(blockState(name, properties), false);
  }

  function region(target: unknown, visit: (position: Position) => void) {
    const guide = typeof target === "string" && target !== "scope" ? guides.get(target) : undefined;
    const include = frame().basis || (guide?.boxes.length ?? 0) > 1 ? uniqueCells(visit, programLimits.maxBlocks) : visit;
    function cell(p: Position) {
      budget.visit();
      assertInScope(p);
      include(p);
    }
    if (target === "scope") {
      const active = scopes.at(-1);
      if (active) scopeCells(cell, active);
      else eachBox(request.scope.writeRange ?? request.scope.projectBounds, cell);
    } else if (typeof target === "string") {
      if (!guide) throw new Error("Unknown voxel scope guide " + target);
      for (const box of guide.boxes) eachBox(box, cell);
    } else {
      const { min, max } = explicitBox(object(target));
      eachLocalBox([min.x, min.y, min.z, max.x, max.y, max.z], 0, cell);
    }
  }
  const surfaces = surfaceOperations(materials, request.seed, region, ownership.read,
    (p, state) => ownership.placeIfWritable(p, state, frame().priority), budget.visit, oriented);
  function worldPaint(material: unknown) {
    budget.check();
    const intent = placement(material);
    return (position: Position) => {
      assertInScope(position);
      ownership.write(position, intent);
    };
  }
  function localPaint(material: unknown, toWorld: (position: Position) => Position) {
    const put = worldPaint(material);
    return (position: Position) => put(round(toWorld(position)));
  }

  const { loft: polygon, ...primitives } = workflowPrimitives(material => {
    const active = frame();
    return localPaint(material, position => world(active, position));
  }, budget);
  const loft = workflowLoft({
    budget, bounds: request.scope.projectBounds, extents: workflowExtents(request.scope.size),
    frame: () => loftFrame(frame()), explicitFrame: () => explicitLoftFrame && loftFrame(explicitLoftFrame),
    guideProfile: id => guideReads.read(id).loftProfile, worldPaint, localPaint, polygon,
    materialState: value => placement(value, "a face loft shell").state,
    isTemplate: state => !!blockTemplate(state, request.scope.templateDataVersion),
    stage: plan => protectedGeometry.stage(plan, frame().priority, assertInScope, contains),
  });

  function uprightFrame(method: string) {
    const active = frame();
    const { basis, kind } = classifyBasis(effectiveBasis(active));
    const origin = snapOrigin(active.origin);
    if (kind !== "cardinal" || !buildAxes.every(axis => Number.isInteger(origin[axis]))) {
      throw new RangeError(`voxel.${method} requires an upright, cardinal cell frame.`);
    }
    return { ...active, origin, basis, inverseBasis: transpose(basis) };
  }

  function fieldShell(...args: [unknown, unknown, ...unknown[]]): void {
    budget.check();
    const active = uprightFrame("fieldShell");
    const scopeSnapshot = scopes.slice();
    buildFieldShell({ ownership, retained: protectedGeometry, diagnostics, materials,
      palette: request.palette, priority: active.priority, visit: budget.visit,
      world: position => world(active, position), local: position => inFrame(active, position),
      contains: position => contains(position, scopeSnapshot), assertInScope, orient: oriented,
    }, ...args);
  }

  function stairs(...args: [unknown, unknown, ...unknown[]]): void {
    budget.check();
    const active = uprightFrame("stairRun");
    const positionInScope = (local: Position) => {
      const position = round(world(active, local));
      assertInScope(position);
      return position;
    };
    const worldState = programCache(state => oriented(state));
    stairRun({ materials, groundY: -active.origin.y, visit: budget.visit, assertAperture: ownership.assertAperture,
      world: local => round(world(active, local)),
      read: local => ownership.read(positionInScope(local)),
      place: (local, material) => {
        const position = positionInScope(local), state = worldState(material);
        ownership.writeGuarded(position, { kind: "place", state, priority: active.priority });
        return ownership.read(position) === state;
      },
      clear: (local, carve) => {
        const position = positionInScope(local);
        ownership.writeGuarded(position, carve === "own" ? { kind: "clearOwn" }
          : { kind: "carve", apertureId: carve.apertureId, priority: active.priority });
        return ownership.read(position);
      },
    }, ...args);
  }

  return {
    scope, transformed, guideReads, protectedGeometry, size: () => frame().size, methods: {
      ...surfaces, ...primitives, loft, fieldShell, stairRun: stairs, template, block: nativeBlock, set: nativeBlock, get, box, clearOwn, carve, state,
    door: (x: unknown, y: unknown, z: unknown, material: unknown, side?: unknown) => multi("door", x, y, z, material, side),
    bed: (x: unknown, y: unknown, z: unknown, material: unknown, side?: unknown) => multi("bed", x, y, z, material, side) } };
}
