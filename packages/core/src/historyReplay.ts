import type { SceneBlock } from "./index.ts";
import type { ColdHistoryEndpoint, ColdHistoryHead } from "./historyCold.ts";
import { applyStepMetadata, applyStepPages, historyToken, nextHistoryHead, type HistoryMetadata, type HistoryStep,
  type StepMeter } from "./historySteps.ts";
import { SCENE_PAGE_VOLUME, scenePageCoordsFromKey, scenePageKey, scenePagePosition,
  type ReadonlyScenePage, type ScenePageKey, type ScenePageSnapshot, type SceneQueryRevision } from "./renderProtocol.ts";
import type { SceneHead } from "./sceneOverlay.ts";
import { historyPageBytes, sameHistoryPage, ScenePageRoot, type PageReplacement, type Stop } from "./scenePageRoot.ts";
import { AIR, isInteger, sameBlock, sortedBlocks } from "./sceneValues.ts";

export type ColdMovePlan = Readonly<{ kind: "cold"; target: number; checkpoint: string; direction: 1 | -1; path: readonly string[] }>;
export type MovePlan = Readonly<{ kind: "same" }> |
  Readonly<{ kind: "hot"; root: ScenePageRoot; target: number }> | ColdMovePlan;

export interface HistoryPoint {
  readonly id: string;
  readonly version: number;
  readonly root: ScenePageRoot;
  readonly metadata: HistoryMetadata;
}

/** A replay source needs synchronous IDs for its plan's span only. Payloads may be read asynchronously. */
export interface ReplaySource {
  plan(version: number): ColdMovePlan;
  versionId(version: number): string | undefined;
  readCheckpoint(id: string, stop: Stop): Promise<HistoryPoint | undefined>;
  readStep(id: string, stop: Stop): Promise<HistoryStep | undefined>;
}

export interface ReplayResult {
  readonly target: number;
  readonly id: string;
  readonly root: ScenePageRoot;
  readonly metadata: HistoryMetadata;
  readonly pathDigest: string;
}

const replayPlans = new WeakMap<ReplayResult, { plan: ColdMovePlan; source: ReplaySource }>();
const moveSame = Object.freeze({ kind: "same" as const });
export const HOT_HISTORY_BYTES = 64 * 1024 * 1024;
export const HOT_HISTORY_STEPS = 32;
export const CHECKPOINT_HISTORY_BYTES = 16 * 1024 * 1024;
export const CHECKPOINT_HISTORY_STEPS = 128;

function planStart({ target, path, direction }: ColdMovePlan) {
  const start = target - path.length * direction;
  if (!isInteger(target) || !isInteger(start) || start < 0 || target < 0 ||
      (direction !== 1 && direction !== -1)) throw new RangeError("Invalid replay path");
  return start;
}

function checkPlan(plan: ColdMovePlan, versionId: ReplaySource["versionId"], stop: Stop) {
  const { target, path, direction, checkpoint } = plan;
  const start = planStart(plan);
  if (checkpoint !== versionId(start)) {
    throw new RangeError("Replay checkpoint is outside the retained branch");
  }
  for (let i = 0; i < path.length; i++) {
    stop.throwIfAborted();
    const at = start + (direction > 0 ? i + 1 : -i);
    if (path[i] !== versionId(at)) throw new RangeError("Replay path is outside the retained branch");
  }
  const targetId = versionId(target);
  if (!targetId) throw new RangeError("Replay target is outside the retained branch");
  return { start, targetId };
}

function checkStep<T extends Pick<HistoryStep, "id" | "parentId" | "version">>(
  step: T | undefined, id: string, version: number, headId: string, forward: boolean) {
  if (!step || step.id !== id || step.version !== version || (forward ? step.parentId !== headId : step.id !== headId)) {
    throw new RangeError("Replay step does not join the retained path");
  }
  return step;
}

function advance(point: HistoryPoint, step: HistoryStep, forward: boolean, stop?: Stop, layerPage?: number): HistoryPoint {
  const id = forward ? step.id : step.parentId, version = forward ? step.version : step.version - 1;
  const token = { ...point.root.token, cursor: version };
  return { id, version, root: applyStepPages(point.root, step, forward, token, stop, layerPage),
    metadata: applyStepMetadata(point.metadata, step.metadata, forward, stop) };
}

function pathDigest(plan: ColdMovePlan) {
  // Length-delimited identities are an unambiguous in-memory path proof. Persistent records verify their own hashes.
  return [plan.direction.toString(), plan.target.toString(), plan.checkpoint, ...plan.path]
    .map(id => id.length + ":" + id).join("");
}

function ownReplayPlan(plan: ColdMovePlan): ColdMovePlan {
  const { target, checkpoint, direction, path } = plan;
  return Object.freeze({ kind: "cold", target, checkpoint, direction, path: Object.freeze([...path]) });
}

export function coldReplayPlan(source: ReplaySource, target: ColdHistoryEndpoint, head: ColdHistoryHead, stop: Stop): ColdMovePlan {
  stop.throwIfAborted();
  const requested = source.plan(target.version);
  if (requested.kind !== "cold" || requested.target !== target.version || requested.path.length >= CHECKPOINT_HISTORY_STEPS) {
    throw new RangeError("Invalid bounded cold replay plan");
  }
  const plan = ownReplayPlan(requested);
  const versionId = source.versionId.bind(source);
  const { start, targetId } = checkPlan(plan, versionId, stop);
  if (start > head.latestVersion) throw new RangeError("Invalid bounded cold replay plan");
  if (targetId !== target.id) {
    throw new RangeError("Cold replay plan targets a different history endpoint");
  }
  const low = Math.min(start, plan.target), high = Math.max(start, plan.target);
  const known = [[0, head.baseId], [head.cursor, head.headEditId ?? head.baseId],
    [head.latestVersion, head.latestEditId ?? head.baseId]] as const;
  for (const [version, id] of known) {
    if (low <= version && version <= high && versionId(version) !== id) {
      throw new RangeError("Cold replay plan crosses a different retained history endpoint");
    }
  }
  return plan;
}

async function replayPoint(plan: ColdMovePlan, source: ReplaySource, stop: Stop, layerPage?: number, geometry?: ReplayGeometryResult) {
  stop.throwIfAborted();
  const getId = source.versionId.bind(source);
  const { start, targetId } = checkPlan(plan, getId, stop);
  let point = await source.readCheckpoint(plan.checkpoint, stop);
  stop.throwIfAborted();
  if (!point || point.id !== plan.checkpoint || point.version !== start || point.root.token.cursor !== start) {
    throw new RangeError("Replay checkpoint mismatch");
  }
  if (geometry && (geometry.layer !== undefined || geometry.target !== plan.target || geometry.id !== targetId ||
      geometry.root.token.cursor !== plan.target || geometry.root.token.projectId !== point.root.token.projectId ||
      geometry.pathDigest !== pathDigest(plan))) throw new RangeError("Replay geometry does not match the retained path");
  if (layerPage !== undefined) point = { ...point, root: point.root.pageBand(layerPage, stop) };
  let blockCount = point.root.blockCount;
  const forward = plan.direction > 0;
  for (const id of plan.path) {
    const version: number = forward ? point.version + 1 : point.version;
    const step = await source.readStep(id, stop);
    stop.throwIfAborted();
    const checked: HistoryStep = checkStep(step, id, version, point.id, forward);
    if (getId(version - 1) !== checked.parentId) throw new RangeError("Replay parent is outside the retained branch");
    blockCount += (forward ? 1 : -1) * (checked.added - checked.removed);
    point = geometry ? {
      id: forward ? checked.id : checked.parentId, version: forward ? version : version - 1,
      root: geometry.root, metadata: applyStepMetadata(point.metadata, checked.metadata, forward, stop),
    } : advance(point, checked, forward, stop, layerPage);
  }
  if (geometry) {
    if (blockCount !== geometry.root.blockCount) throw new RangeError("Replay geometry block count mismatch");
    point = { ...point, root: geometry.root };
  }
  checkPlan(plan, getId, stop);
  if (point.id !== targetId || point.version !== plan.target) throw new RangeError("Replay target mismatch");
  stop.throwIfAborted();
  return point;
}

export async function replay(plan: ColdMovePlan, source: ReplaySource, stop: Stop): Promise<ReplayResult> {
  return finishReplay(plan, source, stop);
}

/** Rejoins geometry produced by the trusted replay Worker with the host's checked metadata path. */
export async function replayWithGeometry(plan: ColdMovePlan, source: ReplaySource, geometry: ReplayGeometryResult,
  stop: Stop): Promise<ReplayResult> {
  return finishReplay(plan, source, stop, geometry);
}

async function finishReplay(plan: ColdMovePlan, source: ReplaySource, stop: Stop, geometry?: ReplayGeometryResult) {
  stop.throwIfAborted();
  const owned = ownReplayPlan(plan);
  const point = await replayPoint(owned, source, stop, undefined, geometry);
  stop.throwIfAborted();
  const result = Object.freeze({ target: point.version, id: point.id, root: point.root, metadata: point.metadata, pathDigest: pathDigest(owned) });
  replayPlans.set(result, { plan: owned, source });
  return result;
}

export async function readLayer(version: number, y: number, source: ReplaySource, stop: Stop): Promise<readonly SceneBlock[]> {
  stop.throwIfAborted();
  const plan = source.plan(version);
  if (plan.target !== version) throw new RangeError("Replay plan does not target the requested layer version");
  if (!isInteger(y)) return [];
  const point = await replayPoint(plan, source, stop, Math.floor(y / 16));
  return layerBlocks(point.root, y, stop);
}

export function layerBlocks(root: ScenePageRoot, y: number, stop?: Stop) {
  const blocks: SceneBlock[] = [];
  root.forEachInLayer(y, block => { stop?.throwIfAborted(); blocks.push(block); });
  stop?.throwIfAborted();
  return sortedBlocks(blocks);
}

export function assertHistoryVersion(version: number, latest: number): void {
  if (!isInteger(version) || version < 0 || version > latest) throw new RangeError("Version is outside the retained scene history");
}

export function* historyPath(from: number, target: number, stepAt: (version: number) => HistoryStep) {
  if (from < target) {
    for (let at = from + 1; at <= target; at++) yield stepAt(at);
  } else {
    for (let at = from; at > target; at--) yield stepAt(at);
  }
}

export function followHistory(start: HistoryPoint, target: number, stepAt: (version: number) => HistoryStep, layerPage?: number) {
  const forward = start.version < target;
  let point = layerPage === undefined ? start : { ...start, root: start.root.pageBand(layerPage) };
  for (const step of historyPath(start.version, target, stepAt)) {
    checkStep(step, step.id, forward ? point.version + 1 : point.version, point.id, forward);
    point = advance(point, step, forward, undefined, layerPage);
  }
  return point;
}

/** Normalizes a replayed target to share all unaffected pages with the live root. */
export function prepareRootMove(from: HistoryPoint, head: SceneHead, target: HistoryPoint, steps: Iterable<HistoryStep>,
  stop?: Stop): { head: SceneHead; point: HistoryPoint; pages: readonly PageReplacement[] } {
  const keys = new Set<ScenePageKey>();
  for (const step of steps) {
    stop?.throwIfAborted();
    for (const { key } of step.pages) keys.add(key);
  }
  const pages: PageReplacement[] = [];
  for (const key of keys) {
    stop?.throwIfAborted();
    const before = from.root.page(key) ?? null, after = target.root.page(key) ?? null;
    if (!sameHistoryPage(before, after, stop)) pages.push({ key, before, after });
  }
  const to = nextHistoryHead(head, target.version, head.latestVersion, pages.length > 0);
  const root = from.root.withPages(pages, historyToken(from.root.token.projectId, to), stop);
  return { head: to, point: { ...target, root }, pages };
}

export function captureHistoryRoot(root: ScenePageRoot, token: SceneQueryRevision) {
  if (root.token.cursor !== token.cursor || root.token.blockRevision !== token.blockRevision) {
    throw new RangeError("Scene capture token does not match the current history");
  }
  // History's private lineage ID and the Studio project ID belong to different namespaces.
  return root.token.projectId === token.projectId ? root.withToken(token) : root.withPages([], token);
}

const noStop: Stop = { throwIfAborted() {} };

export function pointFromReplay(result: ReplayResult, target: number, versionId: ReplaySource["versionId"], stop = noStop): HistoryPoint {
  const record = replayPlans.get(result);
  if (!record) throw new RangeError("Replay result was not prepared by Core");
  const { plan } = record;
  const { targetId } = checkPlan(plan, versionId, stop);
  if (result.target !== target || plan.target !== target || result.id !== targetId || result.root.token.cursor !== target ||
      result.pathDigest !== pathDigest(plan)) throw new RangeError("Replay result targets a different history version");
  return { id: result.id, version: target, root: result.root, metadata: result.metadata };
}

export function pointFromColdReplay(result: ReplayResult, plan: ColdMovePlan, source: ReplaySource,
  targetId: string, lineage: string, stop: Stop): HistoryPoint {
  stop.throwIfAborted();
  if (replayPlans.get(result)?.source !== source || result.id !== targetId || result.root.token.projectId !== lineage ||
      result.pathDigest !== pathDigest(plan)) throw new RangeError("Replay result does not match the bound cold history request");
  return pointFromReplay(result, plan.target, source.versionId.bind(source), stop);
}

class HotHistory {
  readonly #points = new Map<number, HistoryPoint>();
  readonly #touched = new Map<ScenePageKey, number>();
  #upperBytes = 0;

  get size() { return this.#points.size; }
  peek(version: number) { return this.#points.get(version); }
  values() { return this.#points.values(); }

  get(version: number) {
    const hit = this.#points.get(version);
    if (hit) {
      this.#points.delete(version);
      this.#points.set(version, hit);
    }
    return hit;
  }

  truncate(version: number) {
    for (const at of this.#points.keys()) if (at > version) this.#points.delete(at);
  }

  remember(base: ScenePageRoot, previous: HistoryPoint, current: HistoryPoint, keys: Iterable<ScenePageKey>) {
    this.#points.delete(current.version);
    if (previous.version && previous.id !== current.id) {
      this.#points.delete(previous.version);
      this.#points.set(previous.version, previous);
    }
    for (const key of keys) {
      this.#touched.delete(key);
      this.#touched.set(key, current.root.token.confirmedRevision);
      const page = previous.root.page(key);
      if (page && page !== base.page(key) && page !== current.root.page(key)) this.#upperBytes += historyPageBytes(page);
    }
    while (this.#points.size > HOT_HISTORY_STEPS) this.#evict();
    if (this.#upperBytes > HOT_HISTORY_BYTES) {
      while (this.#exactBytes(base, current.root) > HOT_HISTORY_BYTES) this.#evict();
    }
    this.#pruneKeys();
  }

  #evict() { this.#points.delete(this.#points.keys().next().value!); }

  #exactBytes(base: ScenePageRoot, current: ScenePageRoot) {
    const seen = new Set<ReadonlyScenePage>();
    let bytes = 0;
    this.#pruneKeys();
    for (const key of this.#touched.keys()) {
      const initial = base.page(key), live = current.page(key);
      for (const point of this.#points.values()) {
        const page = point.root.page(key);
        if (!page || seen.has(page) || page === initial || page === live) continue;
        seen.add(page);
        bytes += historyPageBytes(page);
      }
    }
    return this.#upperBytes = bytes;
  }

  #pruneKeys() {
    let oldest = Infinity;
    for (const { root } of this.#points.values()) oldest = Math.min(oldest, root.token.confirmedRevision);
    for (const [key, changed] of this.#touched) {
      if (changed > oldest) break;
      this.#touched.delete(key);
    }
  }
}

type Checkpoint = HistoryPoint & { readonly bytes: number; readonly totalBytes: number };

export class HistoryCapacityError extends RangeError {
  constructor() { super("Retained scene history has insufficient space for the next step and checkpoint. Save a separate branch."); }
}

/** Retains only IDs, reversible steps, checkpoints and the bounded hot LRU. */
export class HistoryStore {
  readonly #steps: HistoryStep[] = [];
  readonly #stepIds = new Map<string, HistoryStep>();
  readonly #checkpoints: Checkpoint[] = [];
  readonly #checkpointIds = new Map<string, Checkpoint>();
  readonly #stepBytes: number[] = [0];
  readonly #pageIntroductions = new WeakMap<ReadonlyScenePage, { id: string; version: number }>();
  readonly #hot = new HotHistory();
  readonly base: HistoryPoint;
  readonly #maxBytes: number;

  constructor(base: HistoryPoint, maxBytes = Infinity) {
    if (maxBytes !== Infinity && (!isInteger(maxBytes) || maxBytes < 0)) throw new RangeError("Invalid retained history budget");
    this.base = Object.freeze(base);
    this.#maxBytes = maxBytes;
    this.#addCheckpoint(base, 0, 0);
  }

  get latest() { return this.#steps.length; }
  get hotCount() { return this.#hot.size; }
  get checkpointCount() { return this.#checkpoints.length; }
  get retainedBytes() { return this.#stepBytes[this.latest] + this.#checkpoints.at(-1)!.totalBytes; }
  stepAt = (version: number) => this.#steps[version - 1];
  versionId = (version: number): string | undefined => version === 0 ? this.base.id : this.stepAt(version)?.id;

  measureStep(parent: HistoryPoint): StepMeter {
    const checkpoint = this.#checkpoints[this.#checkpointAtOrBefore(Math.min(parent.version, this.latest))];
    const reachable = parent.id === this.versionId(parent.version);
    return {
      entity: bytes => 32 + bytes.byteLength,
      page: page => {
        const key = scenePageKey(page);
        if (this.base.root.page(key) === page || reachable && checkpoint.root.page(key) === page) return 0;
        const introduced = this.#pageIntroductions.get(page);
        if (reachable && introduced && introduced.version <= parent.version && this.versionId(introduced.version) === introduced.id) return 0;
        return historyPageBytes(page);
      },
    };
  }

  #checkpointAtOrBefore(version: number) {
    let low = 0, high = this.#checkpoints.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (this.#checkpoints[mid].version <= version) low = mid + 1;
      else high = mid;
    }
    return low - 1;
  }

  #nearestCheckpoint(version: number) {
    const index = this.#checkpointAtOrBefore(version);
    const left = this.#checkpoints[index], right = this.#checkpoints[index + 1];
    return right && right.version - version < version - left.version ? right : left;
  }

  #addCheckpoint(point: HistoryPoint, bytes: number, previousBytes: number) {
    const checkpoint = Object.freeze({ ...point, bytes, totalBytes: previousBytes + bytes });
    this.#checkpoints.push(checkpoint);
    this.#checkpointIds.set(point.id, checkpoint);
  }

  append(previous: HistoryPoint, next: HistoryPoint, step: HistoryStep) {
    const cursor = previous.version;
    if (this.versionId(cursor) !== previous.id || step.parentId !== previous.id || step.id !== next.id ||
        step.version !== cursor + 1 || this.#stepIds.has(step.id)) throw new RangeError("History append does not match the retained branch");
    const lastCheckpoint = this.#checkpoints[this.#checkpointAtOrBefore(cursor)];
    const bytes = this.#stepBytes[cursor] + step.bytes;
    const checkpoint = next.version - lastCheckpoint.version >= CHECKPOINT_HISTORY_STEPS ||
      bytes - this.#stepBytes[lastCheckpoint.version] >= CHECKPOINT_HISTORY_BYTES;
    const addedCheckpointBytes = checkpoint ? step.checkpointBytes : 0;
    if (bytes + lastCheckpoint.totalBytes + addedCheckpointBytes > this.#maxBytes) throw new HistoryCapacityError();

    while (this.latest > cursor) this.#stepIds.delete(this.#steps.pop()!.id);
    this.#stepBytes.length = cursor + 1;
    while (this.#checkpoints.at(-1)!.version > cursor) this.#checkpointIds.delete(this.#checkpoints.pop()!.id);
    this.#hot.truncate(cursor);
    this.#steps.push(step);
    this.#stepIds.set(step.id, step);
    for (const page of step.pages) if (page.kind === "dense") {
      for (const ref of [page.before, page.after]) if (ref) {
        const previous = this.#pageIntroductions.get(ref);
        if (!previous || this.versionId(previous.version) !== previous.id) {
          this.#pageIntroductions.set(ref, { id: next.id, version: next.version });
        }
      }
    }
    this.#stepBytes.push(bytes);
    if (checkpoint) this.#addCheckpoint(next, addedCheckpointBytes, lastCheckpoint.totalBytes);
    this.#hot.remember(this.base.root, previous, next, next.root.changedPageKeys());
  }

  checkDraftAppend(step: HistoryStep, stepAt: (version: number) => HistoryStep) {
    if (this.#maxBytes === Infinity) return;
    const pending: HistoryStep[] = [step];
    let cursor = step.version - 1;
    for (; cursor > 0; cursor--) {
      const previous = stepAt(cursor);
      if (previous.id === this.versionId(cursor)) break;
      pending.push(previous);
    }
    const checkpoint = this.#checkpoints[this.#checkpointAtOrBefore(cursor)];
    let bytes = this.#stepBytes[cursor], totalCheckpoints = checkpoint.totalBytes;
    let lastVersion = checkpoint.version, lastBytes = this.#stepBytes[lastVersion];
    for (let i = pending.length - 1; i >= 0; i--) {
      const next = pending[i];
      bytes += next.bytes;
      if (next.version - lastVersion >= CHECKPOINT_HISTORY_STEPS || bytes - lastBytes >= CHECKPOINT_HISTORY_BYTES) {
        totalCheckpoints += next.checkpointBytes;
        lastVersion = next.version;
        lastBytes = bytes;
      }
    }
    if (bytes + totalCheckpoints > this.#maxBytes) throw new HistoryCapacityError();
  }

  rememberMove(previous: HistoryPoint, next: HistoryPoint, pages: readonly PageReplacement[]) {
    this.#hot.remember(this.base.root, previous, next, pages.map(page => page.key));
  }

  plan(version: number, current: HistoryPoint): MovePlan {
    assertHistoryVersion(version, this.latest);
    if (version === current.version) return moveSame;
    const id = this.versionId(version)!;
    const hit = this.#hot.get(version) ?? this.#checkpointIds.get(id);
    return hit ? Object.freeze({ kind: "hot", root: hit.root, target: version }) : this.coldPlan(version);
  }

  coldPlan = (version: number): ColdMovePlan => {
    assertHistoryVersion(version, this.latest);
    const checkpoint = this.#nearestCheckpoint(version);
    const path = Array.from(historyPath(checkpoint.version, version, this.stepAt), step => step.id);
    return Object.freeze({ kind: "cold", target: version, checkpoint: checkpoint.id,
      direction: checkpoint.version <= version ? 1 : -1, path: Object.freeze(path) });
  };

  resolve(version: number, current: HistoryPoint, layerPage?: number) {
    const hot = layerPage === undefined ? this.#hot.get(version) : this.#hot.peek(version);
    let start = hot ?? this.#nearestCheckpoint(version);
    for (const candidate of [current, ...this.#hot.values()]) {
      if (Math.abs(candidate.version - version) < Math.abs(start.version - version)) start = candidate;
    }
    return followHistory(start, version, this.stepAt, layerPage);
  }

  source(): ReplaySource {
    return Object.freeze({ plan: this.coldPlan, versionId: this.versionId,
      readCheckpoint: async (id: string, stop: Stop) => { stop.throwIfAborted(); return this.#checkpointIds.get(id); },
      readStep: async (id: string, stop: Stop) => { stop.throwIfAborted(); return this.#stepIds.get(id); },
    });
  }
}

/** Cloneable page frames for the replay Worker. A frame carries at most one bounded payload. */
export type ReplayPageFrame =
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "page"; key: ScenePageKey; count: number; states: Uint8Array | Uint16Array; paletteSize: number }>
  | Readonly<{ kind: "state"; id: number; text: string; last: boolean }>
  | Readonly<{ kind: "entity"; index: number; bytes: Uint8Array; last: boolean }>
  | Readonly<{ kind: "endPage" }>;

const defaultTransferBytes = 4 * 1024 * 1024;

export function* transferReplayPage(page: ReadonlyScenePage | null, stop: Stop, maxBytes = defaultTransferBytes): Iterable<ReplayPageFrame> {
  stop.throwIfAborted();
  if (!isInteger(maxBytes) || maxBytes < 16 * 1024) throw new RangeError("Invalid replay transfer frame budget");
  if (!page) {
    yield { kind: "empty" };
    return;
  }
  const snapshot = page.exportSnapshot();
  yield { kind: "page", key: scenePageKey(page), count: snapshot.nonEmptyCount, states: snapshot.stateIds, paletteSize: snapshot.palette.length };
  const textLimit = Math.floor((maxBytes - 256) / 2), entityLimit = maxBytes - 256;
  for (let i = 0; i < snapshot.palette.length; i++) {
    const state = snapshot.palette[i];
    for (let start = 0; start < state.length; start += textLimit) {
      stop.throwIfAborted();
      yield { kind: "state", id: i + 1, text: state.slice(start, start + textLimit), last: start + textLimit >= state.length };
    }
  }
  for (const { index, bytes } of snapshot.entities ?? []) {
    for (let start = 0; start < bytes.length || start === 0; start += entityLimit) {
      stop.throwIfAborted();
      yield { kind: "entity", index, bytes: bytes.slice(start, start + entityLimit), last: start + entityLimit >= bytes.length };
    }
  }
  stop.throwIfAborted();
  yield { kind: "endPage" };
}

/** The transport may feed frames one at a time. The reader owns at most one assembled page. */
export class ReplayPageReader {
  #header?: Extract<ReplayPageFrame, { kind: "page" }>;
  #palette: string[] = [];
  #state: string[] = [];
  #entities = new Map<number, Uint8Array>();
  #pendingIndex?: number;
  #entityChunks: Uint8Array[] = [];
  #done = false;

  push(frame: ReplayPageFrame): ScenePageSnapshot | null | undefined {
    if (this.#done) throw new RangeError("Replay page has already ended");
    if (frame.kind === "empty" && !this.#header) {
      this.#done = true;
      return null;
    }
    if (frame.kind === "page" && !this.#header) {
      if (!(frame.states instanceof Uint8Array || frame.states instanceof Uint16Array) ||
          frame.states.length !== SCENE_PAGE_VOLUME || !isInteger(frame.count) || frame.count < 1 || frame.count > SCENE_PAGE_VOLUME ||
          !isInteger(frame.paletteSize) ||
          frame.paletteSize < 1 || frame.paletteSize > SCENE_PAGE_VOLUME) throw new RangeError("Invalid replay page header");
      this.#header = { ...frame, states: frame.states.slice() };
      return;
    }
    if (!this.#header) throw new RangeError("Missing replay page header");
    if (frame.kind === "state") {
      if (this.#entities.size || this.#pendingIndex !== undefined || frame.id !== this.#palette.length + 1 ||
          frame.id > this.#header.paletteSize) throw new RangeError("Invalid replay state fragment");
      this.#state.push(frame.text);
      if (frame.last) {
        this.#palette.push(this.#state.join(""));
        this.#state = [];
      }
      return;
    }
    if (frame.kind === "entity") {
      this.#readEntity(frame);
      return;
    }
    if (frame.kind !== "endPage" || this.#palette.length !== this.#header.paletteSize || this.#pendingIndex !== undefined) {
      throw new RangeError("Incomplete replay page");
    }
    this.#done = true;
    const { key, states, count } = this.#header;
    return { ...scenePageCoordsFromKey(key), nonEmptyCount: count, stateIds: states, palette: this.#palette,
      entities: Array.from(this.#entities, ([index, bytes]) => ({ index, bytes })) };
  }

  #readEntity(frame: Extract<ReplayPageFrame, { kind: "entity" }>) {
    const { index, bytes, last } = frame;
    if (this.#palette.length !== this.#header!.paletteSize || !isInteger(index) || index < 0 || index >= SCENE_PAGE_VOLUME ||
        this.#entities.has(index) || this.#pendingIndex !== undefined && this.#pendingIndex !== index ||
        !(bytes instanceof Uint8Array) || !last && bytes.length === 0) throw new RangeError("Invalid replay entity fragment");
    this.#pendingIndex = index;
    this.#entityChunks.push(bytes.slice());
    if (!last) return;
    const combined = new Uint8Array(this.#entityChunks.reduce((total, part) => total + part.length, 0));
    let offset = 0;
    for (const part of this.#entityChunks) {
      combined.set(part, offset);
      offset += part.length;
    }
    this.#entities.set(index, combined);
    this.#pendingIndex = undefined;
    this.#entityChunks = [];
  }
}

/** A sparse update transfers only the changed cells in its before and after snapshots. */
export type ReplayGeometryFrame =
  | Readonly<{ kind: "checkpoint"; id: string; version: number; token: SceneQueryRevision }>
  | Readonly<{ kind: "step"; id: string; parentId: string; version: number }>
  | Readonly<{ kind: "change"; key: ScenePageKey; localIndices?: Uint16Array }>
  | ReplayPageFrame
  | Readonly<{ kind: "done"; target: number; id: string; pathDigest: string; layer?: number }>;

export interface ReplayGeometryResult {
  readonly target: number;
  readonly id: string;
  readonly root: ScenePageRoot;
  readonly pathDigest: string;
  readonly layer?: number;
}

function sparseTransferPage(page: Extract<HistoryStep["pages"][number], { kind: "sparse" }>, side: "before" | "after",
  token: SceneQueryRevision, stop: Stop) {
  const coords = scenePageCoordsFromKey(page.key);
  const root = ScenePageRoot.from({ forEachBlock(visit) {
    for (const cell of page.cells) {
      const id = cell[side];
      if (!id) continue;
      const entity = (side === "before" ? cell.beforeEntity : cell.afterEntity)?.copy();
      visit({ ...scenePagePosition(coords, cell.index), state: page.dictionary[id - 1], entity });
    }
  } }, token, stop);
  return root.page(page.key) ?? null;
}

export async function* transferReplayGeometry(plan: ColdMovePlan, source: ReplaySource, stop: Stop,
  options: { maxFrameBytes?: number; layer?: number } = {}): AsyncIterable<ReplayGeometryFrame> {
  stop.throwIfAborted();
  const { targetId, start } = checkPlan(plan, source.versionId.bind(source), stop);
  const checkpoint = await source.readCheckpoint(plan.checkpoint, stop);
  stop.throwIfAborted();
  if (!checkpoint || checkpoint.id !== plan.checkpoint || checkpoint.version !== start ||
      checkpoint.root.token.cursor !== start) throw new RangeError("Replay checkpoint mismatch");
  const token = checkpoint.root.token;
  const py = options.layer === undefined ? undefined : Math.floor(options.layer / 16);
  const root = py === undefined ? checkpoint.root : checkpoint.root.pageBand(py, stop);
  yield { kind: "checkpoint", id: checkpoint.id, version: start, token };
  for (const key of root.pageKeys()) yield* transferReplayPage(root.page(key)!, stop, options.maxFrameBytes);
  let id = checkpoint.id, version = start;
  for (const nextId of plan.path) {
    const at = plan.direction > 0 ? version + 1 : version;
    const step = await source.readStep(nextId, stop);
    stop.throwIfAborted();
    const checked = checkStep(step, nextId, at, id, plan.direction > 0);
    if (checked.parentId !== source.versionId(at - 1)) throw new RangeError("Replay parent is outside the retained branch");
    yield { kind: "step", id: checked.id, parentId: checked.parentId, version: at };
    for (const page of checked.pages) {
      if (py !== undefined && scenePageCoordsFromKey(page.key).py !== py) continue;
      yield { kind: "change", key: page.key, ...(page.kind === "sparse" && { localIndices: Uint16Array.from(page.cells, cell => cell.index) }) };
      for (const side of ["before", "after"] as const) {
        const view = page.kind === "dense" ? page[side] : sparseTransferPage(page, side, token, stop);
        yield* transferReplayPage(view, stop, options.maxFrameBytes);
      }
    }
    id = plan.direction > 0 ? checked.id : checked.parentId;
    version += plan.direction;
  }
  checkPlan(plan, source.versionId.bind(source), stop);
  if (id !== targetId || version !== plan.target) throw new RangeError("Replay transfer target mismatch");
  yield { kind: "done", target: version, id, pathDigest: pathDigest(plan), layer: options.layer };
}

type ReplayChange = Extract<ReplayGeometryFrame, { kind: "change" }>;

function viewFromTransfer(snapshot: ScenePageSnapshot | null, key: ScenePageKey, token: SceneQueryRevision, stop: Stop) {
  if (!snapshot) return null;
  if (scenePageKey(snapshot) !== key) throw new RangeError("Replay transfer page key mismatch");
  return ScenePageRoot.fromPages([snapshot], token, stop).page(key)!;
}

function applyTransferChange(root: ScenePageRoot, change: ReplayChange, before: ScenePageSnapshot | null,
  after: ScenePageSnapshot | null, stop: Stop) {
  const { key, localIndices } = change;
  const oldPage = viewFromTransfer(before, key, root.token, stop);
  const newPage = viewFromTransfer(after, key, root.token, stop);
  const current = root.page(key) ?? null;
  if (!localIndices) {
    if (!sameHistoryPage(current, oldPage, stop)) throw new RangeError("Replay dense page before mismatch");
    return root.withPages([{ key, before: current, after: newPage }], root.token, stop);
  }
  let last = -1;
  const coords = scenePageCoordsFromKey(key);
  const changes = function* () {
    for (const index of localIndices) {
      if (index <= last || index >= SCENE_PAGE_VOLUME) throw new RangeError("Invalid replay sparse indices");
      last = index;
      if (!sameBlock(current?.blockAt(index), oldPage?.blockAt(index))) throw new RangeError("Replay sparse cell before mismatch");
      yield newPage?.blockAt(index) ?? { ...scenePagePosition(coords, index), state: AIR };
    }
  };
  const replacement = root.rewritePage(key, changes(), stop);
  return root.withPages([{ key, before: current, after: replacement }], root.token, stop);
}

/** Runs the cloneable geometry stream in a Worker and validates its path and before values. */
export async function replayTransferredGeometry(plan: ColdMovePlan, frames: AsyncIterable<ReplayGeometryFrame>,
  stop: Stop): Promise<ReplayGeometryResult> {
  stop.throwIfAborted();
  const from = planStart(plan);
  const cursor = frames[Symbol.asyncIterator]();
  const next = async () => {
    const row = await cursor.next();
    stop.throwIfAborted();
    if (row.done) throw new RangeError("Truncated replay transfer");
    return row.value;
  };
  const page = async (first?: ReplayGeometryFrame) => {
    const decoder = new ReplayPageReader();
    let frame = first ?? await next();
    for (;;) {
      if (frame.kind === "checkpoint" || frame.kind === "step" || frame.kind === "change" || frame.kind === "done") {
        throw new RangeError("Truncated replay page");
      }
      const decoded = decoder.push(frame);
      if (decoded !== undefined) return decoded;
      frame = await next();
    }
  };
  try {
    const start = await next();
    if (start.kind !== "checkpoint" || start.id !== plan.checkpoint || start.version !== from || start.token.cursor !== from) {
      throw new RangeError("Replay transfer checkpoint mismatch");
    }
    let root = ScenePageRoot.fromPages([], start.token, stop), id = start.id, version = start.version;
    let frame = await next();
    while (frame.kind === "page") {
      const key = frame.key;
      const snapshot = await page(frame);
      if (root.page(key)) throw new RangeError("Duplicate replay checkpoint page");
      root = root.withPages([{ key, before: null, after: viewFromTransfer(snapshot, key, start.token, stop) }], start.token, stop);
      frame = await next();
    }
    const forward = plan.direction > 0;
    for (const stepId of plan.path) {
      const at = forward ? version + 1 : version;
      if (frame.kind !== "step") throw new RangeError("Replay transfer step missing");
      const header = checkStep(frame, stepId, at, id, forward);
      id = forward ? header.id : header.parentId;
      version += plan.direction;
      const seen = new Set<ScenePageKey>();
      frame = await next();
      while (frame.kind === "change") {
        if (seen.has(frame.key)) throw new RangeError("Duplicate replay step page");
        seen.add(frame.key);
        const before = await page(), after = await page();
        root = applyTransferChange(root, frame, forward ? before : after, forward ? after : before, stop);
        frame = await next();
      }
    }
    if (frame.kind !== "done" || frame.id !== id || frame.target !== version || version !== plan.target || frame.pathDigest !== pathDigest(plan)) {
      throw new RangeError("Replay transfer target mismatch");
    }
    if (!(await cursor.next()).done) throw new RangeError("Unexpected replay transfer tail");
    stop.throwIfAborted();
    return Object.freeze({ target: version, id, root: root.withPages([], { ...start.token, cursor: version }, stop),
      pathDigest: frame.pathDigest, layer: frame.layer });
  } finally {
    await cursor.return?.();
  }
}
