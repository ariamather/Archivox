import catalogData from "./data/java-1.20.1.json" with { type: "json" };
import { blockState, stateParts } from "./exchange-common.ts";

type Field = readonly [name: string, defaultValue: string, values: readonly string[]];
const catalog = catalogData as unknown as Record<string, readonly [first: number, ...fields: Field[]]>;

export function java1201PropertyDomains(id: string): Record<string, readonly string[]> | undefined {
  if (!Object.hasOwn(catalog, id)) return undefined;
  const [, ...fields] = catalog[id]!;
  return Object.fromEntries(fields.map(([key, , values]) => [key, values]));
}

export function javaBlockState({ name, properties }: ReturnType<typeof stateParts>) {
  if (!name.startsWith("minecraft:")) return undefined;
  const id = name.slice("minecraft:".length);
  if (!Object.hasOwn(catalog, id)) return undefined;
  const [first, ...fields] = catalog[id]!;
  if (Object.keys(properties).some((key) => !fields.some(([field]) => field === key))) return undefined;
  const normalized = Object.create(null) as Record<string, string>;
  let offset = 0;
  for (const [key, fallback, values] of fields) {
    const value = properties[key] ?? fallback;
    const index = values.indexOf(value);
    if (index < 0) return undefined;
    offset = offset * values.length + index;
    normalized[key] = value;
  }
  // Index in the generated Minecraft Java 1.20.1/Bedrock 1.20.0 mapping.
  return { id: first + offset, state: blockState(name, normalized), properties: normalized };
}
