import type { Position } from "../../core/src/parts.ts";
import { blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import type { createWorkflowOwnership } from "./agentProgramsOwnership.ts";
import type { protectedPlans } from "./agentProgramsProtectedPlans.ts";
import { programLimits } from "./agentProgramsModel.ts";
import type { WorkflowDiagnostics, workflowDiagnostics } from "./agentProgramsV2Diagnostics.ts";
import type { CompileWorkflowCandidateRequest, workflowMaterials } from "./agentProgramsV2Model.ts";
import { isFullFieldSeal, resolveFieldForms } from "./primitives/fieldFormMaterials.ts";
import { verifyFieldClearance, type FieldClearanceRoute } from "./primitives/fieldFormClearance.ts";
import { fieldFormError, fieldFormImproves, fullFieldFormError, planFieldForm, sampleFieldForm,
  type FieldFormSamples } from "./primitives/fieldForms.ts";
import { fieldCell, planFieldShell } from "./primitives/fieldShellPlan.ts";
import { fieldFields, readFieldShellSource, type FieldShellSource } from "./primitives/fieldShellSource.ts";
import { fieldSealScratchBytes, preflightPairedTops, verifyFieldShell } from "./primitives/fieldShellVerify.ts";
import { finiteInRange } from "./workflowNumbers.ts";

type Host = {
  ownership: ReturnType<typeof createWorkflowOwnership>;
  retained: ReturnType<typeof protectedPlans>;
  diagnostics: ReturnType<typeof workflowDiagnostics>;
  materials: ReturnType<typeof workflowMaterials>;
  palette: CompileWorkflowCandidateRequest["palette"];
  priority: number;
  visit: () => void;
  world(position: Position): Position;
  local(position: Position): Position;
  contains(position: Position): boolean;
  assertInScope(position: Position): void;
  orient(state: string): string;
};

type Fallback = keyof WorkflowDiagnostics["fallbackReasons"];
const skipped = 255;
const quarterPoints = [[-.25, -.25], [.25, -.25], [-.25, .25], [.25, .25]] as const;
const maxRoutePoints = 256;

function readRoutes(input: unknown, world: Host["world"]): FieldClearanceRoute[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length === 0 || input.length > 8) throw new RangeError("fieldShell clearance needs 1 to 8 routes.");
  let pointCount = 0;
  const names = new Set<string>();
  return input.map(entry => {
    const { name, points } = fieldFields(entry, ["name", "points"], "clearance route");
    if (typeof name !== "string" || !name.trim() || name.length > 64 || names.has(name)) {
      throw new TypeError("fieldShell clearance routes need distinct names of 1 to 64 characters.");
    }
    names.add(name);
    if (!Array.isArray(points) || points.length < 2 || (pointCount += points.length) > maxRoutePoints) {
      throw new RangeError(`fieldShell clearance needs at least two points per route and at most ${maxRoutePoints} in total.`);
    }
    return { name, points: points.map(point => {
      if (!Array.isArray(point) || point.length !== 3 ||
          !point.every(n => finiteInRange(n, -2 * programLimits.maxPlotAxis, 2 * programLimits.maxPlotAxis))) {
        throw new RangeError("fieldShell clearance points must be finite [x,y,z] feet positions.");
      }
      const { x, y, z } = world({ x: point[0], y: point[1], z: point[2] });
      return { x: x + 0.5, y, z: z + 0.5 };
    }) };
  });
}

function readOptions(input: unknown, host: Host) {
  const options = fieldFields(input, ["faces", "finish", "clearance"], "options");
  const faces = fieldFields(options.faces, ["outer", "soffit", "side", "ridge"], "faces");
  function seal(material: unknown) {
    const state = host.orient(host.materials.normalize(material));
    if (!isFullFieldSeal(state)) throw new TypeError(`fieldShell needs known full collision seal backing, received ${state}.`);
    return state;
  }
  const outer = seal(faces.outer), side = faces.side === undefined ? outer : seal(faces.side);
  const soffit = faces.soffit === undefined ? side : seal(faces.soffit), ridge = faces.ridge === undefined ? outer : seal(faces.ridge);
  const finish = options.finish === undefined ? {} : fieldFields(options.finish, ["mode", "strict"], "finish");
  const { mode = "full", strict = false } = finish;
  if ((mode !== "full" && mode !== "forms") || typeof strict !== "boolean" || (strict && mode !== "forms")) {
    throw new TypeError("fieldShell finish must be full or forms. Strict applies to forms only.");
  }
  const routes = readRoutes(options.clearance, host.world);
  return { outer, soffit, side, ridge, routes, finish: mode, strict, outerInput: faces.outer as string };
}

function finishedTop(expected: string, actual: string, y: number) {
  if (!sampleFieldForm(actual, y, "top")) return false;
  if (expected === actual) return true;
  const { name, properties } = stateParts(actual);
  return name.endsWith("_stairs") && blockState(name, { ...properties, shape: "straight" }) === expected;
}

export function buildFieldShell(host: Host, sourceInput: unknown, optionsInput: unknown, ...extra: unknown[]): void {
  if (extra.length) throw new TypeError("voxel.fieldShell takes a source and options.");
  const { ownership, diagnostics, visit } = host;
  let activeBytes = 0;
  function charge(bytes: number) { activeBytes += bytes; diagnostics.adjustBytes(bytes); }
  try {
    // Bounded descriptors, material variants and plan-local transient data.
    charge(64 * 1024);
    const source = readFieldShellSource(sourceInput, visit, charge);
    const options = readOptions(optionsInput, host);
    const variants = options.finish === "forms" ? resolveFieldForms(options.outerInput, host.materials, host.palette, { strict: options.strict }) : undefined;
    const forms = variants && { ...variants, full: options.outer };
    for (const { reason } of forms?.unavailable ?? []) {
      visit();
      diagnostics.material(reason);
    }
    const plan = planFieldShell(source, p => {
      const { x, y, z } = host.world(p);
      return { x: Math.round(x), y: Math.round(y), z: Math.round(z) };
    }, p => host.local(p), visit, charge);
    const { cells, grid, room } = plan;
    diagnostics.plan(plan.plannedCells);
    const fitTops = forms && source.kind === "heightPair" ? preflightPairedTops(plan, visit, charge) : undefined;
    const stateIds = new Map<string, number>(), states: string[] = [];
    const expect = new Uint8Array(grid.size);
    charge(expect.byteLength);
    const upper = new Map<number, ReturnType<typeof ownership.protectedStamp>>();
    const worldY = host.world({ x: 0, y: 0, z: 0 }).y;

    function retainedBytes() {
      return 64 * 1024 + cells.byteLength + (room?.byteLength ?? 0) + expect.byteLength +
        (fitTops?.byteLength ?? 0) + upper.size * 96;
    }

    function validateAir(position: Position) {
      if (!ownership.protectedAir(position)) throw new Error(`fieldShell reserved air is obstructed at world (${position.x},${position.y},${position.z}).`);
    }

    function inspectPlan() {
      for (let at = 0; at < grid.size; at++) {
        visit();
        const cell = cells[at];
        if (!cell || cell === fieldCell.skin) continue;
        const position = grid.position(at);
        host.assertInScope(position);
        ownership.protectedDomain(position);
        if (cell === fieldCell.sky || cell === fieldCell.cavity) validateAir(position);
        if (cell === fieldCell.upper) {
          const stamp = ownership.protectedStamp(position);
          if (stamp !== undefined) {
            charge(96);
            upper.set(at, stamp);
          }
        }
      }
    }

    function stateId(state: string) {
      const existing = stateIds.get(state);
      if (existing !== undefined) return existing;
      states.push(state);
      stateIds.set(state, states.length);
      return states.length;
    }

    function topSamples(position: Position) {
      return quarterPoints.map(([dx, dz]) => {
        visit();
        const local = host.local({ x: position.x + dx, y: position.y, z: position.z + dz });
        return source.top(local.x, local.z) + worldY;
      }) as unknown as FieldFormSamples;
    }

    function fitTop(position: Position, at: number): { state: string; fallback?: Fallback } {
      if (!forms) return { state: options.outer };
      const backing = { ...position, y: position.y - 1 };
      const backingKind = cells[at - grid.plane];
      const candidate = planFieldForm({ position, face: "top", approved: true, target: topSamples(position),
        backing: { position: backing, state: material(backingKind) } }, forms);
      diagnostics.candidates(candidate.tested);
      return { state: candidate.state, fallback: candidate.reason === "form" ? undefined : candidate.reason };
    }

    function material(cell: number) {
      switch (cell) {
        case fieldCell.soffit: return options.soffit;
        case fieldCell.side: return options.side;
        case fieldCell.ridge: return options.ridge;
        default: return options.outer;
      }
    }

    function mandatoryState(position: Position, at: number) {
      if (fitTops?.[at]) {
        const { state, fallback } = fitTop(position, at);
        if (fallback) diagnostics.fallback(fallback);
        return state;
      }
      const cell = cells[at];
      if (forms && cell === fieldCell.outer) diagnostics.fallback("unapproved");
      return material(cell);
    }

    function* placements() {
      for (let at = 0; at < grid.size; at++) {
        visit();
        const cell = cells[at];
        if (cell < fieldCell.soffit) continue;
        const position = grid.position(at);
        if (cell !== fieldCell.skin) {
          const state = mandatoryState(position, at);
          expect[at] = stateId(state);
          yield { position, state };
          continue;
        }
        if (!host.contains(position) || !ownership.protectedDomain(position, false)) {
          expect[at] = skipped;
          if (forms) diagnostics.fallback("domain");
          continue;
        }
        const { state, fallback } = fitTop(position, at);
        yield { position, state, optional: true, settled(accepted: boolean) {
          expect[at] = accepted ? stateId(state) : skipped;
          if (!forms) return;
          if (!accepted) diagnostics.fallback("ownership");
          else if (fallback) diagnostics.fallback(fallback);
        } };
      }
    }

    function isFittedTop(at: number, state: string) {
      return state !== options.outer && (cells[at] === fieldCell.skin || fitTops?.[at] === 1);
    }

    function verifyPairedFit(at: number, position: Position, expected: string, actual: string) {
      if (!fitTops?.[at] || actual === expected) return;
      const { x, y, z } = position;
      const target = topSamples(position);
      const samples = sampleFieldForm(actual, y, "top");
      if (!samples || !fieldFormImproves(fieldFormError(samples, target), fullFieldFormError(y, "top", target))) {
        throw new Error(`fieldShell paired top no longer improves on the full block at world (${x},${y},${z}).`);
      }
    }

    function finalSeal(at: number) {
      const position = grid.position(at), expected = expect[at];
      if (expected === skipped) return false;
      const state = states[expected - 1];
      const actual = ownership.assertProtectedPlacement(position, isFittedTop(at, state)
        ? actual => finishedTop(state, actual, position.y) : state, host.priority);
      verifyPairedFit(at, position, state, actual);
      return isFullFieldSeal(actual);
    }

    function verify() {
      for (let at = 0; at < grid.size; at++) {
        visit();
        const cell = cells[at];
        if (!cell || cell >= fieldCell.soffit) continue;
        const position = grid.position(at);
        if (cell !== fieldCell.upper) validateAir(position);
        else if (ownership.protectedStamp(position) !== upper.get(at)) {
          throw new Error(`fieldShell upper opening changed at world (${position.x},${position.y},${position.z}).`);
        }
      }
      diagnostics.adjustBytes(grid.size * fieldSealScratchBytes);
      try { verifyFieldShell(plan, finalSeal, visit, fitTops); }
      finally { diagnostics.adjustBytes(-grid.size * fieldSealScratchBytes); }
      verifyFieldClearance(options.routes, {
        visit, read(position) {
          if (!host.contains(position) || !ownership.protectedDomain(position, false)) {
            throw new RangeError(`fieldShell clearance lies outside the allowed scope at world (${position.x},${position.y},${position.z}).`);
          }
          return ownership.read(position);
        },
      });
    }

    inspectPlan();
    host.retained.retain(grid.size, verify, () => {
      let transactionBytes = 0;
      try {
        ownership.writeProtectedGroup(placements(), host.priority, layers => {
          const bytes = 256 + 96 * layers;
          transactionBytes += bytes;
          charge(bytes);
        });
      } finally { charge(-transactionBytes); }
    });
    // Retention starts with the same buffers already counted as active, so transfer the charge.
    activeBytes -= retainedBytes();
  } finally {
    diagnostics.adjustBytes(-activeBytes);
  }
}
