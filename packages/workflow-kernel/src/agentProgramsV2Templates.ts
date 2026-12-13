import { readTemplateEdit } from "../../agent-tools/src/template-edit.ts";
import { object } from "../../core/src/workflowGeometry.ts";
import { blockTemplate, readMaterialEdit, reflectedTemplateCellsX, reflectedTemplatePropertiesX, rotatedTemplateProperties,
  type TemplateEdit } from "../../mod-resources/src/block-templates.ts";
import type { BlockStateProperties } from "../../mod-resources/src/blockstates.ts";
import { assertOccupiedCopycatByte, type TemplateProfile } from "../../mod-resources/src/template-profiles.ts";
import { blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import type { workflowMaterials } from "./agentProgramsV2Model.ts";
import type { TemplateOrientation } from "./agentProgramsV2Transform.ts";

export type TemplateIntent = { state: string; edit: TemplateEdit };
type Materials = ReturnType<typeof workflowMaterials>;

/** Guest reads and subsequent writes see the final shell immediately. Entity bytes are encoded after QuickJS exits. */
export function readWorkflowTemplate(input: unknown, materials: Materials, orientation: TemplateOrientation, dataVersion?: number): { state: string; intent: TemplateIntent } {
  const spec = object(input, "voxel.template", ["state", "cells"]);
  const { name, properties } = stateParts(materials.normalize(spec.state));
  const profile = blockTemplate(name, dataVersion);
  if (!profile) throw new Error("No supported template profile for " + name + ".");
  const cells = readTemplateEdit({ cells: spec.cells }).cells!;
  for (const key of Object.keys(properties)) {
    const domain = profile.properties[key];
    if (!(domain?.includes(properties[key]) || profile.slots.some(slot => slot.position && slot.key === key &&
        ["true", "false"].includes(properties[key])))) throw new Error("Invalid template profile property " + key);
  }
  for (const [key, cell] of Object.entries(cells)) {
    const slot = profile.slots.find(slot => slot.key === key);
    if (!slot) throw new Error("Unknown template slot " + key);
    if (cell.enabled !== undefined) {
      if (!slot.position) throw new Error("This template slot is always occupied.");
      properties[key] = String(cell.enabled);
    }
    if (cell.material !== undefined) {
      if (readMaterialEdit(cell.material).id === "minecraft:air") throw new Error("Air is not a template material.");
    }
  }
  const state = materials.normalize(blockState(name, properties), false);
  assertOccupiedCopycatByte(state);
  // Explicit default material also produces a real entity for an enabled-only placement.
  for (const slot of profile.slots) {
    const update = cells[slot.key];
    if (slot.position && properties[slot.key] !== "true") {
      if (update?.material !== undefined || update?.itemId !== undefined) throw new Error("Template material requires an occupied slot: " + slot.key);
    } else if (update?.material === undefined) {
      cells[slot.key] = { ...cells[slot.key], material: profile.storage.defaultMaterial };
    }
  }
  return orientedTemplateIntent({ state, name, properties, profile, cells }, orientation, materials);
}

type AuthoredTemplate = { state: string; name: string; properties: BlockStateProperties; profile: TemplateProfile;
  cells: NonNullable<TemplateEdit["cells"]> };

function orientedTemplateIntent({ state, name, properties, profile, cells }: AuthoredTemplate,
  { turn, reflectX }: TemplateOrientation, materials: Materials): { state: string; intent: TemplateIntent } {
  const shell = reflectX ? reflectedTemplatePropertiesX(profile, properties) : properties;
  const editCells = reflectX ? reflectedTemplateCellsX(profile, cells, materials.catalogEntry) : cells;
  const authored = reflectX ? materials.normalize(blockState(name, shell), false) : state;
  const turns = turn === 3 ? -1 : turn || undefined;
  const oriented = turns ? materials.normalize(blockState(name, rotatedTemplateProperties(profile, shell, turns)), false) : authored;
  return { state: oriented, intent: { state: authored, edit: { cells: editCells, turns } } };
}
