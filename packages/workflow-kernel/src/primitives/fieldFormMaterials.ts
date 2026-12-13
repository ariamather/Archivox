import { buildStateDomains } from "../../../agent-tools/src/build-operations.ts";
import type { RolePaletteBinding } from "../../../core/src/workflow.ts";
import { acceptsBlockProperty, ownValue } from "../../../mod-resources/src/blockstates.ts";
import { blockState, stateParts } from "../../../schematic/src/exchange-common.ts";
import { programCache } from "../agentProgramsModel.ts";
import type { workflowMaterials } from "../agentProgramsV2Model.ts";
import { blockCatalogData } from "../blockCatalogData.ts";
import { workflowShape } from "../workflowGeometryShapes.ts";

type Materials = Pick<ReturnType<typeof workflowMaterials>, "normalize" | "domains">;
type Form = "slab" | "stairs";
type Half = "bottom" | "top";
export type FieldFormUnavailable = Readonly<{ form: Form;
  reason: "missing_form" | "catalog_mismatch" | "property_domain" }>;
export type FieldFormMaterials = Readonly<{ full: string; top: readonly string[]; bottom: readonly string[];
  unavailable: readonly FieldFormUnavailable[] }>;

const rows = new Map(blockCatalogData.blocks.map(row => [`minecraft:${row[0]}`, row]));
const dyeColors = ["white", "orange", "magenta", "light_blue", "yellow", "lime", "pink", "gray", "light_gray",
  "cyan", "purple", "blue", "brown", "green", "red", "black"];
const glassCubes = new Set(["glass", "tinted_glass", ...dyeColors.map(color => `${color}_stained_glass`)]);
const dynamicCubes = new Set(["sand", "red_sand", "gravel", ...dyeColors.map(color => `${color}_concrete_powder`),
  "tube_coral_block", "brain_coral_block", "bubble_coral_block", "fire_coral_block", "horn_coral_block"]);
const facings = ["north", "east", "south", "west"] as const;
const rolePattern = /^(@[a-z][a-z0-9_-]{0,47})(?:\.(block))?$/u;

function checkedProperties(name: string, properties: Readonly<Record<string, string>>, domains = buildStateDomains(name)) {
  return domains !== undefined && Object.entries(properties).every(([key, value]) => acceptsBlockProperty(domains, key, value));
}

/** Use only exact catalog states with a known vanilla collision model. */
export const knownFieldShape = programCache(state => {
  try {
    const { name, properties } = stateParts(state);
    const row = rows.get(name);
    if (!row || !checkedProperties(name, properties)) return null;
    const shape = workflowShape(blockState(name, { ...row[4], ...properties }));
    return shape.approximation ? null : shape;
  } catch {
    return null;
  }
});

function catalogCube(row: (typeof blockCatalogData.blocks)[number], properties: Readonly<Record<string, string>>) {
  if (dynamicCubes.has(row[0])) return false;
  return row[5].includes("full") && !row[5].some(tag => tag === "functional" || tag === "technical" || tag === "transparent") &&
    row[7] === 0 && row[8] === 0 && Object.keys(properties).every(key => key === "axis" || key === "facing" || key === "snowy");
}

/** Only catalogued static cubes seal a field. Leaf collision has no exact model here. */
const collisionSeal = programCache(state => {
  const shape = knownFieldShape(state);
  if (!shape?.full || shape.passable) return false;
  const row = rows.get(shape.id)!;
  if (glassCubes.has(row[0])) return row[3] === "glass" && Object.keys(shape.properties).length === 0;
  return catalogCube(row, shape.properties);
});

export function isFullFieldSeal(state: string | undefined): boolean {
  return state !== undefined && collisionSeal(state);
}

function formProperties(form: Form, half: Half): Readonly<Record<string, string>>[] {
  if (form === "slab") return [{ type: half, waterlogged: "false" }];
  return facings.map(facing => ({ facing, half, shape: "straight", waterlogged: "false" }));
}

function resolveForm(form: Form, expected: string | undefined, supplied: string | undefined, materials: Materials) {
  if (!supplied) return { unavailable: { form, reason: "missing_form" } as const };
  const name = `minecraft:${expected}`;
  if (!expected || (supplied !== expected && supplied !== name) || ownValue(blockCatalogData.members, expected)?.[1] !== form) {
    return { unavailable: { form, reason: "catalog_mismatch" } as const };
  }
  const domains = materials.domains(name);
  const top = formProperties(form, "bottom"), bottom = formProperties(form, "top");
  const row = rows.get(name);
  if (!row || !domains || ![row[4], ...top, ...bottom].every(props => checkedProperties(name, props, domains))) {
    return { unavailable: { form, reason: "property_domain" } as const };
  }
  const state = (properties: Readonly<Record<string, string>>) => materials.normalize(blockState(name, properties), false);
  return { top: top.map(state), bottom: bottom.map(state) };
}

function selectMaterial(value: string, palette?: RolePaletteBinding) {
  if (!value.startsWith("@")) return { selected: value };
  const role = rolePattern.exec(value);
  const binding = role && palette?.roles.find(binding => binding.roleId === role[1] && binding.writable === true);
  if (!binding) throw new Error(`Field forms material ${value} has no writable binding.`);
  if (!role[2]) return { selected: binding.state, binding };

  const { name } = stateParts(binding.state);
  const row = rows.get(name);
  const expected = row && (ownValue(blockCatalogData.members, row[0])?.[0] ?? row[0]);
  const selected = ownValue(binding.forms, "block");
  if (!expected || selected !== expected && selected !== `minecraft:${expected}`) {
    throw new Error(`Field forms material ${value} has no exact catalog block binding.`);
  }
  return { selected, binding };
}

/** Resolve the finite catalog-owned alternatives before the planning loop. */
export function resolveFieldForms(value: string, materials: Materials, palette?: RolePaletteBinding,
  { strict = false }: { strict?: boolean } = {}): FieldFormMaterials {
  const { selected, binding } = selectMaterial(value, palette);
  const { name, properties } = stateParts(selected);
  const row = rows.get(name);
  const domains = materials.domains(name);
  if (!row || !domains || !checkedProperties(name, properties, domains) || !checkedProperties(name, row[4], domains)) {
    throw new Error(`Field forms material ${value} needs an exact catalog state.`);
  }
  const full = materials.normalize(selected, false);
  if (!isFullFieldSeal(full)) throw new Error(`Field forms material ${value} needs a full collision seal as its full-block fallback.`);

  const family = ownValue(blockCatalogData.families, row[0]);
  const top = [], bottom = [], unavailable = [];
  for (const form of ["stairs", "slab"] as const) {
    const expected = ownValue(family?.forms, form);
    const supplied = binding ? ownValue(binding.forms, form) : expected;
    const result = resolveForm(form, expected, supplied, materials);
    if (result.unavailable) unavailable.push(result.unavailable);
    else { top.push(...result.top); bottom.push(...result.bottom); }
  }
  if (strict && unavailable.length) {
    const detail = unavailable.map(({ form, reason }) => `${form} (${reason})`).join(", ");
    throw new Error(`Field forms material ${value} lacks required catalog forms ${detail}.`);
  }
  return { full, top, bottom, unavailable };
}
