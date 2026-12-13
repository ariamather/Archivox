import type { PartBox, Position } from "../../core/src/parts.ts";
import type { WorkflowLoftProfile } from "../../core/src/workflow.ts";
import { isWorkflowObject, type Extents } from "../../core/src/workflowGeometry.ts";
import { readLocalLoftProfile, readLoftProfile } from "../../core/src/workflowGuideProfiles.ts";
import { applyAffine, applyBasis, classifyBasis, isIdentityBasis, snapLatticeCoordinate, type Basis } from "./agentProgramsV2Transform.ts";
import { axisLimit, type Paint, type PrimitiveBudget } from "./primitives/common.ts";
import { assertEllipseEnvelope, paintEllipseLoft } from "./primitives/ellipseLoft.ts";
import { readFaceLoft, type FaceLoftOptions } from "./primitives/loftShellOptions.ts";
import { firstMaterialCell, planFaceLoft } from "./primitives/loftShellPlan.ts";
import { faceEllipseSections, facePolygonSections } from "./primitives/loftShellSections.ts";
import { workflowShape } from "./workflowGeometryShapes.ts";

type LoftFrame = {
  basis: Basis;
  origin: Position;
  world(local: Position): Position;
};
type LoftHost = {
  budget: PrimitiveBudget;
  bounds: PartBox;
  extents: Extents;
  frame(): LoftFrame;
  explicitFrame(): LoftFrame | undefined;
  guideProfile(id: unknown): WorkflowLoftProfile;
  worldPaint: Paint;
  localPaint(material: unknown, world: LoftFrame["world"]): ReturnType<Paint>;
  polygon(source: unknown, material: unknown, options?: unknown): void;
  materialState(material: unknown): string;
  isTemplate(state: string): boolean;
  stage(plan: ReturnType<typeof planFaceLoft> & { firstSolid: number; states: readonly string[] }): void;
};

function ellipseSource(value: unknown): value is Record<string, unknown> {
  return isWorkflowObject(value) && (Object.hasOwn(value, "guideId") || value.kind === "ellipse");
}

function identityFrame(frame: LoftFrame) {
  const { x, y, z } = frame.origin;
  // Cancelled basis rotations can leave arithmetic drift. Any displacement still needs envelope validation.
  return x === 0 && y === 0 && z === 0 && isIdentityBasis(frame.basis);
}

function uprightPose(frame: LoftFrame): LoftFrame {
  const { basis, kind } = classifyBasis(frame.basis);
  const y = snapLatticeCoordinate(frame.origin.y);
  if (kind === "general" || !Number.isInteger(y)) {
    throw new RangeError("Face loft requires an upright frame with integral Y displacement.");
  }
  const origin = { ...frame.origin, y };
  return { basis, origin, world: local => applyAffine(basis, origin, local) };
}

function assertFaceNumericOptions(input: Record<string, unknown>) {
  // The Guest bridge serializes nonfinite numbers as null.
  if (input.wallThickness === null) throw new TypeError("wallThickness must be a finite number.");
  if (!isWorkflowObject(input.shell)) return;
  const { minCavityWidth, openings } = input.shell;
  if (minCavityWidth === null) throw new TypeError("Loft minCavityWidth must be a finite number.");
  if (!Array.isArray(openings)) return;
  for (const opening of openings) {
    if (isWorkflowObject(opening) && opening.minWidth === null) throw new TypeError("Loft opening minWidth must be a finite number.");
  }
}

export function workflowLoft(host: LoftHost) {
  const { budget } = host;
  const reserve = (slices: number, work: number) => {
    for (let i = 0; i < slices + work; i++) budget.visit();
  };

  function readWorldInline(source: Record<string, unknown>) {
    if (source.center === undefined && Array.isArray(source.slices) && source.slices.length <= 64 &&
        source.slices.some(slice => !isWorkflowObject(slice) || !Object.hasOwn(slice, "cx") || !Object.hasOwn(slice, "cz"))) {
      throw new TypeError("Inline ellipse lofts require a center or centers in every slice.");
    }
    return readLoftProfile(source, "inline ellipse loft", host.extents, [host.bounds], reserve);
  }

  function readEllipse(source: Record<string, unknown>, pose: (frame: LoftFrame) => LoftFrame = frame => frame) {
    if (Object.hasOwn(source, "guideId")) {
      if (Object.keys(source).length !== 1) throw new TypeError("Guide loft source accepts only guideId.");
      return { profile: host.guideProfile(source.guideId) };
    }
    const explicit = host.explicitFrame();
    const frame = explicit && pose(explicit);
    if (!frame || identityFrame(frame)) return { profile: readWorldInline(source) };
    const profile = readLocalLoftProfile(source, "inline ellipse loft", axisLimit, reserve);
    assertEllipseEnvelope(profile, host.bounds, frame.basis, frame.world, budget);
    return { profile, frame };
  }

  function ellipseSections(source: Record<string, unknown>, opts: FaceLoftOptions) {
    if (opts.style !== "linear") throw new TypeError("Elliptical lofts require the Y axis and linear interpolation.");
    const { profile, frame } = readEllipse(source, uprightPose);
    const pose = frame && { world: frame.world, vector: (local: Position) => applyBasis(frame.basis, local) };
    return faceEllipseSections(profile, opts.inset, budget.visit, pose);
  }

  function polygonSections(source: unknown, opts: FaceLoftOptions) {
    const frame = uprightPose(host.frame());
    return facePolygonSections(source, opts.style, opts.inset, frame.world, budget.visit);
  }

  function faceState(value: unknown) {
    const state = host.materialState(value);
    const shape = workflowShape(state);
    if (!shape.full || shape.passable || shape.approximation || host.isTemplate(state)) {
      throw new TypeError(`Face loft requires a known full collision block, received ${state}.`);
    }
    return state;
  }

  function faceLoft(source: unknown, material: unknown, input: Record<string, unknown>) {
    budget.check();
    const opts = readFaceLoft(input);
    assertFaceNumericOptions(input);
    const sections = ellipseSource(source) ? ellipseSections(source, opts) : polygonSections(source, opts);
    const states = [material, ...opts.bands.map(band => band.state)].map(faceState);
    const plan = planFaceLoft(sections, opts, budget.visit);
    host.stage({ ...plan, firstSolid: firstMaterialCell, states });
  }

  return function loft(source: unknown, material: unknown, input?: unknown) {
    if (isWorkflowObject(input) && Object.hasOwn(input, "shell")) return faceLoft(source, material, input);
    if (!ellipseSource(source)) return host.polygon(source, material, input);
    const { profile, frame } = readEllipse(source);
    const paint = frame ? (state: unknown) => host.localPaint(state, frame.world) : host.worldPaint;
    paintEllipseLoft(profile, material, input, paint, budget);
  };
}
