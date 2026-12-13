export const storedSourceFormats = ["schem", "litematic", "nbt", "schematic"] as const;
export type StoredSourceFormat = typeof storedSourceFormats[number];
