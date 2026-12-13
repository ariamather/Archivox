import type { CompoundTag } from "nbtify";
import { templateProfile, type TemplateProfile } from "../../mod-resources/src/template-profiles.ts";
import { asCompound } from "../../schematic/src/block-entity.ts";
import type { States } from "./layout.ts";
import vanillaTypes from "./vanillaBlockEntities.json" with { type: "json" };

// Recorded from Java 1.20.1 BuiltInRegistries.BLOCK_ENTITY_TYPE: for every block,
// collect the type whose isValid(defaultBlockState) matches the shell.
const typeByBlock = new Map<string, string>();
for (const [type, blocks] of Object.entries(vanillaTypes)) {
  for (const block of blocks) typeByBlock.set("minecraft:" + block, "minecraft:" + type);
}

// Only these Java 1.20.1 block entity schemas store an inventory in Items.
const listInventories = new Set([
  "barrel", "blast_furnace", "brewing_stand", "campfire", "chest", "chiseled_bookshelf", "dispenser",
  "dropper", "furnace", "hopper", "shulker_box", "smoker", "trapped_chest",
]);
const singleItemFields = new Map([["jukebox", "RecordItem"], ["lectern", "Book"], ["brushable_block", "item"]]);

function requireTemplateMaterials(states: States, profile: TemplateProfile, entity: CompoundTag) {
  const { slotsKey, materialKey, itemKey } = profile.storage;
  const slots = slotsKey ? asCompound(entity[slotsKey]) : undefined;
  for (const { key } of profile.slots) {
    const slot = slotsKey ? asCompound(slots?.[key]) : entity;
    states.requireResource(asCompound(slot?.[materialKey])?.Name);
    states.requireResource(asCompound(slot?.[itemKey])?.id);
  }
}

export function worldEntity(shell: string, entity: CompoundTag, states: States) {
  const raw = String(entity.id); // exportBlockEntity has validated the resource location.
  const id = raw.includes(":") ? raw : "minecraft:" + raw;
  const profile = templateProfile(shell);
  const expected = profile?.storage.entityId ?? typeByBlock.get(shell);
  const position = `${entity.x},${entity.y},${entity.z}`;
  if (expected && id !== expected) throw new Error(`${shell} at ${position} requires ${expected}, got ${id}`);
  if (!expected && shell.startsWith("minecraft:")) throw new Error(`${shell} at ${position} cannot carry ${id}`);
  if (id.startsWith("minecraft:")) {
    const type = id.slice("minecraft:".length);
    if (!Object.hasOwn(vanillaTypes, type)) throw new Error(`Unknown Java 1.20.1 block entity ${id} at ${position}`);
    if (listInventories.has(type) && Array.isArray(entity.Items)) {
      for (const stack of entity.Items) states.requireResource(asCompound(stack)?.id);
    }
    const field = singleItemFields.get(type);
    if (field) states.requireResource(asCompound(entity[field])?.id);
  }
  states.requireResource(id);
  if (profile) requireTemplateMaterials(states, profile, entity);
  return { ...entity, id, keepPacked: false };
}
