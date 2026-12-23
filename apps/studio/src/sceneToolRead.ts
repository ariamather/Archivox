import { exportWorkflowState, SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoords, scenePageCoordsFromKey,
  scenePageLocalIndex, scenePagePosition, type ClipBounds, type Position, type ReadonlyScenePage, type SceneBlock,
  type SceneHistory, type SceneOverlay, type SceneQueryHandle, type Stop } from "../../../packages/core/src/index.ts";
import { maxPlacedBlocks, maxPlotCells } from "../../../packages/agent-tools/src/build-limits.ts";
import { EditOperationError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { AIR, coordinateKey, sameBlock } from "../../../packages/core/src/sceneValues.ts";
import { containsPoint } from "../../../packages/core/src/workflowGeometry.ts";

export interface ToolBudget {
  tool: string;
  maxVisitedCells: number;
  maxBlocks: number;
  maxBytes: number;
  /** Geometry-only consumers can opt out of reading entity payloads. */
  entities?: false;
  signal?: Stop;
}

export function sceneToolBudget(tool: string, limits: Partial<Omit<ToolBudget, "tool">> = {}): ToolBudget {
  return { tool, maxVisitedCells: maxPlotCells, maxBlocks: maxPlacedBlocks, maxBytes: 512 * 1024 * 1024, ...limits };
}

type Metric = "visited cells" | "occupied blocks" | "bytes" | "entity byte metadata";

export class SceneToolCapacityError extends EditOperationError {
  readonly tool: string;
  readonly metric: Metric;
  readonly actual: number;
  readonly limit: number;

  constructor(tool: string, metric: Metric, actual: number, limit: number) {
    super("tool_capacity", `${tool} exceeds tool capacity (${metric}: ${actual}, limit: ${limit}).`);
    this.name = "SceneToolCapacityError";
    this.tool = tool;
    this.metric = metric;
    this.actual = actual;
    this.limit = limit;
  }
}

export class SceneToolMeter {
  readonly budget: ToolBudget;
  #visits = 0;
  #blocks = 0;
  #bytes = 0;

  constructor(budget: ToolBudget) {
    this.budget = budget;
    for (const limit of [budget.maxVisitedCells, budget.maxBlocks, budget.maxBytes]) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError(`${budget.tool} requires nonnegative safe integer limits.`);
    }
    budget.signal?.throwIfAborted();
  }

  #check(metric: Metric, actual: number, limit: number) {
    if (actual > limit) throw new SceneToolCapacityError(this.budget.tool, metric, actual, limit);
  }

  visit(cells: number) {
    this.budget.signal?.throwIfAborted();
    this.#check("visited cells", this.#visits += cells, this.budget.maxVisitedCells);
  }

  blocks(count: number) {
    this.#check("occupied blocks", count, this.budget.maxBlocks);
  }

  row(state: string, entityBytes: number) {
    this.rows(state, 1, entityBytes);
  }

  rows(state: string, count: number, entityBytes = 0) {
    this.blocks(this.#blocks += count);
    // Three coordinates, a state/payload reference allowance, UTF-8 state and raw NBT bytes.
    this.buffer(count * (32 + utf8Length(state)) + entityBytes);
  }

  buffer(bytes: number) {
    this.#check("bytes", this.#bytes += bytes, this.budget.maxBytes);
  }

  pageCell(page: ReadonlyScenePage, index: number, id: number) {
    const { entities, tool } = this.budget;
    const bytes = entities === false ? 0 : page.entityByteLengthAt?.(index);
    if (bytes === undefined) throw new SceneToolCapacityError(tool, "entity byte metadata", 1, 0);
    this.row(page.stateForId(id)!, bytes);
  }

  point(query: SceneQueryHandle, { x, y, z }: Position) {
    this.visit(1);
    const cell = toolCell(query, { x, y, z });
    if (cell) this.pageCell(cell.page, cell.index, cell.id);
  }
}

function toolCell(query: SceneQueryHandle, { x, y, z }: Position) {
  const { px, py, pz } = scenePageCoords(x, y, z);
  const page = query.pageAt(px, py, pz);
  if (!page) return;
  const index = scenePageLocalIndex(x, y, z), id = page.stateIdAt(index);
  if (id) return { page, index, id };
}

function utf8Length(text: string) {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function pageRange(bounds: ClipBounds) {
  const { minX, minY, minZ, maxX, maxY, maxZ } = bounds;
  if (![minX, minY, minZ, maxX, maxY, maxZ].every(Number.isSafeInteger)) throw new RangeError("Clip bounds must be safe integers.");
  if (minX > maxX || minY > maxY || minZ > maxZ) return;
  return { first: scenePageCoords(minX, minY, minZ), last: scenePageCoords(maxX, maxY, maxZ) };
}

function* toolPages(query: SceneQueryHandle, bounds: ClipBounds | null, signal?: Stop) {
  const range = bounds && pageRange(bounds);
  if (bounds && !range) return;
  if (range) {
    const { first, last } = range;
    const pages = (last.px - first.px + 1) * (last.py - first.py + 1) * (last.pz - first.pz + 1);
    if (pages <= 64) {
      for (let px = first.px; px <= last.px; px++) for (let py = first.py; py <= last.py; py++) {
        for (let pz = first.pz; pz <= last.pz; pz++) {
          signal?.throwIfAborted();
          const page = query.pageAt(px, py, pz);
          if (page) yield page;
        }
      }
      return;
    }
  }
  for (const key of query.pageKeys()) {
    signal?.throwIfAborted();
    const { px, py, pz } = scenePageCoordsFromKey(key);
    if (range && !insidePageRange(px, py, pz, range)) continue;
    yield query.pageAt(px, py, pz)!;
  }
}

function insidePageRange(px: number, py: number, pz: number, { first, last }: NonNullable<ReturnType<typeof pageRange>>) {
  return px >= first.px && px <= last.px && py >= first.py && py <= last.py && pz >= first.pz && pz <= last.pz;
}

function clippedPage(page: ReadonlyScenePage, bounds: ClipBounds | null) {
  const min = scenePagePosition(page, 0), max = scenePagePosition(page, SCENE_PAGE_VOLUME - 1);
  if (!bounds) return { min, max };
  return { min: { x: Math.max(min.x, bounds.minX), y: Math.max(min.y, bounds.minY), z: Math.max(min.z, bounds.minZ) },
    max: { x: Math.min(max.x, bounds.maxX), y: Math.min(max.y, bounds.maxY), z: Math.min(max.z, bounds.maxZ) } };
}

function scanPages(query: SceneQueryHandle, bounds: ClipBounds | null, signal: Stop | undefined,
  pageVisit: (count: number) => void, occupied?: (page: ReadonlyScenePage, index: number, id: number) => void) {
  for (const page of toolPages(query, bounds, signal)) {
    const { min, max } = clippedPage(page, bounds);
    pageVisit(bounds ? (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1) : SCENE_PAGE_SIZE ** 3);
    if (!occupied) continue;
    // Walk bounded offsets to remain safe even on pages at the safe-integer coordinate limits.
    const rows = max.y - min.y + 1, columns = max.z - min.z + 1, width = max.x - min.x + 1;
    const first = scenePageLocalIndex(min.x, min.y, min.z);
    for (let y = 0; y < rows; y++) for (let z = 0; z < columns; z++) {
      const row = first + SCENE_PAGE_SIZE * (y * SCENE_PAGE_SIZE + z);
      for (let x = 0; x < width; x++) {
        const index = row + x, id = page.stateIdAt(index);
        if (id) occupied(page, index, id);
      }
    }
  }
}

export function preflightSceneVisits(query: SceneQueryHandle, bounds: ClipBounds, budget: ToolBudget) {
  const meter = new SceneToolMeter(budget);
  scanPages(query, bounds, budget.signal, count => meter.visit(count));
}

export function preflightSceneTool(query: SceneQueryHandle, bounds: ClipBounds | null, budget: ToolBudget,
  meter = new SceneToolMeter(budget)) {
  if (!bounds) meter.blocks(query.blockCount);
  scanPages(query, bounds, budget.signal, count => meter.visit(count), (page, index, id) => meter.pageCell(page, index, id));
}

/** Budget existing arrays as well as query-backed paths. No copies are needed for this pass. */
export function preflightToolRows(blocks: readonly SceneBlock[], budget: ToolBudget, meter = new SceneToolMeter(budget)) {
  meter.blocks(blocks.length);
  meter.visit(blocks.length);
  for (const { state, entity } of blocks) meter.row(state, budget.entities === false ? 0 : entity?.byteLength ?? 0);
}

/** Collect the complete domain in legacy X/Y/Z order after admitting its working set. */
export function readForTool(query: SceneQueryHandle, bounds: ClipBounds | null, budget: ToolBudget): readonly SceneBlock[] {
  preflightSceneTool(query, bounds, budget);
  return collectToolRows(query, bounds, budget);
}

export function readToolBase(query: SceneQueryHandle, changes: readonly SceneBlock[], budget: ToolBudget) {
  const meter = new SceneToolMeter(budget);
  preflightToolRows(changes, budget, meter);
  preflightSceneTool(query, null, budget, meter);
  return collectToolRows(query, null, budget);
}

function collectToolRows(query: SceneQueryHandle, bounds: ClipBounds | null, budget: ToolBudget) {
  const blocks: SceneBlock[] = [];
  scanPages(query, bounds, budget.signal, () => {}, (page, index, id) => {
    blocks.push(budget.entities === false ? { ...scenePagePosition(page, index), state: page.stateForId(id)! } : page.blockAt(index)!);
  });
  return blocks.sort(comparePositions);
}

function comparePositions(a: Position, b: Position) {
  return a.x - b.x || a.y - b.y || a.z - b.z;
}

/** Sparse masks read only the named positions, even when their bounding box spans a large scene. */
export function readToolMask(query: SceneQueryHandle, range: { min: Position; max: Position }, mask: ReadonlySet<string>, budget: ToolBudget,
  other?: ReadonlySet<string>): readonly SceneBlock[] {
  const meter = new SceneToolMeter(budget);
  for (const position of maskPositions(range, mask, other, () => meter.visit(1))) meter.point(query, position);
  const blocks: SceneBlock[] = [];
  for (const position of maskPositions(range, mask, other, () => budget.signal?.throwIfAborted())) {
    const cell = toolCell(query, position);
    if (!cell) continue;
    const { page, index, id } = cell;
    blocks.push(budget.entities === false ? { ...position, state: page.stateForId(id)! } : page.blockAt(index)!);
  }
  return blocks.sort(comparePositions);
}

function* maskPositions(range: { min: Position; max: Position }, mask: ReadonlySet<string>, other: ReadonlySet<string> | undefined, visit: () => void) {
  for (const key of mask) {
    visit();
    if (other && !other.has(key)) continue;
    const [x, y, z] = key.split(",").map(Number);
    const position = { x, y, z };
    if (!containsPoint(range, position) || [x, y, z].some(value => !Number.isSafeInteger(value)) || coordinateKey(position) !== key) continue;
    yield position;
  }
}

export function workflowToolQuery(query: SceneQueryHandle | undefined) {
  if (!query) throw new Error("Workflow execution requires a pinned scene query.");
  return query;
}

export function forEachToolGeometry(query: SceneQueryHandle, visit: (block: SceneBlock) => void, budget: ToolBudget) {
  const geometryBudget = { ...budget, entities: false as const };
  preflightSceneTool(query, null, geometryBudget);
  scanPages(query, null, budget.signal, () => {}, (page, index, id) => {
    visit({ ...scenePagePosition(page, index), state: page.stateForId(id)! });
  });
}

export function captureToolScene(source: SceneHistory | SceneOverlay, projectId: string, generation: number) {
  return source.capture({ projectId, confirmedGeneration: generation, confirmedRevision: source.revision,
    draftRevision: source.revision, cursor: source.version, blockRevision: source.blockRevision });
}

/** Position a read on the retained branch without staging a move or changing the live cursor. */
export async function readToolHistoryPosition(history: SceneHistory, target: number, stop: Stop = { throwIfAborted() {} }) {
  const head = history.head;
  const move = await history.prepareMove(target, history.replaySource(), stop);
  stop.throwIfAborted();
  if (history.revision !== head.revision) throw new RangeError("History changed while preparing the tool read.");
  const query = move?.point.root ?? captureToolScene(history, "tool-history", head.revision);
  const workflow = move?.point.metadata.workflow ?? history.workflowRef();
  return { query, workflowState: () => exportWorkflowState(workflow) };
}

export function readToolRollback(history: SceneHistory, start: number, current: SceneQueryHandle, target: SceneQueryHandle,
  budget: ToolBudget, authorize: (position: Position) => void) {
  const meter = new SceneToolMeter(budget);
  const positions = new Map<string, Position>();
  // Legacy move cells recorded first encounter in reverse step order, retaining each step's write order.
  for (let version = history.version; version >= start; version--) for (const position of history.changedPositions(version)) {
    meter.visit(1);
    const key = coordinateKey(position);
    if (positions.has(key)) continue;
    meter.buffer(64);
    meter.point(current, position);
    meter.point(target, position);
    positions.set(key, position);
  }
  const differences: SceneBlock[] = [];
  for (const position of positions.values()) {
    budget.signal?.throwIfAborted();
    const { x, y, z } = position;
    const after = target.blockAt(x, y, z);
    if (sameBlock(current.blockAt(x, y, z), after)) continue;
    authorize(position);
    differences.push(after ?? { ...position, state: AIR });
  }
  return differences;
}
