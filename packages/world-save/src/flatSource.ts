import type { SiteManifest } from "@voxel/masterplan";
import type { FlatSource } from "@voxel/masterplan/terrain";
import { flatTerrain, MAX_Y, MIN_Y, resolveFlatPreset } from "./terrain.ts";

export function flatSource(plan: SiteManifest): FlatSource {
  const {base} = plan.terrain;
  if (base.kind === "world-target") throw new Error("Expected new world terrain");
  const heights = [...plan.units,...plan.instances].flatMap(e => e.territory.map(b => b.max[1]-b.min[1]+1));
  // Heightfield skirts meet the raised plain at Y=63.
  const preset = base.kind === "heightfield" ? "raised63" : base.preset === "auto" ? resolveFlatPreset("auto",heights.length ? heights : [1]) : base.preset;
  return {preset,minY:MIN_Y,maxYExclusive:MAX_Y+1,column:flatTerrain(preset).column};
}
