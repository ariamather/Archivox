import type { SceneBlock } from "../../core/src/index.ts";
import type { PortableAsset, PortableProject } from "./index.ts";
import type { ReferenceAsset } from "./referenceAssets.ts";
import type { PortableBudget } from "./v6PortableBudget.ts";
import type { V6ProjectAssetPage, V6ProjectOriginal, V6ProjectReferenceAsset, V6ProjectVoxelAsset } from "./v6ProjectAssets.ts";
import { MAX_V6_IO_BYTES } from "./v6Records.ts";
import type { VerifiedV6SideBytesSync } from "./v6SideRecords.ts";

export type MemoryAsset = Omit<V6ProjectVoxelAsset, "pages"> & { pages: Iterable<V6ProjectAssetPage> };
export type MemoryReferenceAsset = V6ProjectReferenceAsset<VerifiedV6SideBytesSync>;
type AssetValues = Pick<PortableProject, "assets" | "source" | "inspection" | "recipes" | "referenceAssets">;

export type MemoryProjectAssets = Readonly<{
  assets?: Iterable<MemoryAsset>;
  originals?: Iterable<V6ProjectOriginal<VerifiedV6SideBytesSync>>;
  inspection?: PortableProject["inspection"];
  recipes?: Iterable<NonNullable<PortableProject["recipes"]>[number]>;
  referenceAssets?: Iterable<MemoryReferenceAsset>;
}>;

function readSource(originals: MemoryProjectAssets["originals"], format: PortableProject["sourceFormat"],
  budget: PortableBudget, loss: (field: string) => never) {
  if (!originals) return;
  let source;
  for (const { bytes, id, format: originalFormat, primary, name } of originals) {
    if (source !== undefined || id !== "source" || primary !== true || name !== undefined || originalFormat !== format) {
      loss("original file provenance");
    }
    if (bytes.length < 0n || bytes.length > BigInt(Number.MAX_SAFE_INTEGER)) loss("the original file length");
    const length = Number(bytes.length);
    budget.charge(length);
    source = new Uint8Array(length);
    for (let offset = 0; offset < length; offset += MAX_V6_IO_BYTES) {
      const count = Math.min(length - offset, MAX_V6_IO_BYTES);
      const chunk = bytes.read(BigInt(offset), count);
      if (!(chunk instanceof Uint8Array) || chunk.length !== count) throw new TypeError("Invalid v6 original byte range");
      source.set(chunk, offset);
    }
  }
  return source ?? loss("an empty original file collection");
}

function readAssets(input: MemoryProjectAssets["assets"], budget: PortableBudget,
  iterateBlocks: (asset: MemoryAsset) => Iterable<SceneBlock>): PortableAsset[] {
  const assets: PortableAsset[] = [];
  for (const { pages, pageCount, ...metadata } of input ?? []) {
    budget.value(metadata);
    const blocks: PortableAsset["blocks"] = [];
    for (const { entity, ...block } of iterateBlocks({ ...metadata, pages, pageCount })) {
      budget.charge(64 + 2 * block.state.length + (entity?.length ?? 0));
      blocks.push({ ...block, ...(entity !== undefined && { entity: new Uint8Array(entity) }) });
    }
    assets.push({ ...metadata, blocks });
  }
  return assets;
}

export interface MemoryAssetReaders {
  iterateV6AssetBlocksSync(asset: MemoryAsset): Iterable<SceneBlock>;
  portableReferenceAssetSync(reference: MemoryReferenceAsset): ReferenceAsset;
}

export function materializeMemoryAssets(input: MemoryProjectAssets, format: PortableProject["sourceFormat"], budget: PortableBudget,
  loss: (field: string) => never, readers: MemoryAssetReaders): AssetValues {
  const source = readSource(input.originals, format, budget, loss);
  const assets = readAssets(input.assets, budget, readers.iterateV6AssetBlocksSync);
  const recipes = input.recipes && Array.from(input.recipes, value => {
    budget.value(value);
    return structuredClone(value);
  });
  const referenceAssets = input.referenceAssets && Array.from(input.referenceAssets, reference => {
    const { bytes: _bytes, ...metadata } = reference;
    budget.value(metadata);
    budget.charge(8 * Math.ceil(reference.byteLength / 3));
    return readers.portableReferenceAssetSync(reference);
  });
  const { inspection } = input;
  budget.value(inspection);
  return { assets, ...(source !== undefined && { source }), ...(recipes !== undefined && { recipes }),
    ...(referenceAssets !== undefined && { referenceAssets }), ...(inspection !== undefined && { inspection: structuredClone(inspection) }) };
}
