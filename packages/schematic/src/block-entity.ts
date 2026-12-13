import { getTagType, read, TAG, write, type CompoundTag, type Tag } from "nbtify";
import { checkJavaCompound } from "./nbt-limits.ts";

export { Int8, Int32, type CompoundTag } from "nbtify";

const javaNbt = { endian: "big", compression: null, bedrockLevel: false } as const;

export function asCompound(value: Tag | undefined): CompoundTag | undefined {
  return getTagType(value) === TAG.COMPOUND ? value as CompoundTag : undefined;
}

export async function readBlockEntity(bytes: Uint8Array): Promise<CompoundTag> {
  checkJavaCompound(bytes);
  return (await read<CompoundTag>(bytes, { ...javaNbt, rootName: true })).data;
}

export async function writeBlockEntity(entity: CompoundTag): Promise<Uint8Array> {
  const bytes = await write(entity, { ...javaNbt, rootName: "" });
  checkJavaCompound(bytes);
  return bytes;
}
