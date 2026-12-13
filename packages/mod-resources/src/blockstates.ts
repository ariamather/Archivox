import { isWorkflowObject as isRecord } from "../../core/src/workflowGeometry.ts";
import { resourceIdentifier } from "./resource-values.ts";

export type BlockStateProperties = Record<string, string>;
type Variant = Record<string, string[]>;

export type Condition =
  | { property: string; values: string[]; negated: boolean }
  | { all: Condition[] }
  | { any: Condition[] };

export type BlockStateResource = {
  path: string;
  source: "variants" | "multipart" | "unknown";
  status: "parsed" | "partial" | "unavailable";
  issue?: "invalid-json" | "unrecognized-format" | "invalid-entries" | "resource-limit" | "unreadable-entry";
  properties: { name: string; values: string[] }[];
  variants: Variant[];
  conditions?: Condition[];
  parts?: { index: number; when?: Condition }[];
};

type BlockWithStates = { states?: BlockStateResource };

export const propertyToken = /^[a-z0-9_.-]{1,128}$/;
const stateId = "[a-z0-9_.-]+:[a-z0-9_./-]+";
const stateToken = "[^=[\\],\\s]+";
const statePattern = new RegExp(`^(${stateId})(?:\\[(${stateToken}=${stateToken}(?:,${stateToken}=${stateToken})*)\\])?$`, "u");
export const maxBlockStateEntries = 4096;
const maxConditions = 8192;
const maxDepth = 16;

export function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function acceptsBlockProperty(domains: Readonly<Record<string, readonly string[]>>, key: string, value: string): boolean {
  return ownValue(domains, key)?.includes(value) === true;
}

function comparePropertyNames([a]: [string, unknown], [b]: [string, unknown]) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function formatSortedBlockState(id: string, entries: [string, string][]): string {
  return formatBlockState(id, Object.fromEntries(entries.sort(comparePropertyNames)));
}

type PropertyCondition = Extract<Condition, { property: string }>;

export function visitConditionProperties(condition: Condition, visit: (term: PropertyCondition) => void): void {
  if ("property" in condition) visit(condition);
  else ("all" in condition ? condition.all : condition.any).forEach(child => visitConditionProperties(child, visit));
}

export function conditionApplies(condition: Condition, lookup: (key: string) => string | undefined): boolean {
  if ("all" in condition) return condition.all.every(child => conditionApplies(child, lookup));
  if ("any" in condition) return condition.any.some(child => conditionApplies(child, lookup));
  const value = lookup(condition.property);
  return value !== undefined && condition.values.includes(value) !== condition.negated;
}

function readValues(value: string): string[] | undefined {
  const values = value.split("|");
  if (values.length > 128 || values.some((item) => !propertyToken.test(item))) return;
  return [...new Set(values)].sort();
}

export function readVariant(key: string): Variant | undefined {
  const pairs: [string, string[]][] = [];
  const names = new Set<string>();
  if (key === "") return {};
  for (const assignment of key.split(",")) {
    const equals = assignment.indexOf("=");
    if (equals < 1) return;
    const name = assignment.slice(0, equals);
    const values = readValues(assignment.slice(equals + 1));
    if (!propertyToken.test(name) || names.has(name) || !values) return;
    names.add(name);
    pairs.push([name, values]);
  }
  return Object.fromEntries(pairs.sort(comparePropertyNames));
}

function hasModel(value: unknown): boolean {
  const entries = Array.isArray(value) ? value : [value];
  return entries.length > 0 && entries.every(entry => isRecord(entry) && resourceIdentifier(entry.model) !== undefined);
}

export function unavailableBlockState(path: string, issue: BlockStateResource["issue"]): BlockStateResource {
  return { path, source: "unknown", status: "unavailable", issue, properties: [], variants: [] };
}

export function readBlockState(path: string, json: unknown): BlockStateResource {
  if (!isRecord(json)) return unavailableBlockState(path, "unrecognized-format");
  const variants = isRecord(json.variants) ? json.variants : undefined;
  const multipart = Array.isArray(json.multipart) ? json.multipart : undefined;
  if (!variants && !multipart) return unavailableBlockState(path, "unrecognized-format");

  const properties = new Map<string, Set<string>>();
  const patterns: Variant[] = [];
  const conditions: Condition[] = [];
  const parts: NonNullable<BlockStateResource["parts"]> = [];
  let invalid = Object.hasOwn(json, "variants") && Object.hasOwn(json, "multipart");
  let recognized = 0;
  let conditionCount = 0;
  let limited = false;

  function observe(property: string, values: string[]) {
    const known = properties.get(property) ?? new Set();
    for (const value of values) known.add(value);
    properties.set(property, known);
  }

  function readCondition(value: unknown, depth = 0): Condition | undefined {
    if (++conditionCount > maxConditions || depth > maxDepth) {
      limited = true;
      return;
    }
    if (!isRecord(value)) return;
    const keys = Object.keys(value).sort();
    if (!keys.length) return;
    if (keys.length === 1 && (keys[0] === "OR" || keys[0] === "AND")) {
      const operator = keys[0];
      const children = value[operator];
      if (!Array.isArray(children) || !children.length) return;
      const branches: Condition[] = [];
      for (const child of children) {
        const branch = readCondition(child, depth + 1);
        if (branch) branches.push(branch);
        else {
          invalid = true;
          // Ignoring an invalid conjunction term would broaden the condition.
          if (operator === "AND" || limited) return;
        }
      }
      if (!branches.length) return;
      return operator === "AND" ? { all: branches } : { any: branches };
    }

    const terms: Condition[] = [];
    for (const property of keys) {
      const raw = value[property];
      if (!propertyToken.test(property) || !["string", "boolean", "number"].includes(typeof raw)) return;
      const text = String(raw);
      const negated = text.startsWith("!");
      const values = readValues(negated ? text.slice(1) : text);
      if (!values) return;
      terms.push({ property, values, negated });
    }
    return terms.length === 1 ? terms[0] : { all: terms };
  }

  if (variants) {
    const keys = Object.keys(variants).sort();
    limited = keys.length > maxBlockStateEntries;
    for (const key of keys.slice(0, maxBlockStateEntries)) {
      const pattern = readVariant(key);
      if (!pattern || !hasModel(variants[key])) {
        invalid = true;
        continue;
      }
      recognized++;
      patterns.push(pattern);
      for (const [property, values] of Object.entries(pattern)) observe(property, values);
    }
  } else if (multipart) {
    limited = multipart.length > maxBlockStateEntries;
    for (const [index, part] of multipart.slice(0, maxBlockStateEntries).entries()) {
      if (!isRecord(part) || !hasModel(part.apply)) {
        invalid = true;
        continue;
      }
      if (!Object.hasOwn(part, "when")) {
        parts.push({ index });
        recognized++;
        continue;
      }
      const condition = readCondition(part.when);
      if (!condition) {
        invalid = true;
        continue;
      }
      recognized++;
      parts.push({ index, when: condition });
      conditions.push(condition);
      visitConditionProperties(condition, term => {
        if (!term.negated) observe(term.property, term.values);
      });
    }
  }

  const issue = limited ? "resource-limit" : invalid || !recognized ? "invalid-entries" : undefined;
  return {
    path,
    source: variants ? "variants" : "multipart",
    status: recognized ? issue ? "partial" : "parsed" : "unavailable",
    ...(issue && { issue }),
    properties: [...properties.keys()].sort().map((name) => ({ name, values: [...properties.get(name)!].sort() })),
    variants: patterns,
    ...(conditions.length > 0 && { conditions }),
    ...(parts.length > 0 && { parts }),
  };
}

/** A representative authored variant for a new draft. */
export function initialBlockProperties(block: BlockWithStates): BlockStateProperties {
  const variants = block.states?.variants;
  const first = variants?.find((variant) => Object.keys(variant).length) ?? variants?.[0];
  return Object.fromEntries(Object.entries(first ?? {}).map(([key, values]) => [key, values[0]]));
}

function matchesCondition(
  condition: Condition, current: BlockStateProperties, changed: string,
): { matches: boolean; evidence: boolean } {
  if ("property" in condition) {
    const { property, values, negated } = condition;
    if (!Object.hasOwn(current, property)) return { matches: true, evidence: false };
    const includes = values.includes(current[property]);
    return { matches: negated !== includes, evidence: property === changed && !negated && includes };
  }

  if ("any" in condition) {
    const branches = condition.any.map((child) => matchesCondition(child, current, changed));
    return { matches: branches.some((result) => result.matches), evidence: branches.some((result) => result.evidence) };
  }
  const branches = condition.all.map((child) => matchesCondition(child, current, changed));
  const matches = branches.every((result) => result.matches);
  return { matches, evidence: matches && branches.some((result) => result.evidence) };
}

/** Preserve omitted fields and unobserved values when editing an existing state. */
export function updateBlockProperty(
  block: BlockWithStates, current: BlockStateProperties, name: string, value: string | null,
): BlockStateProperties | null {
  const states = block.states;
  if (!states?.properties.some((property) => property.name === name)) return null;
  if (value === null) return Object.fromEntries(Object.entries(current).filter(([key]) => key !== name));

  const known = new Map(states.properties.map((property) => [property.name, property.values]));
  if (!known.get(name)?.includes(value)) return null;
  if (Object.hasOwn(current, name) && current[name] === value) return { ...current };
  const next = { ...current, [name]: value };
  const observed = Object.fromEntries(Object.entries(next).filter(([key, entry]) => known.get(key)?.includes(entry)));

  if (states.source === "multipart") {
    return states.conditions?.some((condition) => matchesCondition(condition, observed, name).evidence) ? next : null;
  }

  const supported = states.variants.some((pattern) => Object.hasOwn(pattern, name) && pattern[name].includes(value) &&
    Object.entries(pattern).every(([key, values]) => !Object.hasOwn(observed, key) || values.includes(observed[key])));
  return supported ? next : null;
}

export function parseBlockState(state: string): { id: string; properties: BlockStateProperties } | null {
  const parts = statePattern.exec(state);
  if (!parts || parts[0] !== state) return null;
  const assignments = readAssignments(parts[2]);
  const properties = Object.fromEntries(assignments);
  if (Object.keys(properties).length !== assignments.length) return null;
  return { id: parts[1], properties };
}

function readAssignments(list: string | undefined): [string, string][] {
  return list?.split(",").map((assignment) => {
    const equals = assignment.indexOf("=");
    return [assignment.slice(0, equals), assignment.slice(equals + 1)];
  }) ?? [];
}

export function formatBlockState(id: string, properties: BlockStateProperties, previous?: string): string {
  const remaining = new Map(Object.entries(properties));
  const ordered: [string, string][] = [];
  const old = previous && statePattern.exec(previous);
  if (old && old[0] === previous && old[1] === id) {
    for (const [key] of readAssignments(old[2])) {
      const value = remaining.get(key);
      if (value !== undefined) ordered.push([key, value]);
      remaining.delete(key);
    }
  }
  ordered.push(...remaining);
  return ordered.length ? `${id}[${ordered.map(([key, value]) => `${key}=${value}`).join(",")}]` : id;
}
