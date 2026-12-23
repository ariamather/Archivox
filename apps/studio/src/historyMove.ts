import {
  ReplayPageReader, SceneHistory, SceneOverlay, ScenePageRoot, readLayer, replay, replayWithGeometry, transferReplayGeometry,
  type ColdHistoryEndpoint, type ColdHistoryHead, type ColdMovePlan, type PreparedHistoryMove, type ReplayGeometryFrame,
  type ReplayGeometryResult, type ReplayPageFrame, type ReplaySource, type SceneBlock, type ScenePatch, type SceneQueryRevision,
} from "../../../packages/core/src/index.ts";
import { layerBlocks } from "../../../packages/core/src/historyReplay.ts";
import { awaitWithDeadline } from "./abortDeadline.ts";
import {
  prepareProjectRecordReplay, readProjectRecordScene, type ProjectPathPoint, type ProjectRecordReader, type ProjectHead,
} from "./projectStore/records.ts";

type Checkpoint = Extract<ReplayGeometryFrame, { kind: "checkpoint" }>;
type Target = Omit<Extract<ReplayGeometryFrame, { kind: "done" }>, "kind">;
type ResultHeader = Target & { token: SceneQueryRevision; blockCount: number };

type Request =
  | { kind: "start"; plan: ColdMovePlan }
  | { kind: "input"; frame?: ReplayGeometryFrame }
  | { kind: "pull" };
type Reply =
  | { kind: "input" }
  | { kind: "result"; result: ResultHeader }
  | { kind: "page"; frame: ReplayPageFrame }
  | { kind: "end" }
  | { kind: "error"; message: string };
type Envelope<T> = T & { id: string; sequence: number };
export type ReplayRequest = Envelope<Request>;
export type ReplayReply = Envelope<Reply>;

export function replayFrameTransfers(frame?: ReplayGeometryFrame): Transferable[] {
  switch (frame?.kind) {
    case "page": return [frame.states.buffer];
    case "entity": return [frame.bytes.buffer];
    case "change": return frame.localIndices ? [frame.localIndices.buffer] : [];
    default: return [];
  }
}

class ReplayWorker {
  readonly #worker = new Worker(new URL("./historyReplay.worker.ts", import.meta.url), { type: "module" });
  readonly #id = crypto.randomUUID();
  #sequence = 0;
  #closed = false;

  ask(request: Request, signal: AbortSignal, transfers?: Transferable[]): Promise<ReplayReply> {
    signal.throwIfAborted();
    const sequence = this.#sequence++;
    return new Promise((resolve, reject) => {
      const finish = (error?: Error, reply?: ReplayReply) => {
        signal.removeEventListener("abort", abort);
        this.#worker.onmessage = this.#worker.onerror = this.#worker.onmessageerror = null;
        if (reply) resolve(reply);
        else reject(error);
      };
      const abort = () => finish(signal.reason);
      this.#worker.onmessage = ({ data }: MessageEvent<ReplayReply>) => {
        if (!data || data.id !== this.#id || data.sequence !== sequence) return finish(new Error("Stale history Worker reply"));
        if (data.kind === "error") return finish(new Error(data.message));
        finish(undefined, data);
      };
      this.#worker.onerror = event => finish(new Error(event.message || "History Worker failed"));
      this.#worker.onmessageerror = () => finish(new Error("Invalid history Worker reply"));
      signal.addEventListener("abort", abort, { once: true });
      try {
        this.#worker.postMessage({ ...request, id: this.#id, sequence }, transfers ?? []);
      } catch (error) {
        finish(error as Error);
      }
    });
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#worker.terminate();
  }
}

function checkResult(result: ResultHeader, checkpoint: Checkpoint | undefined, target: Target | undefined, plan: ColdMovePlan,
  layer: number | undefined) {
  if (!checkpoint || !target || !result || target.target !== plan.target || result.target !== target.target ||
      result.id !== target.id || result.pathDigest !== target.pathDigest || result.layer !== layer || target.layer !== layer ||
      !result.token || !Object.entries(checkpoint.token).every(([key, value]) =>
        result.token[key as keyof SceneQueryRevision] === (key === "cursor" ? plan.target : value)) ||
      !Number.isSafeInteger(result.blockCount) || result.blockCount < 0) throw new RangeError("History Worker target mismatch");
}

async function receiveGeometry(worker: ReplayWorker, result: ResultHeader, signal: AbortSignal): Promise<ReplayGeometryResult> {
  const { token, target, id, pathDigest, layer, blockCount } = result;
  let root = ScenePageRoot.fromPages([], token), reader = new ReplayPageReader(), reading = false;
  for (;;) {
    const reply = await worker.ask({ kind: "pull" }, signal);
    if (reply.kind === "end") break;
    if (reply.kind !== "page") throw new RangeError("Invalid history Worker page reply");
    reading = true;
    const snapshot = reader.push(reply.frame);
    if (snapshot === undefined) continue;
    if (!snapshot || layer !== undefined && snapshot.py !== Math.floor(layer / 16)) throw new RangeError("Invalid history Worker page");
    const page = ScenePageRoot.fromPages([snapshot], token, signal);
    const key = page.pageKeys().next().value!;
    root = root.withPages([{ key, before: null, after: page.page(key)! }], token, signal);
    reader = new ReplayPageReader();
    reading = false;
  }
  if (reading || root.blockCount !== blockCount) throw new RangeError("Incomplete history Worker geometry");
  return { target, id, pathDigest, layer, root };
}

async function workerGeometry(plan: ColdMovePlan, source: ReplaySource, signal: AbortSignal, layer?: number) {
  signal.throwIfAborted();
  const worker = new ReplayWorker();
  const abort = () => worker.close();
  signal.addEventListener("abort", abort, { once: true });
  const frames = transferReplayGeometry(plan, source, signal, { layer })[Symbol.asyncIterator]();
  let checkpoint: Checkpoint | undefined, target: Target | undefined;
  try {
    let reply = await worker.ask({ kind: "start", plan }, signal);
    for await (const frame of { [Symbol.asyncIterator]: () => frames }) {
      if (reply.kind !== "input") throw new RangeError("History Worker stopped reading early");
      if (frame.kind === "checkpoint") checkpoint = frame;
      if (frame.kind === "done") target = frame;
      reply = await worker.ask({ kind: "input", frame }, signal, replayFrameTransfers(frame));
    }
    if (reply.kind !== "input") throw new RangeError("History Worker input acknowledgement missing");
    reply = await worker.ask({ kind: "input" }, signal);
    if (reply.kind !== "result") throw new RangeError("History Worker result missing");
    checkResult(reply.result, checkpoint, target, plan, layer);
    if (source.versionId(plan.target) !== reply.result.id) throw new RangeError("History Worker target is no longer retained");
    return await receiveGeometry(worker, reply.result, signal);
  } finally {
    signal.removeEventListener("abort", abort);
    worker.close();
  }
}

type MoveBinding = { history: SceneHistory; input: PreparedHistoryMove; overlay: SceneOverlay };
const moveInputs = new WeakMap<ScenePatch, MoveBinding>();

/** Keeps the checked target root available to the live queue and receipt adopter. */
export function preparedHistoryDraft(patch: ScenePatch, history: SceneHistory) {
  const binding = moveInputs.get(patch);
  if (binding?.history === history) return binding;
}

async function prepareMoveInput(history: SceneHistory, target: number, source: ReplaySource, signal: AbortSignal) {
  const plan = history.planMove(target), revision = history.revision;
  if (plan.kind !== "cold" || typeof Worker === "undefined") return history.prepareMove(target, source, signal);
  const geometry = await workerGeometry(plan, source, signal);
  const result = await replayWithGeometry(plan, source, geometry, signal);
  return history.prepareReplayMove(result, revision, signal);
}

function stageHistoryMove(history: SceneHistory, target: number, input: PreparedHistoryMove) {
  const overlay = new SceneOverlay(history);
  const patch = overlay.stageMove(target, input)!;
  moveInputs.set(patch, { history, input, overlay });
  return patch;
}

/** Prepares a detached draft for in-memory histories. The write queue publishes it. */
export async function prepareHistoryMove(history: SceneHistory, target: number, source: ReplaySource,
  signal: AbortSignal): Promise<ScenePatch | undefined> {
  signal.throwIfAborted();
  const input = await awaitWithDeadline(prepareMoveInput(history, target, source, signal), signal);
  if (input) return stageHistoryMove(history, target, input);
}

export function bindColdHistoryHead(head: ProjectHead): ColdHistoryHead {
  const { id, generation, lineage, baseId, headEditId, latestEditId, root, cursor, latestVersion, revision, blockRevision, refs } = head;
  return Object.freeze({ id, generation, lineage, baseId, headEditId, latestEditId, root, cursor, latestVersion, revision, blockRevision,
    cursorPath: refs.cursorNode?.hash ?? null, tipPath: refs.tip?.hash ?? null });
}

/** Hydrates the selected point and retains the branch identities for lazy replay. The caller owns the pin. */
export async function hydrateProjectRecordHistory(reader: ProjectRecordReader, signal?: AbortSignal): Promise<SceneHistory> {
  return (await hydrateProjectRecordScene(reader, signal)).history;
}

export async function hydrateProjectRecordScene(reader: ProjectRecordReader, signal?: AbortSignal) {
  const { point, head, origin } = await awaitWithDeadline(readProjectRecordScene(reader, signal), signal);
  const history = SceneHistory.fromHistoryPoint(point, head, bindColdHistoryHead(reader.head), () => crypto.randomUUID());
  return { history, worldOrigin: origin };
}

function coldEndpoint({ token, root }: ProjectPathPoint, baseId: string): ColdHistoryEndpoint {
  return { version: token.position, id: token.editId ?? baseId, root: root.hash, path: token.path?.hash ?? null };
}

async function bindColdReplay(target: number, reader: ProjectRecordReader, signal: AbortSignal) {
  const source = await awaitWithDeadline(prepareProjectRecordReplay(reader, target, signal), signal);
  const head = bindColdHistoryHead(source.head);
  const { from, to } = source.move;
  const binding = { head, from: coldEndpoint(from, head.baseId), to: coldEndpoint(to, head.baseId) };
  return { source, binding };
}

async function replayGeometryAndMetadata(plan: ColdMovePlan, source: ReplaySource, signal: AbortSignal) {
  if (typeof Worker === "undefined") return replay(plan, source, signal);
  const geometry = await workerGeometry(plan, source, signal);
  return replayWithGeometry(plan, source, geometry, signal);
}

/** Prepares a cold draft from a live pin. Keep it through the caller's command and publication checks. */
export async function prepareColdHistoryMove(history: SceneHistory, target: number, reader: ProjectRecordReader, signal: AbortSignal) {
  const { source, binding } = await bindColdReplay(target, reader, signal);
  const pending = history.prepareColdMove(binding, source, signal);
  if (!pending) return;
  const { plan } = pending;
  const result = await awaitWithDeadline(replayGeometryAndMetadata(plan, source, signal), signal);
  const ordered = plan.direction < 0 ? await awaitWithDeadline(source.readTargetMetadata(signal), signal) : undefined;
  const title = await awaitWithDeadline(source.readDisplayTitle(signal), signal);
  await awaitWithDeadline(reader.renew(signal), signal);
  const patch = stageHistoryMove(history, target, pending.finish(result, ordered));
  if (patch.kind !== "move" || (patch.to.blockRevision !== patch.from.blockRevision) !== source.move.blocksChanged) {
    throw new RangeError("Cold history replay disagrees with the stored root transition");
  }
  return Object.freeze({ patch, title, move: source.move, expected: source.expected });
}

function selectedHistoryLayer(history: SceneHistory, y: number, signal: AbortSignal) {
  const { blockRevision, revision, version: cursor } = history;
  return layerBlocks(history.capture({ projectId: "", cursor, blockRevision, confirmedRevision: revision,
    draftRevision: revision, confirmedGeneration: 0 }), y, signal);
}

async function replayHistoryLayer(plan: ColdMovePlan, source: ReplaySource, y: number, signal: AbortSignal) {
  if (typeof Worker === "undefined") return Array.from(await readLayer(plan.target, y, source, signal));
  const result = await workerGeometry(plan, source, signal, y);
  return layerBlocks(result.root, y, signal);
}

/** Reads a layer preview without staging a move or changing the selected root. The caller owns the pin. */
export async function previewColdHistoryLayer(history: SceneHistory, target: number, y: number, reader: ProjectRecordReader,
  signal: AbortSignal): Promise<SceneBlock[]> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(y)) return [];
  const { source, binding } = await bindColdReplay(target, reader, signal);
  const pending = history.prepareColdMove(binding, source, signal);
  if (!pending) return selectedHistoryLayer(history, y, signal);
  const blocks = await awaitWithDeadline(replayHistoryLayer(pending.plan, source, y, signal), signal);
  await awaitWithDeadline(reader.renew(signal), signal);
  // A preview has no finish call. Recheck its exact branch and generation before returning.
  history.prepareColdMove(binding, source, signal);
  return blocks;
}

export async function previewHistoryLayer(history: SceneHistory, target: number, y: number, signal: AbortSignal): Promise<SceneBlock[]> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(y)) return [];
  const plan = history.planMove(target);
  if (plan.kind === "same") return selectedHistoryLayer(history, y, signal);
  if (plan.kind === "hot") return layerBlocks(plan.root, y, signal);
  return awaitWithDeadline(replayHistoryLayer(plan, history.replaySource(), y, signal), signal);
}
