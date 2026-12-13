import { isWorkflowObject as isRecord } from "../../core/src/workflowGeometry.ts";
import { acceptsBlockProperty, ownValue, parseBlockState } from "../../mod-resources/src/blockstates.ts";
import { java1201PropertyDomains, javaBlockState } from "../../schematic/src/java-catalog.ts";
import type { BuildBlockCatalog } from "./build-operations.ts";

type MaterialMetadata = Pick<BuildBlockCatalog[string], "states" | "defaults">;

const vanillaPrefix = "minecraft:";
const airIds = new Set(["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);
const maxMaterialStateLength = 512;

function materialMetadata(id: string, catalog: BuildBlockCatalog | undefined): MaterialMetadata | undefined {
  if (id.startsWith(vanillaPrefix)) {
    const states = java1201PropertyDomains(id.slice(vanillaPrefix.length));
    if (states) return { states, defaults: javaBlockState({ name: id, properties: {} })?.properties };
    return;
  }

  const row = ownValue(catalog, id);
  const states = row && Object.hasOwn(row, "states") ? row.states : undefined;
  if (row && isRecord(states)) {
    return { states, defaults: Object.hasOwn(row, "defaults") ? row.defaults : undefined };
  }
}

export function prepareMaterialPair(
  fromId: string, toId: string, catalog: BuildBlockCatalog | undefined,
): ((state: string) => boolean) | undefined {
  for (const id of [fromId, toId]) {
    if (airIds.has(id)) {
      throw new TypeError(`Material replacement cannot use ${id}. Use edit_preview with kind "cells" or construction.preview_operations.`);
    }
  }

  const source = materialMetadata(fromId, catalog);
  const target = fromId === toId ? source : materialMetadata(toId, catalog);
  if (!source || !target) return;

  const keys = Object.getOwnPropertyNames(source.states);
  if (keys.length !== Object.getOwnPropertyNames(target.states).length || !keys.every((key) => Object.hasOwn(target.states, key))) {
    return () => false;
  }

  const acceptsValue = (key: string, value: string) =>
    acceptsBlockProperty(source.states, key, value) && acceptsBlockProperty(target.states, key, value);
  const requiredKeys = keys.filter((key) => {
    const value = ownValue(source.defaults, key);
    return typeof value !== "string" || value !== ownValue(target.defaults, key) || !acceptsValue(key, value);
  });

  return (state) => {
    if (state.length > maxMaterialStateLength || state.length - fromId.length + toId.length > maxMaterialStateLength) return false;
    const parsed = parseBlockState(state);
    return parsed?.id === fromId && requiredKeys.every((key) => Object.hasOwn(parsed.properties, key)) &&
      Object.entries(parsed.properties).every(([key, value]) => acceptsValue(key, value));
  };
}
