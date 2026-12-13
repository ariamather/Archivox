import { insideBuildGrid } from "./buildInspection.ts";
import { integerInRange } from "./workflowNumbers.ts";
import { ScenePageIndex, type ScenePageSource } from "../../core/src/scenePageIndex.ts";
import { SCENE_PAGE_VOLUME, scenePagePosition, type ScenePageCoords } from "../../core/src/renderProtocol.ts";
import type { SceneBlock } from "../../core/src/index.ts";
import type { WorkflowSize as Size } from "../../core/src/workflow.ts";

type PageHeader = ScenePageCoords & {
  palette: readonly string[];
  entities: [index: number, byteLength: number][];
};
export type RenderSceneHeader = { size: Size; dataVersion?: number; pages: PageHeader[] };
type RenderScene = { size: Size; blocks: Iterable<SceneBlock>; dataVersion?: number };

/** The manifest describes consecutive page state buffers and raw NBT bytes in the binary response. */
export function packRenderScene({ size, blocks, dataVersion }: RenderScene) {
  if (![size.width, size.height, size.length].every(n => integerInRange(n, 1))) {
    throw new RangeError("Expected positive integer scene dimensions.");
  }
  const index = new ScenePageIndex({ forEachBlock(visit) {
    for (const block of blocks) {
      if (!insideBuildGrid(size, block.x, block.y, block.z)) {
        throw new RangeError(`Block outside scene dimensions at ${block.x},${block.y},${block.z}`);
      }
      visit(block);
    }
  } }, { projectId: "headless", confirmedGeneration: 0, confirmedRevision: 0, draftRevision: 0, blockRevision: 0, cursor: 0 });
  const pages: PageHeader[] = [];
  const chunks: Uint8Array[] = [];
  for (const { px, py, pz, stateIds, palette, entities = [] } of index.handle().exportSnapshot().pages) {
    pages.push({ px, py, pz, palette, entities: entities.map(({ index, bytes }) => [index, bytes.length]) });
    // Keep uint16 pages little-endian and independent of the byte alignment of adjacent NBT.
    if (stateIds instanceof Uint16Array) {
      const data = new DataView(new ArrayBuffer(stateIds.byteLength));
      stateIds.forEach((id, i) => data.setUint16(i * 2, id, true));
      chunks.push(new Uint8Array(data.buffer));
    } else chunks.push(stateIds);
    for (const { bytes } of entities) chunks.push(bytes);
  }
  return { header: { size, dataVersion, pages } satisfies RenderSceneHeader, chunks };
}

export function renderPageSource({ pages }: RenderSceneHeader, buffer: ArrayBuffer): ScenePageSource {
  return { forEachBlock(visit) {
    let offset = 0;
    for (const page of pages) {
      const bytesPerState = page.palette.length > 255 ? 2 : 1;
      const states = new DataView(buffer, offset, SCENE_PAGE_VOLUME * bytesPerState);
      offset += states.byteLength;
      const entities = new Map<number, Uint8Array>();
      for (const [index, length] of page.entities) {
        entities.set(index, new Uint8Array(buffer, offset, length));
        offset += length;
      }
      for (let i = 0; i < SCENE_PAGE_VOLUME; i++) {
        const id = bytesPerState === 2 ? states.getUint16(i * 2, true) : states.getUint8(i);
        if (id) visit({ ...scenePagePosition(page, i), state: page.palette[id - 1], entity: entities.get(i) });
      }
    }
    if (offset !== buffer.byteLength) throw new Error("Unexpected trailing render scene data.");
  } };
}
