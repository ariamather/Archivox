import type { Position, SceneBlock, ScenePart, ScenePageRoot } from "../../core/src/index.ts";
import { scenePageCoords, scenePageKey, scenePageLocalIndex } from "../../core/src/renderProtocol.ts";
import { checkSignedVector, sizeVector, stateParts, type Vector } from "./exchange-common.ts";
import { readBlockEntity, writeBlockEntity } from "./block-entity.ts";
import type { SchematicDocument } from "./index.ts";
import { checkJavaCompound } from "./nbt-limits.ts";
import { limit, MiB } from "./nbtStream.ts";

export interface PlacementMode {
  readonly box: "tight" | "declared";
  readonly air: "skip" | "clear";
  readonly fidelity: "strict" | "confirmed-lossy";
}
export type Metadata = Omit<SchematicDocument, "blocks" | "warnings"> & { readonly entrance?: Position };
export interface BlockPage {
  readonly sequence: number;
  readonly blocks: readonly SceneBlock[];
}

/** Pages replay in stable order, with at most 4096 cells per batch. Coordinates are document-local. */
export type PinnedSource = Metadata & {
  readonly revision: number | string;
  readonly fingerprint: string;
  readonly currentRevision?: () => number | string;
} & ({ readonly root: ScenePageRoot; pages?: never } |
     { readonly pages: () => Iterable<BlockPage> | AsyncIterable<BlockPage>; root?: never });

export interface Placement {
  readonly min: Position;
  readonly document: Metadata;
  readonly solidBlocks: number;
  readonly palette: readonly string[];
  readonly entityCount: number;
  readonly entityBytes: number;
  readonly scanBytes: number;
  readonly pageBytes: number;
  readonly paletteBytes: number;
  /** Replays only occupied cells, translating the BE Pos with its parent. */
  pages(signal?: AbortSignal): AsyncIterable<BlockPage>;
}

export const isAir = (state: string) => /^(?:minecraft:)?(?:air|cave_air|void_air)$/.test(state);
export function translatePosition(p: Position, min: Position): Position {
  return { x: p.x - min.x, y: p.y - min.y, z: p.z - min.z };
}

function shiftPart(part: ScenePart, min: Position): ScenePart {
  const shift = (p: Position) => translatePosition(p, min);
  const box = (b: Pick<ScenePart, "min" | "max">) => ({ min: shift(b.min), max: shift(b.max) });
  return { ...part, ...box(part), ...(part.cells && { cells: part.cells.map(shift) }),
    ...(part.boxes && { boxes: part.boxes.map(box) }) };
}

function* rootPages(root: ScenePageRoot): Iterable<BlockPage> {
  let sequence = 0;
  for (const key of root.pageKeys()) {
    const page = root.page(key)!;
    const blocks: SceneBlock[] = [];
    for (let i = 0; i < 4096; i++) {
      if (page.stateIdAt(i)) blocks.push(page.blockAt(i)!);
    }
    yield { sequence: sequence++, blocks };
  }
}

async function* replay(source: PinnedSource, signal?: AbortSignal) {
  let sequence = 0;
  for await (const page of source.root ? rootPages(source.root) : source.pages()) {
    signal?.throwIfAborted();
    if (page.sequence !== sequence++) throw new Error("Invalid source page sequence");
    limit("pageBlocks", page.blocks.length, 4096);
    yield page;
  }
}

export async function measurePlacement(source: PinnedSource, mode: PlacementMode, budget: number): Promise<Placement> {
  const { width, height, length } = source.size;
  if (sizeVector(source.size).some(n => !Number.isSafeInteger(n) || n <= 0)) throw new Error("Invalid declared box");
  if (source.offset.length !== 3) throw new Error("Invalid source offset");
  checkSignedVector(source.offset);
  checkSignedVector([source.dataVersion, 0, 0]);
  // Clearing authorizes the declared air, including margins. A tight crop would discard it.
  const tight = mode.box === "tight" && mode.air === "skip";
  const min = tight ? { x: width, y: height, z: length } : { x: 0, y: 0, z: 0 };
  const max = tight ? { x: -1, y: -1, z: -1 } : { x: width - 1, y: height - 1, z: length - 1 };
  const states = new Set<string>();
  const occupancy = new Map<string, Uint32Array>();
  let solidBlocks = 0, entityBytes = 0, entityCount = 0, paletteBytes = 0, pageBytes = 0;
  for await (const page of replay(source)) {
    let batch = page.blocks.length * 96;
    for (const { x, y, z, state, entity } of page.blocks) {
      try {
        if (![x, y, z].every(Number.isSafeInteger) || x < 0 || x >= width || y < 0 || y >= height || z < 0 || z >= length) {
          throw new Error("Block outside declared box");
        }
        if (!source.root) {
          const key = scenePageKey(scenePageCoords(x, y, z));
          let bits = occupancy.get(key);
          if (!bits) occupancy.set(key, bits = new Uint32Array(128));
          const index = scenePageLocalIndex(x, y, z), bit = 1 << (index & 31);
          if (bits[index >>> 5] & bit) throw new Error("Duplicate source block");
          bits[index >>> 5] |= bit;
        }
        if (entity !== undefined) {
          limit("entityBytes", entity.length, MiB, "BLOCK_ENTITY");
          limit("totalEntityBytes", entityBytes += entity.length, 64 * MiB, "BLOCK_ENTITY");
          try {
            if (isAir(state)) throw new Error("Block entity on air");
            checkJavaCompound(entity);
          } catch (error) {
            throw Object.assign(error as Error, { code: "BLOCK_ENTITY", metric: "entityNBT" });
          }
          entityCount++;
          batch += entity.length;
        }
        if (isAir(state)) continue;
        if (!states.has(state)) {
          stateParts(state);
          states.add(state);
          paletteBytes += 96 + state.length * 2;
        }
        solidBlocks++;
        if (tight) {
          min.x = Math.min(min.x, x); min.y = Math.min(min.y, y); min.z = Math.min(min.z, z);
          max.x = Math.max(max.x, x); max.y = Math.max(max.y, y); max.z = Math.max(max.z, z);
        }
      } catch (error) {
        throw Object.assign(error as Error, { at: { x, y, z } });
      }
    }
    pageBytes = Math.max(pageBytes, batch * 2);
    limit("scanBytes", paletteBytes + occupancy.size * 704 + pageBytes, budget, "WORKING_SET");
  }
  if (tight && !solidBlocks) throw Object.assign(new Error("Empty tight crop"), { code: "EMPTY", metric: "solidBlocks", actual: 0, limit: 1 });
  const offset: Vector = checkSignedVector([source.offset[0] + min.x, source.offset[1] + min.y, source.offset[2] + min.z]);
  const size = { width: max.x - min.x + 1, height: max.y - min.y + 1, length: max.z - min.z + 1 };
  // Check both ends of each translated interval before doing any signed NBT writes.
  checkSignedVector([offset[0] + size.width - 1, offset[1] + size.height - 1, offset[2] + size.length - 1]);
  const { title, dataVersion, original, sourceSpongeVersion, regions } = source;
  // Region positions already use placement-origin coordinates. Unlike local parts, their world positions stay fixed.
  const document = { size, offset, title, dataVersion, original, sourceSpongeVersion, regions,
    parts: source.parts?.map(part => shiftPart(part, min)),
    entrance: source.entrance && translatePosition(source.entrance, min) };
  async function* pages(signal?: AbortSignal) {
    for await (const page of replay(source, signal)) {
      const blocks: SceneBlock[] = [];
      for (const block of page.blocks) {
        if (isAir(block.state)) continue;
        const p = translatePosition(block, min);
        let entity = block.entity;
        if (entity) {
          const be = await readBlockEntity(entity);
          entity = await writeBlockEntity({ ...be, Pos: new Int32Array([p.x, p.y, p.z]) });
          limit("entityBytes", entity.length, MiB, "BLOCK_ENTITY");
        }
        blocks.push({ ...p, state: block.state, ...(entity && { entity }) });
      }
      yield { sequence: page.sequence, blocks };
    }
  }
  return { min, document, solidBlocks, palette: [...states], entityBytes, entityCount, pages, paletteBytes, pageBytes,
    scanBytes: paletteBytes + occupancy.size * 704 + pageBytes };
}
