import { lodMeshInput, type LodTile } from "../../../packages/masterplan/src/lodTile.ts";
import type { Batch, JobKey, ScenePageKey } from "../../../packages/core/src/renderProtocol.ts";
import { buildChunk, snapshot, type ChunkMeshOptions } from "./meshInput.ts";
import type { SiteLodPressure } from "./site/lodPolicy.ts";

export type SiteLodView = {
  tiles: ReadonlyMap<ScenePageKey, LodTile>;
  onTarget?(target: [number, number, number]): void;
  onPressure?(pressure: SiteLodPressure): boolean;
};

type Generation = Pick<JobKey, "epoch" | "token" | "contentId" | "templateVersion">;
type Ports = {
  enqueue?(job: JobKey, priority: number): void;
  stage(job: JobKey, batches: readonly Batch[]): void;
  cancel(job: JobKey): void;
};
let nextSchedulerId = 0;

/** Tracks proxy intents while using the renderer's shared mesh queue and residency. */
export class SiteLodJobs {
  readonly #pending = new Map<ScenePageKey, { job: JobKey; tile: LodTile | undefined }>();
  readonly #installed = new Map<ScenePageKey, JobKey>();
  readonly #ports: Ports;
  readonly #resources: ChunkMeshOptions;
  readonly #id = ++nextSchedulerId;
  #generation = 0;
  #atlasInvalidated = false;

  constructor(ports: Ports, resolveTileId: ChunkMeshOptions["resolveTileId"]) {
    this.#ports = ports;
    this.#resources = { greedy: true, resolveTileId };
  }

  get pending() { return this.#pending.size; }
  get installed(): ReadonlyMap<ScenePageKey, JobKey> { return this.#installed; }

  *jobs() {
    for (const { job } of this.#pending.values()) yield job;
  }

  isCurrent(job: JobKey) {
    return this.#pending.get(job.key)?.job.jobId === job.jobId;
  }

  cancelPending() {
    const obsolete = [...this.jobs()];
    this.#pending.clear();
    for (const job of obsolete) this.#ports.cancel(job);
  }

  invalidateAtlas() {
    this.#atlasInvalidated = true;
  }

  submit(tiles: SiteLodView["tiles"] | undefined, context: Generation) {
    this.cancelPending();
    const generation = ++this.#generation;
    for (const key of new Set([...this.#installed.keys(), ...tiles?.keys() ?? []])) {
      const tile = tiles?.get(key), prior = this.#installed.get(key);
      if (tile && !this.#atlasInvalidated && prior?.lod?.hash === tile.key) continue;
      const lod = tile ? { scale: tile.uCellScale, origin: tile.origin, hash: tile.key } : prior!.lod!;
      const job: JobKey = { ...context, jobId: `site-lod-${this.#id}-${generation}-${key}`, key, kind: "chunk-base", lod };
      this.#pending.set(key, { job, tile });
      if (!tile) this.#ports.stage(job, []);
      else if (this.#ports.enqueue) this.#ports.enqueue(job, 1e5);
      else this.#ports.stage(job, buildChunk(this.#source(job), job, this.#resources).batches);
    }
  }

  #source(job: JobKey) {
    const tile = this.#pending.get(job.key)?.tile;
    const source = tile && lodMeshInput(tile, job.token);
    if (!source) throw new Error("LOD mesh job has no source page");
    return source.handle;
  }

  snapshot(job: JobKey) {
    return snapshot(this.#source(job), job, this.#resources);
  }

  /** Called after residency has published the entire group, including exact pages. */
  finishSwap(isInstalled: (job: JobKey) => boolean) {
    for (const job of this.jobs()) {
      if (isInstalled(job)) this.#installed.set(job.key, job);
      else this.#installed.delete(job.key);
    }
    this.#pending.clear();
    this.#atlasInvalidated = false;
  }

  dispose() {
    this.cancelPending();
    this.#installed.clear();
  }
}
