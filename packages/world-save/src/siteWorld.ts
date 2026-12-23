import { compile, compileTo } from "@voxel/masterplan/compile";
import type { NewWorld } from "../../masterplan/src/manifest.ts";
import type { SiteFrame } from "../../masterplan/src/siteView.ts";
import { MAX_Y } from "./terrain.ts";
import { blockEntityBytes } from "./chunk.ts";
import { flatSource } from "./flatSource.ts";
import { McaWorldSink, type McaWorldOptions } from "./mcaSink.ts";
import type { WorldSink } from "./sink.ts";

export type SiteWorldOptions = Pick<McaWorldOptions, "now" | "signal" | "heightmapPredicate">;

export async function abortWorld(out: WorldSink, error: unknown): Promise<never> {
  try { await out.abort?.(); }
  catch (cleanup) {
    throw new AggregateError([error, cleanup], "World export and cleanup failed", { cause: error });
  }
  throw error;
}

function terrainSpawn(stream: ReturnType<typeof compile>): NewWorld["spawn"] {
  for (let radius = 0; radius <= 32; radius++) {
    for (let x = -radius; x <= radius; x++) for (let z = -radius; z <= radius; z++) {
      if (Math.max(Math.abs(x), Math.abs(z)) !== radius) continue;
      const y = stream.terrain.column(x,z).surfaceY + 1;
      if (y < MAX_Y && !stream.view.edit([x,y,z]) && !stream.view.edit([x,y+1,z])) return [x,y,z];
    }
  }
  throw new Error("原点附近没有足够的出生空间，请手动填写出生点。");
}

/** Export the confirmed frame captured by the caller. */
export async function writeSiteWorld(frame: SiteFrame, target: NewWorld, out: WorldSink, options: SiteWorldOptions = {}) {
  try {
    const stream = compile(frame.plan, frame, flatSource(frame.plan), { signal: options.signal, blockEntityBytes, spawn: target.spawn });
    const spawn = !target.spawn && !stream.info.entrance && stream.terrain.includes(0,0)
      ? { spawn: terrainSpawn(stream) } : {};
    return compileTo(stream, new McaWorldSink(out, { ...target,...spawn }, options));
  } catch (error) {
    return abortWorld(out, error);
  }
}
