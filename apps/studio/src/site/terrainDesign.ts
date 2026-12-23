import { Heightfield, proposeLayout, type DesignAssets, type Parcel, type SiteManifest, type SiteStore,
  type TerrainBase } from "../../../../packages/masterplan/src/index.ts";
import { MAX_Y, MIN_Y } from "../../../../packages/world-save/src/terrain.ts";
import { siteTerrain } from "./siteScene.ts";

export function grayscale(width: number, height: number, rgba: Uint8ClampedArray) {
  const samples = new Uint8Array(width*height);
  for (let i=0; i<samples.length; i++) {
    const p = i*4, gray = rgba[p];
    if (rgba[p+3] !== 255 || gray !== rgba[p+1] || gray !== rgba[p+2]) {
      throw new Error(`像素 (${i%width}, ${Math.floor(i/width)}) 需要不透明灰度值。`);
    }
    samples[i] = gray;
  }
  return new Heightfield(width,height,samples);
}

export async function readHeightfield(file: File) {
  const image = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const { width,height } = image;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(image,0,0);
    return grayscale(width,height,ctx.getImageData(0,0,width,height).data);
  } finally { image.close(); }
}

export function fieldBase(field: Heightfield, origin: [number,number], baseY: number, skirt: number): TerrainBase {
  if (!Number.isSafeInteger(skirt) || skirt < 1) throw new Error("外沿宽度 skirt 必须是正整数。");
  const [x,z] = origin;
  if (![x,z].every(Number.isSafeInteger) || Math.max(Math.abs(x-skirt),Math.abs(z-skirt),
      Math.abs(x+field.width-1+skirt),Math.abs(z+field.length-1+skirt)) >= 29_999_984) {
    throw new RangeError("高度场及外沿超出世界 X/Z 边界。");
  }
  if (!Number.isSafeInteger(baseY) || baseY+field.min < MIN_Y || baseY+field.max > MAX_Y) {
    throw new Error(`基准高度 baseY 应在 ${MIN_Y-field.min} 至 ${MAX_Y-field.max} 之间，当前顶面为 ${baseY+field.min} 至 ${baseY+field.max}。`);
  }
  return { kind:"heightfield",asset:field.hash,origin,baseY,skirt };
}

export async function applyTerrain(store: SiteStore, plan: SiteManifest, assets: DesignAssets = {}) {
  const proposal = proposeLayout(store.frame,plan);
  siteTerrain({ ...store.frame,...assets,plan:proposal.plan });
  await store.approve(proposal,{},assets);
}

export function gradeParcel(plan: SiteManifest, parcel: Parcel): SiteManifest {
  if (plan.parcels.some(p => p.id === parcel.id)) {
    return { ...plan,parcels:plan.parcels.map(p => p.id === parcel.id ? parcel : p) };
  }
  const op = { kind:"parcel-grade" as const,id:"grade-"+parcel.id,parcelId:parcel.id };
  return { ...plan,parcels:[...plan.parcels,parcel],terrain:{ ...plan.terrain,ops:[...plan.terrain.ops,op] } };
}
