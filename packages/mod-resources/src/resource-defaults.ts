import { conditionApplies, formatBlockState, ownValue, visitConditionProperties, type BlockStateProperties, type BlockStateResource, type Condition } from "./blockstates.ts";

const maxStateLength = 512;
const maxConditionWork = 32_768;
const propertyPreferences = new Map<string, string[]>([
  ["axis", ["y"]], ["facing", ["north", "up"]], ["horizontal_facing", ["north"]],
  ["half", ["bottom", "lower"]], ["type", ["bottom", "single"]], ["shape", ["straight"]],
  ["part", ["foot", "lower"]], ["hinge", ["left"]], ["face", ["floor"]], ["attachment", ["floor"]],
]);

function preferredValues(name: string, values: string[]) {
  const preferred = propertyPreferences.get(name) ?? ["false", "none", "single", "up", "0"];
  return [...preferred.filter(value => values.includes(value)), ...values.filter(value => !preferred.includes(value))];
}

function multipartDefault(conditions: Condition[], domains: Map<string, string[]>) {
  type Pending = { term: Condition; next?: Pending };
  type Search = { pending: Pending; allowed: Map<string, string[]> };
  let best: BlockStateProperties | undefined;
  let fewestChanges = Infinity;
  let budget = maxConditionWork;
  for (const condition of conditions) {
    const search: Search[] = [{ pending: { term: condition }, allowed: new Map() }];
    while (search.length && budget > 0) {
      const branch = search.pop()!;
      const { allowed } = branch;
      let pending: Pending | undefined = branch.pending;
      let candidate = true;
      while (pending && --budget > 0) {
        const term = pending.term;
        pending = pending.next;
        if ("all" in term) {
          for (let i = term.all.length - 1; i >= 0; i--) pending = { term: term.all[i], next: pending };
        } else if ("any" in term) {
          // Keep branches separate so a conjunction can never mix incompatible alternatives.
          for (let i = term.any.length - 1; i >= 0 && --budget > 0; i--) {
            search.push({ pending: { term: term.any[i], next: pending }, allowed: new Map(allowed) });
          }
          candidate = false;
          break;
        } else {
          const values = allowed.get(term.property) ?? domains.get(term.property);
          const remaining = values?.filter(value => term.values.includes(value) !== term.negated);
          if (!remaining?.length) { candidate = false; break; }
          allowed.set(term.property, remaining);
        }
      }
      if (!candidate || pending || budget <= 0) continue;
      const changes = [...allowed].filter(([name, values]) => values[0] !== domains.get(name)![0]).length;
      if (changes >= fewestChanges) continue;
      fewestChanges = changes;
      best = Object.fromEntries([...domains].map(([name, values]) => [name, (allowed.get(name) ?? values)[0]]));
    }
    if (budget <= 0) break;
  }
  return best;
}

function multipartBooleans(conditions: Condition[]) {
  const candidates = new Map<string, boolean>();
  for (const condition of conditions) {
    visitConditionProperties(condition, ({ property, values }) => {
      candidates.set(property, candidates.get(property) !== false && values.every(value => value === "true" || value === "false"));
    });
  }
  return [...candidates].filter(([, boolean]) => boolean).map(([property]) => property);
}

function assetBlockDefaults(id: string, states: BlockStateResource, domains: Map<string, string[]>) {
  const preferred = Object.fromEntries([...domains].map(([name, values]) => [name, values[0]]));
  if (formatBlockState(id, preferred).length > maxStateLength) return;

  if (states.source === "multipart") {
    if (!states.parts?.length) return;
    if (states.parts.some(({ when }) => !when || conditionApplies(when, key => ownValue(preferred, key)))) return preferred;
    const defaults = multipartDefault(states.conditions ?? [], domains);
    return defaults && formatBlockState(id, defaults).length <= maxStateLength ? defaults : undefined;
  }

  let best: BlockStateProperties | undefined;
  let fewestChanges = Infinity;
  for (const variant of states.variants) {
    const changes: [string, string][] = [];
    for (const [name, values] of Object.entries(variant)) {
      if (!values.includes(preferred[name])) changes.push([name, domains.get(name)!.find(value => values.includes(value))!]);
    }
    if (changes.length >= fewestChanges) continue;
    const defaults = { ...preferred, ...Object.fromEntries(changes) };
    if (formatBlockState(id, defaults).length > maxStateLength) continue;
    best = defaults;
    fewestChanges = changes.length;
    if (!fewestChanges) break;
  }
  return best;
}

/** Infer an assignment that selects an authored model and expose its available properties. */
export function readAssetState(id: string, blockstate: BlockStateResource) {
  if (blockstate.status !== "parsed" && blockstate.status !== "partial") return;
  const domains = new Map(blockstate.properties.map(({ name, values }) => [name, preferredValues(name, values)]));
  for (const property of multipartBooleans(blockstate.conditions ?? [])) {
    // Standalone furniture retains its numbered legs. Other optional pieces
    // default to false wherever the resulting assignment selects a model.
    domains.set(property, /^leg_\d+$/u.test(property) ? ["true", "false"] : ["false", "true"]);
  }
  const defaults = assetBlockDefaults(id, blockstate, domains);
  if (defaults) return { defaults, states: Object.fromEntries([...domains].map(([name, values]) => [name, [...values].sort()])) };
}
