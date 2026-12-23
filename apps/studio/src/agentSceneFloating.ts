import {
  scenePageCoords, scenePageKey, scenePageLocalIndex, scenePagePosition,
  type Position, type SceneBlock, type ScenePageCoords, type ScenePageKey,
} from "../../../packages/core/src/index.ts";
import { buildPositionKey, compareBuildPositions, insideBuildGrid } from "@voxel/workflow-kernel/buildInspection";
import { readFloatingState, traverseFloating } from "@voxel/workflow-kernel/workflowFloating";
import type { PartBox } from "../../../packages/core/src/parts.ts";
import type { ReadGeometry } from "./sceneReadGeometry.ts";
import type { Size } from "./scene.ts";

type Example = { blocks: number; bounds: PartBox; position: Position };
type SeedPage = { coords: ScenePageCoords; words: Map<number, number> };
const pageLimits = { cellLimit: 500_000, workLimit: 4_200_000 };
const fallbackLimits = { cellLimit: 250_000, workLimit: 2_100_000 };
const exampleLimit = 8;
const compareExamples = (a: Example, b: Example) => b.blocks - a.blocks || compareBuildPositions(a.position, b.position);
const unknown = () => ({ status: "unknown", complete: false, count: null, blocks: null, examples: [], truncated: true } as const);

class FloatingWorkLimit extends Error {}

/** One bit per occupied seed, with words allocated only where the census finds blocks. */
class FloatingSeeds {
  private readonly pages = new Map<ScenePageKey, SeedPage>();

  add({ x, y, z }: Position): boolean {
    const coords = scenePageCoords(x, y, z);
    const key = scenePageKey(coords);
    let page = this.pages.get(key);
    if (!page) {
      page = { coords, words: new Map() };
      this.pages.set(key, page);
    }
    const index = scenePageLocalIndex(x, y, z);
    const word = index >>> 5, bit = 1 << (index & 31);
    const before = page.words.get(word) ?? 0;
    page.words.set(word, before | bit);
    return (before & bit) === 0;
  }

  take({ x, y, z }: Position): boolean {
    const words = this.pages.get(scenePageKey(scenePageCoords(x, y, z)))?.words;
    if (!words) return false;
    const index = scenePageLocalIndex(x, y, z);
    const word = index >>> 5, bit = 1 << (index & 31);
    const before = words.get(word) ?? 0;
    if (!(before & bit)) return false;
    const after = before & ~bit;
    if (after) words.set(word, after);
    else words.delete(word);
    return true;
  }

  *remaining() {
    for (const { coords, words } of this.pages.values()) for (const [word, mask] of words) {
      for (let bits = mask; bits; bits &= bits - 1) {
        const bit = bits & -bits;
        // Traversing a component can claim other seeds while this iterator is suspended.
        if ((words.get(word) ?? 0) & bit) yield scenePagePosition(coords, word * 32 + 31 - Math.clz32(bit));
      }
    }
  }

  clear() { this.pages.clear(); }
}

/** Receives non-air blocks from the existing report census and reads query state on demand. */
export class AgentSceneFloating {
  private readonly seedPages = new FloatingSeeds();
  private readonly index?: Map<string, string>;
  private readonly scene: ReadGeometry & { size: Size };
  private readonly paged: boolean;
  private readonly limits: typeof pageLimits;
  private seedCount = 0;

  constructor(scene: ReadGeometry & { size: Size }) {
    this.scene = scene;
    this.paged = typeof scene.query?.pageAt === "function";
    this.limits = this.paged ? pageLimits : fallbackLimits;
    if (!scene.query) this.index = new Map();
  }

  add(block: SceneBlock): void {
    const { cellLimit } = this.limits;
    const { x, y, z } = block;
    if (this.seedCount > cellLimit || !insideBuildGrid(this.scene.size, x, y, z) ||
        !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || !Number.isSafeInteger(z)) return;
    if (this.seedPages.add(block)) this.seedCount++;
    this.index?.set(buildPositionKey(block), block.state);
    if (this.seedCount > cellLimit) {
      this.seedPages.clear();
      this.index?.clear();
    }
  }

  private stateAt(x: number, y: number, z: number) {
    if (!insideBuildGrid(this.scene.size, x, y, z)) return;
    const query = this.scene.query;
    if (!query) return this.index?.get(buildPositionKey({ x, y, z }));
    if (typeof query.pageAt !== "function") return query.blockAt(x, y, z)?.state;
    const { px, py, pz } = scenePageCoords(x, y, z);
    const page = query.pageAt(px, py, pz);
    return page?.stateForId(page.stateIdAt(scenePageLocalIndex(x, y, z)));
  }

  report(cells: number) {
    const { cellLimit, workLimit } = this.limits;
    if (this.seedCount > cellLimit) {
      return { ...unknown(), reason: "cell_limit", cells, actual: cells, limit: cellLimit,
        ...(this.paged ? {} : { uniqueAtLeast: cellLimit + 1 }),
        hint: this.paged
          ? "Cell budget exceeded. Review workflow coverage and inspect supports for this candidate."
          : "Actual counts non-air census rows, including repeats or out-of-bounds rows. Review workflow coverage and inspect supports.",
      } as const;
    }
    // A coordinate admitted by the census, a dequeue, or a state probe each costs one unit.
    let work = this.seedCount, count = 0, blocks = 0;
    const examples: Example[] = [];
    const states = new Map<string, ReturnType<typeof readFloatingState>>();
    const visit = () => { if (++work > workLimit) throw new FloatingWorkLimit(); };
    const voxelAt = (x: number, y: number, z: number) => {
      visit();
      const state = this.stateAt(x, y, z);
      if (state === undefined) return;
      let shape = states.get(state);
      if (!shape) {
        shape = readFloatingState(state);
        states.set(state, shape);
      }
      return { position: { x, y, z }, shape };
    };
    const positions = this.seedPages.remaining();
    function* seeds() {
      for (const { x, y, z } of positions) {
        const voxel = voxelAt(x, y, z);
        if (voxel) yield voxel;
      }
    }
    try {
      traverseFloating({ seeds: seeds(), voxelAt, visit, claim: voxel => this.seedPages.take(voxel.position),
        complete: (component, floating) => {
          if (!floating) return;
          const example = { blocks: component.blocks, bounds: component.bounds, position: component.position };
          count++;
          blocks += example.blocks;
          if (examples.length === exampleLimit && compareExamples(example, examples[exampleLimit - 1]) >= 0) return;
          examples.push(example);
          examples.sort(compareExamples);
          if (examples.length > exampleLimit) examples.pop();
        },
      });
    } catch (error) {
      if (error instanceof FloatingWorkLimit) return { ...unknown(), reason: "work_limit", cells, actual: work, limit: workLimit,
        hint: "Probe budget exhausted. Check support continuity and review the floating rule for this candidate.",
      } as const;
      throw error;
    }
    return { status: "checked", complete: true, count, blocks, examples, truncated: count > examples.length } as const;
  }
}
