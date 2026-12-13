import assert from "node:assert/strict";
import test from "node:test";
import { SceneHistory, SceneOverlay, SceneOverlayConflictError, exportPatchEdit, type SceneEditSnapshot } from "../src/index.ts";
import { box, workflowFixture } from "./workflow-fixture.ts";

const position = { x: 1, y: 0, z: 0 };
const stone = { ...position, state: "minecraft:stone" };
const bricks = { ...position, state: "minecraft:bricks" };
const air = { ...position, state: "minecraft:air" };
const part = { id: "house", name: "House", ...box(0, 0, 0, 2, 2, 2) };

test("no-ops and invalid batches preserve both the head and the retained redo tail", () => {
  const history = new SceneHistory([stone]);
  history.apply([bricks]);
  history.undo();
  const overlay = new SceneOverlay(history);
  const committed = history.exportSnapshot();

  assert.equal(overlay.stageEdit({}), undefined);
  assert.equal(overlay.stageEdit({ blocks: [bricks, air, stone], meta: { label: "Unchanged" } }), undefined);
  assert.equal(overlay.stageMove(0), undefined);
  assert.equal(overlay.stageRetitle("House", "House"), undefined);
  assert.throws(() => overlay.stageEdit({ blocks: [bricks], partChanges: [{ ...part, max: { x: -1, y: 0, z: 0 } }] }), /bounds/);
  assert.equal(overlay.pendingCount, 0);
  assert.equal(overlay.canRedo, true);
  assert.deepEqual(overlay.head, history.head);
  assert.deepEqual(history.exportSnapshot(), committed);
});

test("successive drafts at one coordinate own their data and confirm one at a time", () => {
  const base = { ...stone, entity: new Uint8Array([10]) };
  const input = { ...bricks, entity: new Uint8Array([20, 255]) };
  const history = new SceneHistory([base]);
  const overlay = new SceneOverlay(history);
  const first = overlay.stageEdit({ blocks: [input] })!;
  input.entity.fill(0);
  input.state = "minecraft:dirt";
  const second = overlay.stageEdit({ blocks: [{ ...air, entity: new Uint8Array([9]) }] })!;

  const serialized = { ...bricks, entity: [20, 255] };
  assert.deepEqual(first.cells, [{ position, before: { ...stone, entity: [10] }, after: serialized }]);
  assert.deepEqual(second.cells, [{ position, before: serialized, after: undefined }]);
  assert.equal(first.kind, "append");
  assert.equal(second.kind, "append");
  assert.equal(first.at, 0);
  assert.equal(second.at, 1);
  assert.deepEqual(exportPatchEdit(first), { blocks: [serialized] });
  assert.deepEqual(exportPatchEdit(second), { blocks: [air] });
  assert.throws(() => (first.cells[0].after!.entity as number[]).fill(0), TypeError);
  assert.throws(() => (first.edit.blocks[0].entity as number[]).fill(0), TypeError);
  exportPatchEdit(first)!.blocks[0].entity!.fill(8);
  assert.deepEqual(overlay.blocks(), []);
  assert.equal(overlay.blockCount, 0);
  assert.deepEqual(history.blockAt(position), base);
  assert.throws(() => overlay.confirm(second), /queue order/);
  assert.equal(history.revision, 0);

  overlay.confirm(first);
  assert.equal(overlay.nextPending, second);
  assert.equal(history.blockCount, 1);
  assert.deepEqual(history.blockAt(position), { ...bricks, entity: new Uint8Array([20, 255]) });
  assert.equal(overlay.blockAt(position), undefined);
  assert.deepEqual(history.exportEdit(1), exportPatchEdit(first));

  overlay.confirm(second);
  assert.equal(overlay.pendingCount, 0);
  assert.equal(overlay.nextPending, undefined);
  assert.equal(history.blockCount, 0);
  assert.deepEqual(overlay.head, { cursor: 2, latestVersion: 2, revision: 2, blockRevision: 2 });
  assert.deepEqual(history.exportEdit(2), exportPatchEdit(second));
  assert.deepEqual([...history.changedPositions(2)], [position]);
});

test("cursor moves retain redo nodes and append only truncates redo when confirmed", () => {
  const history = new SceneHistory([stone]);
  history.apply([bricks]);
  history.retitle("House", "Brick house", { label: "Rename" });
  const overlay = new SceneOverlay(history);
  const undo = overlay.stageMove(1)!;
  assert.equal(undo.kind, "move");
  assert.equal(exportPatchEdit(undo), undefined);
  assert.equal(undo.from.blockRevision, undo.to.blockRevision);
  assert.equal(undo.to.latestVersion, 2);
  assert.equal(overlay.titleAtVersion("House", 2), "Brick house");

  const branch = overlay.stageRetitle("House", "Workshop")!;
  assert.deepEqual(exportPatchEdit(branch), { blocks: [], meta: { id: "change-4", title: { before: "House", after: "Workshop" } } });
  assert.equal(overlay.canRedo, false);
  assert.equal(overlay.titleAtVersion("Workshop", 0), "House");
  assert.equal(history.titleAtVersion("Brick house", 0), "House");
  assert.equal(history.version, 2);

  overlay.confirm(undo);
  assert.equal(history.canRedo, true);
  assert.equal(history.exportEdit(2)?.meta?.title?.after, "Brick house");
  assert.equal(history.titleAtVersion("House", 2), "Brick house");
  assert.equal(overlay.entryMeta(2)?.title?.after, "Workshop");
  overlay.confirm(branch);
  assert.equal(history.canRedo, false);
  assert.equal(history.blockRevision, 1);
  assert.deepEqual(history.exportEdit(2), exportPatchEdit(branch));
  assert.equal(history.undo(), true);
  assert.equal(history.redo(), true);
  assert.equal(history.blockRevision, 1);
  assert.equal(history.retitle("Workshop", "Workshop"), false);
});

test("step payload matches the v1 edit at every retained position and isolates fixed-up metadata, parts, and workflow", () => {
  const history = new SceneHistory([stone], [part]);
  const overlay = new SceneOverlay(history);
  const { planned } = workflowFixture();
  const state = structuredClone(planned);
  const named = { ...part, name: "Workshop", ...box(0, 0, 0, 2, 2, 2) };
  const meta = { marker: "planned", title: { before: "House", after: "Workshop" } };
  const first = overlay.stageEdit({ partChanges: [named], workflow: state, meta })!;
  const second = overlay.stageEdit({ blocks: [air], partChanges: [{ id: part.id, removed: true }], meta: { label: "Clear" } })!;
  const marker = overlay.stageEdit({ meta: { marker: "checkpoint" } })!;
  named.min.x = 9;
  meta.title.after = "External change";
  state.guides[0].name = "External change";
  overlay.workflowState().guides[0].name = "Draft reader";
  assert.throws(() => { (first.workflow!.after.guides[0] as { name: string }).name = "Patch reader"; }, TypeError);
  assert.deepEqual(overlay.workflowState(), planned);
  assert.equal(overlay.partAt(part.id), undefined);
  assert.equal(overlay.blockRevision, 1);
  assert.deepEqual(history.workflowState(), { guides: [], ownership: [] });
  assert.deepEqual(history.parts(), [part]);

  const draftSnapshot = overlay.exportSnapshot();
  const draftCopy = SceneHistory.fromSnapshot(JSON.parse(JSON.stringify(draftSnapshot)));
  assert.deepEqual(draftCopy.exportSnapshot(), draftSnapshot);
  assert.equal(draftCopy.entryMeta(3)?.marker, "checkpoint");
  assert.deepEqual(draftCopy.workflowState(), planned);

  overlay.confirm(first);
  assert.equal(history.blockRevision, 0);
  assert.equal(history.partAt(part.id)?.name, "Workshop");
  assert.deepEqual(history.workflowState(), planned);
  overlay.confirm(second);
  overlay.confirm(marker);
  assert.equal(history.blockRevision, 1);
  assert.equal(history.exportEdit(0), undefined);

  const committed = history.exportSnapshot();
  for (const [at, patch] of [first, second, marker].entries()) {
    const expected: SceneEditSnapshot = { blocks: committed.edits[at] };
    const partEdit = committed.partEdits?.find(edit => edit.at === at);
    const entryMeta = committed.entryMeta?.find(edit => edit.at === at);
    const workflowEdit = committed.workflowEdits?.find(edit => edit.at === at);
    if (partEdit) expected.partChanges = partEdit.changes;
    if (entryMeta) expected.meta = entryMeta.meta;
    if (workflowEdit) expected.workflow = workflowEdit.state;
    assert.deepEqual(history.exportEdit(at + 1), expected);
    assert.deepEqual(exportPatchEdit(patch), expected);
  }

  history.restoreVersion(1);
  assert.deepEqual(history.exportEdit(2), exportPatchEdit(second));
  assert.deepEqual(history.exportEdit(3), exportPatchEdit(marker));
  const reopened = SceneHistory.fromSnapshot(history.exportSnapshot(), { blockRevision: history.blockRevision });
  assert.deepEqual(reopened.head, history.head);
  assert.equal(reopened.canRedo, true);
});

test("preview paths compose moves and can replace a pending branch before confirmations", () => {
  const history = new SceneHistory([stone]);
  const overlay = new SceneOverlay(history);
  const first = overlay.stageEdit({ blocks: [bricks], partChanges: [part] })!;
  const second = overlay.stageEdit({ blocks: [stone], partChanges: [{ id: part.id, removed: true }] })!;
  const move = overlay.stageMove(0)!;
  assert.equal(move.to.blockRevision, 2);
  assert.deepEqual(move.cells, []);
  assert.deepEqual(move.parts, []);
  assert.equal(overlay.canRedo, true);
  const branch = overlay.stageEdit({ blocks: [air] })!;
  assert.equal(overlay.canRedo, false);

  for (const patch of [first, second, move, branch]) {
    overlay.confirm(patch);
    assert.deepEqual(history.head, patch.to);
    assert.equal(overlay.blockAt(position), undefined);
    assert.deepEqual(overlay.parts(), []);
  }
  assert.equal(history.latestVersion, 1);
  assert.deepEqual(history.exportEdit(1), exportPatchEdit(branch));
  assert.equal(history.undo(), true);
  assert.deepEqual(overlay.blockAt(position), stone);
});

test("draft guide IDs keep their parent across removals and can be reused after rewinding their introduction", () => {
  const { macro } = workflowFixture();
  const [parent, child] = macro.guides;
  const other = { ...parent, guideId: "other-parent", parentId: parent.guideId };
  const base = { guides: [parent, other], ownership: [] };
  const history = new SceneHistory([], [], base);
  const overlay = new SceneOverlay(history);
  const first = overlay.stageEdit({ workflow: { ...base, guides: [...base.guides, child] } })!;
  const second = overlay.stageEdit({ workflow: base })!;
  const moved = { ...base, guides: [...base.guides, { ...child, parentId: other.guideId }] };
  assert.throws(() => overlay.stageEdit({ workflow: moved }), /parentId is immutable/);
  assert.equal(overlay.pendingCount, 2);
  assert.deepEqual(history.workflowState(), base);

  const rewind = overlay.stageMove(0)!;
  const branch = overlay.stageEdit({ workflow: moved })!;
  for (const patch of [first, second, rewind, branch]) overlay.confirm(patch);
  assert.deepEqual(history.workflowState(), moved);
  assert.equal(history.blockRevision, 0);
  history.undo();
  assert.deepEqual(history.workflowState(), base);
});

test("confirming an intermediate undo preserves the preview of a later redo", () => {
  const { macro } = workflowFixture();
  const [parent, child] = macro.guides;
  const other = { ...parent, guideId: "other-parent", parentId: parent.guideId };
  const base = { guides: [parent, other], ownership: [] };
  const draft = { ...base, guides: [...base.guides, child] };
  const history = new SceneHistory([stone], [], base);
  const overlay = new SceneOverlay(history);
  const append = overlay.stageEdit({ blocks: [bricks], partChanges: [part], workflow: draft })!;
  const undo = overlay.stageMove(0)!;
  const redo = overlay.stageMove(1)!;
  overlay.confirm(append);
  assert.deepEqual(overlay.blockAt(position), bricks);
  overlay.confirm(undo);
  assert.deepEqual(history.blockAt(position), stone);
  assert.deepEqual(history.workflowState(), base);
  assert.deepEqual(overlay.blockAt(position), bricks);
  assert.deepEqual(overlay.parts(), [part]);
  assert.deepEqual(overlay.workflowState(), draft);
  const moved = { ...base, guides: [...base.guides, { ...child, parentId: other.guideId }] };
  assert.throws(() => overlay.stageEdit({ workflow: moved }), /parentId is immutable/);
  overlay.confirm(redo);
  assert.deepEqual(history.blockAt(position), bricks);
});

test("failed writes can drop pending drafts, and an out-of-band change fences stale confirmations", () => {
  const history = new SceneHistory([stone]);
  const overlay = new SceneOverlay(history);
  const first = overlay.stageEdit({ blocks: [bricks] })!;
  overlay.stageEdit({ blocks: [air] });
  overlay.confirm(first);
  const saved = history.exportSnapshot();
  overlay.discard();
  assert.deepEqual(overlay.head, history.head);
  assert.deepEqual(overlay.blocks(), [bricks]);
  assert.deepEqual(history.exportSnapshot(), saved);

  const losing = overlay.stageEdit({ blocks: [air] })!;
  history.retitle("House", "Winner");
  const winner = history.exportSnapshot();
  assert.throws(() => overlay.confirm(losing), SceneOverlayConflictError);
  assert.throws(() => overlay.stageEdit({ blocks: [stone] }), SceneOverlayConflictError);
  assert.deepEqual(history.exportSnapshot(), winner);
  assert.equal(overlay.pendingCount, 1);
  overlay.discard();
  assert.equal(overlay.pendingCount, 0);
  assert.deepEqual(overlay.head, history.head);
});

test("ordinary single-cell drafting, export, and confirmation never iterate a large block map", t => {
  const history = new SceneHistory(Array.from({ length: 10_000 }, (_, x) => ({ ...stone, x })));
  const fail = () => assert.fail("ordinary single-cell edit materialized the scene");
  t.mock.method(history, "exportSnapshot", fail);
  t.mock.method(history, "blocks", fail);
  t.mock.method(history, "forEachBlock", fail);
  for (const name of ["entries", "keys", "values", "forEach", Symbol.iterator] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(Map.prototype, name)!;
    t.after(() => Object.defineProperty(Map.prototype, name, descriptor));
    Object.defineProperty(Map.prototype, name, {
      ...descriptor,
      value(this: Map<unknown, unknown>, ...args: unknown[]) {
        if (this.size >= 10_000) fail();
        return Reflect.apply(descriptor.value, this, args);
      },
    });
  }
  const touched: unknown[] = [];
  const get = Map.prototype.get;
  t.mock.method(Map.prototype, "get", function (this: Map<unknown, unknown>, key: unknown) {
    if (this.size >= 10_000) touched.push(key);
    return get.call(this, key);
  });
  const overlay = new SceneOverlay(history);
  const step = overlay.stageEdit({ blocks: [bricks] })!;
  assert.deepEqual(exportPatchEdit(step), { blocks: [bricks] });
  overlay.confirm(step);
  assert.deepEqual(history.exportEdit(1), { blocks: [bricks] });
  assert.equal(history.blockCount, 10_000);
  assert.deepEqual(touched, ["1,0,0"]);
});

test("forEachBlock returns independent block and entity values from confirmed and draft scenes", () => {
  const initial = { ...stone, entity: new Uint8Array([3]) };
  const history = new SceneHistory([initial]);
  const overlay = new SceneOverlay(history);
  const placed = { ...bricks, x: 0, entity: new Uint8Array([4]) };
  overlay.stageEdit({ blocks: [placed] });

  function visit(scene: SceneHistory | SceneOverlay) {
    const visited: number[] = [];
    scene.forEachBlock(block => {
      visited.push(block.x);
      block.x = 99;
      block.entity?.fill(0);
    });
    return visited.sort();
  }
  assert.deepEqual(visit(history), [1]);
  assert.deepEqual(visit(overlay), [0, 1]);
  assert.deepEqual(history.blockAt(position), initial);
  assert.deepEqual(overlay.blockAt(placed), placed);
});
