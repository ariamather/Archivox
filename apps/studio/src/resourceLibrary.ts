import type { BlockResource } from "../../../packages/mod-resources/src/index.ts";

export const vanillaVersion = "1.20.1";
export const vanillaKey = "minecraft:1.20.1";
export const vanillaUrl = "https://piston-data.mojang.com/v1/objects/0c3ec587af28e5a785c0b4a7b8a30f9a8f78f838/client.jar";
export const vanillaSize = 23028853;
export const vanillaDigest = "56b71336d2b4fdffd197f56595b0da93e32a946f78f382a299b8f4b92758bb0f";

export type LibrarySource = { key: string; file: string; count: number; assets: number; order: number };
export type LibrarySnapshot = { sources: LibrarySource[]; blocks: BlockResource[] };
export type LibraryCommand = { type: "read" } | { type: "remove"; key: string }
  | { type: "import"; files: File[]; official?: boolean };
export type LibraryResponse = { snapshot?: LibrarySnapshot; error?: string; rejectedKey?: string; changed?: boolean };
