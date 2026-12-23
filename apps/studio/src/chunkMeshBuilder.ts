import { buildChunk, type ChunkMeshOptions } from "./meshInput.ts";
import {
  scenePageKey,
  type FilterSpec, type JobKey, type MeshResult, type RenderStateToken,
  type ScenePageCoords, type ScenePageKey, type SceneQueryHandle,
} from "../../../packages/core/src/renderProtocol.ts";

export type { ChunkMeshOptions } from "./meshInput.ts";

export interface ChunkMeshRequest {
  readonly handle: SceneQueryHandle;
  readonly chunk: ScenePageCoords;
  readonly token: RenderStateToken;
  readonly jobId: string;
  readonly filter?: FilterSpec;
}

export type ChunkMeshResult = Extract<MeshResult, { kind: "chunk-base" }>;

/** Synchronous one-page entry point used by callers that do not own a Worker queue. */
export class ChunkMeshBuilder {
  readonly #options: ChunkMeshOptions;

  constructor(options: ChunkMeshOptions) { this.#options = options; }

  build({ handle, chunk, filter, token, jobId }: ChunkMeshRequest): ChunkMeshResult {
    const start = performance.now();
    const job: JobKey = { jobId, key: scenePageKey(chunk), token, epoch: 0, kind: "chunk-base" };
    const result = buildChunk(handle, job, this.#options, filter);
    if (result.kind !== "chunk-base") throw new Error("Unexpected synchronous chunk mesh kind");
    return { ...result, buildMs: performance.now() - start };
  }
}

export interface ChunkMeshUpdate {
  /** Dirty or cold page keys considered, including pages removed from the cache. */
  readonly visitedPages: readonly ScenePageKey[];
  /** Actual nonempty source pages meshed, even if their visible output is empty. */
  readonly rebuiltPages: readonly ScenePageKey[];
  readonly removedPages: readonly ScenePageKey[];
}
