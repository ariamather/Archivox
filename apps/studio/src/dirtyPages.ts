import {
  SCENE_PAGE_SIZE, SCENE_PAGE_VOLUME, scenePageCoordsFromKey, scenePageKey, scenePageNeighbor,
  type ReadonlyScenePage, type ScenePageKey, type ScenePatchEffects,
} from "../../../packages/core/src/renderProtocol.ts";
import type { ScenePageRoot } from "../../../packages/core/src/scenePageRoot.ts";
import { sameBlock } from "../../../packages/core/src/sceneValues.ts";

export type DirtyFlushReason = "deadline" | "edit" | "undo" | "stroke" | "capture" | "full";
const faces = [["x", -1], ["x", 1], ["y", -1], ["y", 1], ["z", -1], ["z", 1]] as const;
const last = SCENE_PAGE_SIZE - 1;
const faceBits = Uint8Array.from({ length: SCENE_PAGE_VOLUME }, (_, index) => {
  const x = index & last, y = index >> 8, z = (index >> 4) & last;
  return Number(x === 0) | Number(x === last) << 1 | Number(y === 0) << 2 |
    Number(y === last) << 3 | Number(z === 0) << 4 | Number(z === last) << 5;
});

/** Bit six represents the owner. The low bits mark only faces touched by changed cells. */
function changedFaces(before?: ReadonlyScenePage, after?: ReadonlyScenePage) {
  if (before === after) return 0;
  const oldIds = before?.copyStateIds?.(), newIds = after?.copyStateIds?.();
  let bits = 0;
  for (let index = 0; index < SCENE_PAGE_VOLUME && bits !== 127; index++) {
    const relevant = 64 | faceBits[index];
    if ((bits & relevant) === relevant) continue;
    const oldId = oldIds?.[index] ?? before?.stateIdAt(index) ?? 0;
    const newId = newIds?.[index] ?? after?.stateIdAt(index) ?? 0;
    if (!oldId && !newId) continue;
    if (before?.stateForId(oldId) !== after?.stateForId(newId) ||
        !sameBlock(before?.blockAt(index), after?.blockAt(index))) bits |= relevant;
  }
  return bits;
}

function* dirtyPagesBetween(before: ScenePageRoot | undefined, after: ScenePageRoot): Iterable<ScenePageKey> {
  if (before === after) return;
  if (!before) { yield* after.pageKeys(); return; }
  for (const key of new Set([...before.pageKeys(), ...after.pageKeys()])) {
    const bits = changedFaces(before.page(key), after.page(key));
    if (!bits) continue;
    yield key;
    const coords = scenePageCoordsFromKey(key);
    for (const [bit, [axis, direction]] of faces.entries()) {
      if (bits & (1 << bit)) yield scenePageKey(scenePageNeighbor(coords, axis, direction));
    }
  }
}

/** A first-write deadline with immediate flushes for interactive and capture barriers. */
export class DirtyPages {
  readonly #onDeadline: (keys: readonly ScenePageKey[]) => void;
  readonly #pending = new Set<ScenePageKey>();
  #root?: ScenePageRoot;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(onDeadline: (keys: readonly ScenePageKey[]) => void, initialRoot?: ScenePageRoot) {
    this.#onDeadline = onDeadline;
    this.#root = initialRoot;
  }

  push(root: ScenePageRoot, effects?: ScenePatchEffects, templateDirty: Iterable<ScenePageKey> = []): void {
    if (this.#timer === undefined) this.#timer = setTimeout(() => this.#onDeadline(this.flush("deadline")), 40);
    for (const key of effects?.dirtyPages ?? dirtyPagesBetween(this.#root, root)) this.#pending.add(key);
    for (const key of templateDirty) this.#pending.add(key);
    this.#root = root;
    if (!this.#pending.size) this.flush("edit");
  }

  flush(reason: DirtyFlushReason): readonly ScenePageKey[] {
    if (reason === "full" && this.#root) for (const key of this.#root.pageKeys()) this.#pending.add(key);
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const keys = [...this.#pending];
    this.#pending.clear();
    return keys;
  }

  dispose(): void {
    this.flush("edit");
    this.#root = undefined;
  }
}
