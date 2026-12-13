import measurements from "./agentMaterialsCatalog.json" with { type: "json" };

type CatalogRow = readonly [
  id: string, name: string, since: string, category: string, defaults: Record<string, string>,
  tags: readonly string[], materialClass: string, transparent: number, emission: number,
  tone: string | null, topTone: string | null, contrast: number | null,
];
type Details = { forms: Record<string, string>; borrowed: readonly string[]; related: readonly string[] };
type CatalogVersion = { version: string; blocks: readonly CatalogRow[];
  members: Record<string, readonly [string, string]>; families: Record<string, Details> };

// Measured sRGB colors and block facts for the default resource pack.
export const blockCatalogData = measurements as unknown as CatalogVersion;
