import { ScenePageRoot } from "../../core/src/index.ts";
import { SCENE_PAGE_VOLUME } from "@voxel/core/renderProtocol";
import { compile, compileTo } from "@voxel/masterplan/compile";
import { digest, envelope, type InstanceEntry, type NewWorld, type SiteManifest, type XYZ } from "../../masterplan/src/manifest.ts";
import type { SceneContent } from "../../masterplan/src/siteView.ts";
import { sha256Hex } from "@voxel/project-file/v6Records";
import { blockEntityBytes } from "./chunk.ts";
import { flatSource } from "./flatSource.ts";
import { layout, measureStamps, place, sharedBounds, States,
  type GalleryEntry, type Position, type StampInput, type StampTransform, type WorldIndex } from "./layout.ts";
import { McaWorldSink, validateNewWorld } from "./mcaSink.ts";
import type { HeightmapPredicate } from "./section.ts";
import type { WorldSink } from "./sink.ts";
import { abortWorld } from "./siteWorld.ts";
import { flatTerrain, MAX_Y, MIN_Y, resolveFlatPreset, worldHeightError, type FlatPreset } from "./terrain.ts";

export interface FlatWorldSpec {
  levelName: string;
  seed: bigint;
  preset?: FlatPreset | "auto";
  heightmapPredicate?: HeightmapPredicate;
  signal?: AbortSignal;
  maxOccupiedBlocks?: number;
  now?: number;
}

export interface FlatPreview {
  preset: FlatPreset;
  groundY: number | null;
  baseY: number;
  protectedY: { min: number; max: number } | null;
  occupiedBlocks: number;
  spawn: WorldIndex["spawn"];
  stamps: (GalleryEntry & { sourceBounds: GalleryEntry["bounds"]; transform: StampTransform })[];
}

const xyz = ({ x, y, z }: Position): XYZ => [x, y, z];
const position = ([x, y, z]: XYZ): Position => ({ x, y, z });
const box = ({ min, max }: GalleryEntry["bounds"]) => ({ min: xyz(min), max: xyz(max) });

function galleryTarget({ levelName, seed, preset }: FlatWorldSpec): NewWorld {
  return { kind: "new-world", id: "gallery", name: levelName, levelName, seed: typeof seed === "bigint" ? seed.toString() : "",
    ...(preset === "void" && { biome: "minecraft:the_void" }) };
}

function prepareFlatWorld(spec: FlatWorldSpec, stamps: readonly StampInput[]) {
  spec.signal?.throwIfAborted();
  const states = new States();
  const { measured, occupiedBlocks } = measureStamps(stamps, states, spec.signal, spec.maxOccupiedBlocks);
  const heights = measured.map(p => p.size.y);
  let preset: FlatPreset;
  try {
    preset = resolveFlatPreset(spec.preset === undefined ? "auto" : spec.preset, heights);
  } catch (error) {
    if (error instanceof RangeError && "code" in error && error.code === "WORLD_HEIGHT"
        && "limit" in error && typeof error.limit === "number") {
      const limit = error.limit;
      const p = measured.find(p => p.size.y > limit)!;
      throw worldHeightError("height", p.size.y, limit, p.stamp.id, p.sourceBounds.max);
    }
    throw error;
  }
  const minimumY = flatTerrain(preset).baseY;
  // Keep the usual viewing height unless the tallest build needs more headroom.
  const baseY = preset === "void" ? heights.reduce((y, h) => Math.min(y, MAX_Y + 1 - h), 64) : minimumY;
  const plots = layout(measured, baseY, spec.signal, minimumY);
  return { preset, baseY, plots, states, occupiedBlocks };
}

/** Preview using the same source pages and layout as the writer. */
export function preflightFlatWorld(spec: FlatWorldSpec, stamps: readonly StampInput[]): FlatPreview {
  validateNewWorld(galleryTarget(spec));
  const { preset, baseY, plots, occupiedBlocks } = prepareFlatWorld(spec, stamps);
  const groundY = preset === "void" ? null : baseY - 1;
  return { preset, groundY, baseY, protectedY: groundY === null ? null : { min: MIN_Y, max: groundY }, occupiedBlocks,
    spawn: plots[0].entry.entrance, stamps: plots.map(({ sourceBounds, transform, entry }) => ({ ...entry, sourceBounds, transform })) };
}

type Plot = ReturnType<typeof layout>[number];

function mergePlots(plots: Plot[], signal?: AbortSignal): Plot {
  const territory = envelope(plots.map(({ entry }) => box(entry.bounds)));
  const min = position(territory.min);
  const zero = { x: 0, y: 0, z: 0 };
  const token = plots[0].root.token;
  const root = ScenePageRoot.from({ forEachBlock(visit) {
    for (const { root, transform: { local, world } } of plots) {
      const destination = place(world, min, zero);
      for (const block of root.blockValues()) visit({ ...block, ...place(block, local, destination) });
    }
  } }, token, signal);
  const max = position(territory.max);
  return { root, sourceBounds: { min: zero, max: place(max, min, zero) }, transform: { local: zero, world: min },
    entry: { ...plots[0].entry, id: plots.map(plot => plot.entry.id).join(", "), bounds: { min, max } } };
}

function contentDigest(root: ScenePageRoot, size: XYZ, signal?: AbortSignal) {
  const pages = [...root.pageKeys()].sort().map(key => {
    signal?.throwIfAborted();
    const page = root.page(key)!;
    const rows = [];
    for (let i = 0; i < SCENE_PAGE_VOLUME; i++) {
      const id = page.stateIdAt(i);
      if (!id) continue;
      const entity = page.entityByteLengthAt?.(i) ? page.blockAt(i)!.entity : undefined;
      rows.push([i, page.stateForId(id), entity ? sha256Hex(entity) : null]);
    }
    return [key, digest(rows)];
  });
  return digest({ size, pages });
}

function galleryPlan(preset: FlatPreset, plots: Plot[], signal?: AbortSignal) {
  const plan: SiteManifest = { format: "voxel-site", version: 1, id: "gallery", terrain: { base: { kind: "flat", preset }, ops: [] },
    parcels: [], units: [], instances: [], ports: [], links: [], style: {}, keepouts: [], kits: [] };
  const content: Record<string, SceneContent> = {};
  // Legacy fixed stamps can interleave while writing disjoint cells. Their collision check runs in layout.
  const overlap = plots.some(({ entry }, i) => plots.slice(0, i).some(other => sharedBounds(entry.bounds, other.entry.bounds)));
  for (const { root: input, sourceBounds: { min, max }, entry } of overlap ? [mergePlots(plots, signal)] : plots) {
    signal?.throwIfAborted();
    let root = input, pivot = xyz(min), size = xyz(max).map(n => n + 1) as XYZ;
    if (pivot.some(n => n < 0) || size.some(n => n > 30_000_000)) {
      const zero = { x: 0, y: 0, z: 0 };
      root = ScenePageRoot.from({ forEachBlock(visit) {
        for (const block of input.blockValues()) visit({ ...block, ...place(block, min, zero) });
      } }, input.token, signal);
      pivot = xyz(zero);
      size = xyz(place(max, min, zero)).map(n => n + 1) as XYZ;
    }
    const snapshot = contentDigest(root, size, signal);
    content[snapshot] = { root, size, snapshot };
    const instance: InstanceEntry = { id: `stamp-${plan.instances.length + 1}`, name: entry.id,
      content: { snapshot, size, pivot }, origin: xyz(entry.bounds.min), rotation: 0, territory: [box(entry.bounds)], air: "keep" };
    plan.instances.push(instance);
  }
  return { plan, assets: { content, heads: {} } };
}

/** Write an independent Java 1.20.1 save and its gallery index. */
export async function writeFlatWorld(spec: FlatWorldSpec, stamps: readonly StampInput[], out: WorldSink): Promise<WorldIndex> {
  try {
    const { preset, plots, states } = prepareFlatWorld(spec, stamps);
    const index = { spawn: plots[0].entry.entrance, stamps: plots.map(p => p.entry) };
    const { plan, assets } = galleryPlan(preset, plots, spec.signal);
    const stream = compile(plan, assets, flatSource(plan), { signal: spec.signal, blockEntityBytes });
    const target = { ...galleryTarget(spec), spawn: xyz(index.spawn) };
    return compileTo(stream, new McaWorldSink(out, target, { ...spec, gallery: index, states })).then(() => index);
  } catch (error) {
    return abortWorld(out, error);
  }
}
