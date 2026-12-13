import type { Position } from "../../core/src/parts.ts";
import { axes, mapPosition } from "../../core/src/workflowGeometry.ts";
import { blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import { rotateBlockState, type QuarterTurn } from "../../mod-resources/src/state-rotation.ts";
import type { workflowMaterials } from "./agentProgramsV2Model.ts";

export type Basis = readonly [Position, Position, Position];
export const identity: Basis = [
  { x: 1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: 0, z: 1 }
];
export function applyBasis([a, b, c]: Basis, p: Position): Position {
  return mapPosition(axis => a[axis] * p.x + b[axis] * p.y + c[axis] * p.z);
}
export function applyAffine(basis: Basis, origin: Position, local: Position): Position {
  const offset = applyBasis(basis, local);
  return { x: origin.x + offset.x, y: origin.y + offset.y, z: origin.z + offset.z };
}
export function transpose([a, b, c]: Basis): Basis {
  return [
    { x: a.x, y: b.x, z: c.x },
    { x: a.y, y: b.y, z: c.y },
    { x: a.z, y: b.z, z: c.z }
  ];
}
export function compose(a: Basis, [x, y, z]: Basis): Basis {
  return [applyBasis(a, x), applyBasis(a, y), applyBasis(a, z)];
}

const transformOptionTypes = new Map([
  ["yaw", "number"], ["pitch", "number"], ["roll", "number"],
  ["mirrorX", "boolean"], ["mirrorZ", "boolean"],
]);

function cosSin(degrees: number): readonly [number, number] {
  if (degrees % 90 === 0) {
    const quarter = degrees / 90;
    const { x, z } = uprightBases[(quarter + 4) % 4][0];
    return [x, z];
  }
  const radians = degrees * Math.PI / 180;
  return [Math.cos(radians), Math.sin(radians)];
}

export function euler(options: Record<string, unknown>): Basis {
  for (const [k, v] of Object.entries(options)) {
    const type = typeof v;
    if (transformOptionTypes.get(k) !== type || type === "number" && !Number.isFinite(v)) {
      throw new TypeError("Invalid voxel.transformed option " + k);
    }
  }
  const [yaw, pitch, roll] = ["yaw", "pitch", "roll"].map(key => cosSin(Number(options[key] ?? 0) % 360));
  const [cy, sy] = yaw, [cp, sp] = pitch, [cr, sr] = roll;
  const turn: Basis = [
    { x: cy, y: 0, z: sy },
    { x: 0, y: 1, z: 0 },
    { x: -sy, y: 0, z: cy }
  ];
  const tilt: Basis = [
    { x: 1, y: 0, z: 0 },
    { x: 0, y: cp, z: sp },
    { x: 0, y: -sp, z: cp }
  ];
  const bank: Basis = [
    { x: cr, y: sr, z: 0 },
    { x: -sr, y: cr, z: 0 },
    { x: 0, y: 0, z: 1 }
  ];
  const mirror: Basis = [
    { x: options.mirrorX ? -1 : 1, y: 0, z: 0 },
    identity[1],
    { x: 0, y: 0, z: options.mirrorZ ? -1 : 1 }
  ];
  return compose(turn, compose(tilt, compose(bank, mirror)));
}

const frameTolerance = 1e-10;
const near = (a: number, b: number) => Math.abs(a - b) <= frameTolerance;

const uprightBases: readonly Basis[] = [
  identity,
  [{ x: 0, y: 0, z: 1 }, identity[1], { x: -1, y: 0, z: 0 }],
  [{ x: -1, y: 0, z: 0 }, identity[1], { x: 0, y: 0, z: -1 }],
  [{ x: 0, y: 0, z: -1 }, identity[1], { x: 1, y: 0, z: 0 }],
];
const cardinalBases: readonly Basis[] = [...uprightBases, ...uprightBases.map(([x, y, z]): Basis =>
  [mapPosition(axis => -x[axis] + 0), y, z])];

function nearBasis(basis: Basis, expected: Basis) {
  return basis.every((v, i) => axes.every(axis => near(v[axis], expected[i][axis])));
}

export function isIdentityBasis(basis: Basis): boolean {
  return nearBasis(basis, identity);
}

export const effectiveBasis = (frame: { basis?: Basis; turns: QuarterTurn }): Basis =>
  frame.basis ?? uprightBases[frame.turns];

export function snapLatticeCoordinate(value: number): number {
  const integer = Math.round(value) + 0;
  return near(value, integer) ? integer : value;
}

export function snapOrigin(origin: Position): Position {
  return mapPosition(axis => snapLatticeCoordinate(origin[axis]));
}

export function classifyBasis(basis: Basis): { kind: "cardinal" | "upright" | "general"; basis: Basis } {
  const cardinal = cardinalBases.find(candidate => nearBasis(basis, candidate));
  if (cardinal) return { kind: "cardinal", basis: cardinal };
  const [x, y, z] = basis;
  if (!axes.every(axis => near(y[axis], identity[1][axis])) || !near(x.y, 0) || !near(z.y, 0)) {
    return { kind: "general", basis };
  }
  const length = Math.hypot(x.x, x.z), c = x.x / length, s = x.z / length;
  const handedness = x.x * z.z - x.z * z.x < 0 ? -1 : 1;
  return { kind: "upright", basis: [{ x: c, y: 0, z: s }, identity[1], { x: -handedness * s, y: 0, z: handedness * c }] };
}

export type TemplateOrientation = { turn: QuarterTurn; reflectX: boolean };

/** The listed bases apply a local X reflection first, then a quarter turn. */
export function templateOrientation(basis: Basis): TemplateOrientation | undefined {
  const index = cardinalBases.findIndex(expected => nearBasis(basis, expected));
  if (index >= 0) return { turn: (index % 4) as QuarterTurn, reflectX: index >= 4 };
}

const faces: Record<string, Position> = {
  east: identity[0],
  up: identity[1],
  south: identity[2],
  west: { x: -1, y: 0, z: 0 },
  down: { x: 0, y: -1, z: 0 },
  north: { x: 0, y: 0, z: -1 }
};
type Materials = ReturnType<typeof workflowMaterials>;

/** Use the existing catalog rotation cycles for upright quarter turns, then project common properties onto legal domains. */
export function orientState(state: string, basis: Basis, materials: Materials): string {
  const [x, y, z] = basis;
  const quarterAngle = Math.atan2(x.z, x.x) / (Math.PI / 2);
  const turn = ((Math.sign(quarterAngle) * Math.round(Math.abs(quarterAngle)) + 4) % 4) as QuarterTurn;
  const upright = y.y > 0.999999;
  const reflected = x.x * z.z - x.z * z.x < 0;
  const yawOnly = upright && !reflected;
  if (yawOnly) return turn ? rotateBlockState(state, turn, materials.catalogEntry) : state;
  const { name, properties } = stateParts(state);
  const domains = materials.domains(name);
  const result = { ...properties };
  const mapFace = (side: string, allowed: readonly string[]): string => {
    if (!Object.hasOwn(faces, side)) return side;
    const v = applyBasis(basis, faces[side]);
    let best = side,
      score = -Infinity;
    for (const candidate of allowed) {
      if (!Object.hasOwn(faces, candidate)) continue;
      const n = faces[candidate],
        dot = v.x * n.x + v.y * n.y + v.z * n.z;
      if (dot > score) {
        best = candidate;
        score = dot;
      }
    }
    return best;
  };
  for (const [key, value] of Object.entries(properties)) {
    const domain = domains?.[key];
    if (!domain) continue;
    let next = value;
    if (["facing", "direction", "horizontal_facing", "vertical_direction"].includes(key)) next = mapFace(value, domain);
    if (["axis", "horizontal_axis"].includes(key) && ["x", "y", "z"].includes(value)) {
      const vector = applyBasis(basis, identity[["x", "y", "z"].indexOf(value)]);
      const axes = (["x", "y", "z"] as const).filter((a) => domain.includes(a));
      next = axes.sort((a, b) => Math.abs(vector[b]) - Math.abs(vector[a]))[0] ?? value;
    }
    if (reflected && ["hinge", "shape", "type"].includes(key))
      next = value.replace(/left|right/g, (m) => (m === "left" ? "right" : "left"));
    if (key === "rotation" && upright && reflected) next = String((4 * turn + 8 - Number(value) + 32) % 16);
    if (y.y < -0.5 && ["half", "type"].includes(key))
      next =
        ({ top: "bottom", bottom: "top", upper: "lower", lower: "upper" } as Record<string, string>)[value] ?? next;
    if (Object.hasOwn(faces, key)) {
      const dest = mapFace(key, Object.keys(properties));
      if (domains?.[dest]?.includes(value)) result[dest] = value;
    } else if (domain.includes(next)) result[key] = next;
  }
  return blockState(name, result);
}
