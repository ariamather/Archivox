import { integerInRange } from "../../core/src/workflowNumbers.ts";
import { readRotationDegrees, resourceObject } from "./resource-values.ts";
import { acceptsBlockProperty, visitConditionProperties, type BlockStateResource } from "./blockstates.ts";
import { hasMatchingRotationDomains, type BlockStateDomains, type RotationCycle } from "./state-rotation.ts";

const applicationFields = new Set(["model", "x", "y", "uvlock", "weight"]);

function application(part: unknown, activation: string): { signature: string; turn: number } | undefined {
  const raw = resourceObject(part)?.apply;
  const apply = resourceObject(Array.isArray(raw) && raw.length === 1 ? raw[0] : raw);
  if (!apply || Object.keys(apply).some(key => !applicationFields.has(key))) return;
  const { model, uvlock = false, weight = 1 } = apply;
  const x = readRotationDegrees(apply.x);
  const y = readRotationDegrees(apply.y);
  if (typeof model !== "string" || !model || x === undefined || y === undefined ||
      typeof uvlock !== "boolean" || !integerInRange(weight, 1)) return;
  return { signature: JSON.stringify([model, x, uvlock, weight, activation]), turn: y / 90 };
}

/** Infer property permutations only when every use of each property agrees with the same quarter-turn cycle. */
export function inferMultipartRotationCycles(blockstate: unknown, domains: BlockStateDomains, states: BlockStateResource): RotationCycle[] {
  const raw = resourceObject(blockstate)?.multipart;
  if (states.source !== "multipart" || states.status !== "parsed" || !states.parts || !Array.isArray(raw)) return [];

  const rejected = new Set<string>();
  const groups = new Map<string, { keys: (string | undefined)[]; properties: Set<string>; duplicate: boolean }>();
  for (const { index, when } of states.parts) {
    if (!when) continue;
    const choice = "property" in when && !when.negated && when.values.length === 1
      ? application(raw[index], when.values[0]) : undefined;
    if (!choice || !("property" in when) || !acceptsBlockProperty(domains, when.property, when.values[0])) {
      visitConditionProperties(when, term => rejected.add(term.property));
      continue;
    }
    const group = groups.get(choice.signature) ?? { keys: [], properties: new Set<string>(), duplicate: false };
    group.duplicate ||= group.keys[choice.turn] !== undefined;
    group.keys[choice.turn] = when.property;
    group.properties.add(when.property);
    groups.set(choice.signature, group);
  }

  const candidates: RotationCycle[] = [];
  const destinations = new Map<string, string>();
  for (const { keys, properties, duplicate } of groups.values()) {
    const [first, second, third, fourth] = keys;
    const cycle = first && second && third && fourth ? [first, second, third, fourth] as const : undefined;
    if (!cycle || duplicate || properties.size !== 4 || !hasMatchingRotationDomains(cycle, domains)) {
      for (const property of properties) rejected.add(property);
      continue;
    }
    cycle.forEach((key, index) => {
      const target = cycle[(index + 1) % 4];
      if (destinations.has(key) && destinations.get(key) !== target) rejected.add(key);
      destinations.set(key, target);
    });
    candidates.push(cycle);
  }

  const included = new Set<string>();
  return candidates.sort().filter(cycle => {
    if (cycle.some(key => rejected.has(key) || included.has(key))) return false;
    cycle.forEach(key => included.add(key));
    return true;
  });
}
