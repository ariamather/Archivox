import { freezeHistoryValue } from "../../core/src/historySteps.ts";
import type { RolePaletteBinding } from "../../core/src/workflow.ts";
import { hashToBytes, sha256Hex } from "@voxel/project-file/v6Records";
import { digest, type Hash, type SiteManifest, type SiteStyle } from "./manifest.ts";

/** Row-major unsigned grayscale deltas. Width, length and samples are little-endian. */
export class Heightfield {
  readonly width: number;
  readonly length: number;
  readonly hash: Hash;
  readonly min: number;
  readonly max: number;
  readonly #data: DataView;

  constructor(width: number, length: number, samples: ArrayLike<number>) {
    const count = width*length;
    if (![width,length,count].every(Number.isSafeInteger) || width<1 || length<1 || count!==samples.length) {
      throw new RangeError("Missing or invalid heightfield samples");
    }
    this.width = width;
    this.length = length;
    const bytes = new Uint8Array(8+2*count), data = this.#data = new DataView(bytes.buffer);
    data.setUint32(0,width,true);
    data.setUint32(4,length,true);
    let min = Infinity, max = -Infinity;
    for (let i=0; i<count; i++) {
      const sample = samples[i];
      if (!Number.isInteger(sample) || sample<0 || sample>65535) throw new RangeError("Invalid grayscale sample " + i);
      data.setUint16(8+2*i,sample,true);
      min = Math.min(min,sample);
      max = Math.max(max,sample);
    }
    this.min = min;
    this.max = max;
    this.hash = sha256Hex(bytes);
    Object.freeze(this);
  }
  sample(x:number,z:number) {
    if (!Number.isInteger(x) || !Number.isInteger(z) || x<0 || x>=this.width || z<0 || z>=this.length) {
      throw new RangeError("Outside heightfield");
    }
    return this.#data.getUint16(8+2*(x+this.width*z),true);
  }
  bytes() { return new Uint8Array(this.#data.buffer.slice(0)); }
  static decode(bytes:Uint8Array) {
    if (bytes.length<8 || bytes.length%2) throw new RangeError("Invalid heightfield byte length");
    const data = new DataView(bytes.buffer,bytes.byteOffset,bytes.length);
    const values = new Uint16Array((bytes.length-8)/2);
    for (let i=0; i<values.length; i++) values[i] = data.getUint16(8+2*i,true);
    return new Heightfield(data.getUint32(0,true),data.getUint32(4,true),values);
  }
}

export interface DesignAssets {
  heightfields?: Readonly<Record<Hash, Heightfield>>;
  palettes?: Readonly<Record<Hash, RolePaletteBinding>>;
}

export function freezeSiteStyle(input: RolePaletteBinding, layout: Pick<SiteStyle,"grid"|"floorElevations"> = {}) {
  const palette = structuredClone(input);
  hashToBytes(palette.catalogHash);
  const ids = new Set<string>();
  for (const {roleId,state,writable,forms} of palette.roles) {
    if (!/^@[a-z][a-z0-9_-]{0,47}$/.test(roleId) || ids.has(roleId) || !state.trim() ||
        typeof writable !== "boolean" || !forms) throw new Error("Invalid palette role " + roleId);
    ids.add(roleId);
  }
  palette.roles.sort((a,b) => a.roleId<b.roleId ? -1 : 1);
  const hash = digest(palette);
  const style = {...structuredClone(layout),catalogHash:palette.catalogHash,palette:hash};
  return freezeHistoryValue({style,palettes:{[hash]:palette}});
}

export function designAssets({terrain:{base},style}: SiteManifest, assets: DesignAssets) {
  const result: DesignAssets = {};
  if (base.kind === "heightfield") {
    const field = assets.heightfields?.[base.asset];
    if (!field || field.hash !== base.asset) throw new Error("Missing or invalid heightfield " + base.asset);
    result.heightfields = {[base.asset]:field};
  }
  if (style.palette) {
    const binding = assets.palettes?.[style.palette];
    if (!binding || style.catalogHash !== binding.catalogHash) throw new Error("Missing or incompatible Site palette");
    const {style:verified,palettes} = freezeSiteStyle(binding);
    if (verified.palette !== style.palette) throw new Error("Palette hash mismatch");
    result.palettes = palettes;
  }
  return freezeHistoryValue(result);
}
