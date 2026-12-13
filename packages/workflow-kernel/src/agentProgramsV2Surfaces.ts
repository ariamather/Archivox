import { finiteInRange, integerInRange } from "./workflowNumbers.ts";
import { isWorkflowObject } from "../../core/src/workflowGeometry.ts";
import type { Position } from "../../core/src/parts.ts";
import { AIR, blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import type { workflowMaterials } from "./agentProgramsV2Model.ts";
import { programCache } from "./agentProgramsModel.ts";
import { appendIndexed } from "../../core/src/workflowGeometry.ts";
import { buildPositionKey } from "./buildInspection.ts";

type Materials = ReturnType<typeof workflowMaterials>;
type Region = (target: unknown, visit: (p: Position) => void) => void;
type Choice = { state: string; weight: number; from?: Set<string> };
const steps = [-1, 0, 1];
const adjacentBuckets = steps.flatMap(x => steps.flatMap(y => steps.map(z => ({ x, y, z }))));

function record(value: unknown): Record<string, unknown> {
  if (!isWorkflowObject(value))
    throw new TypeError("Expected a rule or options object.");
  return value;
}
function number(value: unknown, fallback: number, min: number, max: number) {
  if (value === undefined) return fallback;
  if (!finiteInRange(value, min, max))
    throw new RangeError("Invalid surface operation parameter.");
  return value;
}
function sample(x: number, y: number, z: number, seed: number) {
  let n = seed ^ Math.imul(x, 0x1f1f1f1f) ^ Math.imul(y, 0x5f356495) ^ Math.imul(z, 0x6c8e9cf5);
  n = Math.imul(n ^ (n >>> 16), 0x85ebca6b);
  n = Math.imul(n ^ (n >>> 13), 0xc2b2ae35);
  return ((n ^ (n >>> 16)) >>> 0) / 0x100000000;
}

export function surfaceOperations(
  materials: Materials,
  defaultSeed: number,
  region: Region,
  read: (p: Position) => string,
  place: (p: Position, state: string) => boolean,
  visit: () => void,
  orient: (state: string) => string
) {
  const ids = (value: unknown) =>
    new Set((Array.isArray(value) ? value : [value]).map((v) => stateParts(materials.normalize(v)).name));
  function choices(input: unknown, replace: boolean): Choice[] {
    if (!Array.isArray(input) || !integerInRange(input.length, 1, 64)) throw new RangeError("Use 1–64 material choices.");
    return input.map((item) => {
      const rule = typeof item === "string" ? { state: item } : record(item);
      const state = materials.normalize(rule.state ?? rule.to);
      if (state === AIR) throw new TypeError("Surface operations require non-air materials.");
      return {
        state: replace ? state : orient(state),
        weight: number(rule.weight, 1, 0.000001, 1e6),
        from: replace && rule.from !== undefined ? ids(rule.from) : undefined
      };
    });
  }
  function options(input: unknown) {
    const o = input === undefined ? {} : record(input);
    const seed = number(o.seed, defaultSeed, 0, 0xffffffff),
      cluster = number(o.clusterSize, 1, 1, 4096);
    if (!Number.isInteger(seed)) throw new RangeError("Expected an integer seed.");
    const chance = number(o.chance, 1, 0, 1);
    const min = number(o.yMin, 0, -4096, 4096),
      max = number(o.yMax, min, -4096, 4096);
    if (max < min) throw new RangeError("yMax must be at least yMin.");
    function roll(p: Position, salt: number) {
      return sample(Math.floor(p.x / cluster), Math.floor(p.y / cluster), Math.floor(p.z / cluster), seed ^ salt);
    }
    const ramp = o.yMin === undefined && o.yMax === undefined ? () => 1
      : max === min ? (y: number) => Number(y >= min)
      : (y: number) => Math.max(0, Math.min(1, (y - min) / (max - min)));
    return { o, pickRoll: (p: Position) => roll(p, 0x165667b1), accepts: (p: Position) => roll(p, 0x27d4eb2d) < chance * ramp(p.y) };
  }
  function weightedPick(pool: Choice[]) {
    const total = pool.reduce((sum, c) => sum + c.weight, 0);
    return (roll: number) => {
      let draw = roll * total;
      for (const c of pool) {
        draw -= c.weight;
        if (draw < 0) return c.state;
      }
    };
  }
  function replaceWhere(target: unknown, input: unknown, settings?: unknown) {
    const pool = choices(input, true),
      { pickRoll, accepts } = options(settings);
    const bySource = programCache(name => weightedPick(pool.filter(choice => !choice.from || choice.from.has(name))));
    region(target, (p) => {
      if (!accepts(p)) return;
      const current = read(p);
      if (current === AIR) return;
      const source = stateParts(current);
      const choice = bySource(source.name)(pickRoll(p));
      if (!choice) return;
      const dest = stateParts(choice),
        domains = materials.domains(dest.name);
      for (const [key, value] of Object.entries(source.properties)) {
        if (Object.hasOwn(domains ?? {}, key) && domains?.[key]?.includes(value)) dest.properties[key] = value;
      }
      const next = materials.normalize(blockState(dest.name, dest.properties), false);
      if (next !== current) place(p, next);
    });
  }
  function scatterOnSurfaces(target: unknown, input: unknown, settings?: unknown) {
    const pick = weightedPick(choices(input, false)),
      { o, pickRoll, accepts } = options(settings);
    const filter = o.onBlocks === undefined ? undefined : ids(o.onBlocks);
    const spacing = number(o.minSpacing, 1, 0, 4096);
    // One spatial bucket per spacing cube bounds the neighborhood for distance tests.
    const scale = Math.max(1, spacing),
      buckets = new Map<string, Position[]>(),
      added = new Set<string>();
    region(target, (p) => {
      if (!accepts(p) || p.y <= 0 || read(p) !== AIR) return;
      const below = { ...p, y: p.y - 1 };
      if (added.has(buildPositionKey(below))) return;
      const { name, properties } = stateParts(read(below));
      if (filter && !filter.has(name)) return;
      const support =
        materials.fullCube(name) ||
        /(?:_table|_counter|_workbench|_barrel|:barrel)$/.test(name) ||
        (name.endsWith("_slab") && properties.type !== "bottom") ||
        (name.endsWith("_stairs") && properties.half === "top");
      if (!support) return;
      const bx = Math.floor(p.x / scale),
        by = Math.floor(p.y / scale),
        bz = Math.floor(p.z / scale);
      if (spacing > 1) {
        for (const offset of adjacentBuckets) {
          const key = [bx + offset.x, by + offset.y, bz + offset.z].join(",");
          for (const q of buckets.get(key) ?? []) {
            visit();
            if ((p.x - q.x) ** 2 + (p.y - q.y) ** 2 + (p.z - q.z) ** 2 < spacing ** 2) return;
          }
        }
      }
      if (!place(p, pick(pickRoll(p))!)) return;
      added.add(buildPositionKey(p));
      if (spacing > 1) {
        const key = [bx, by, bz].join(",");
        appendIndexed(buckets, key, p);
      }
    });
  }
  return { replaceWhere, scatterOnSurfaces };
}
