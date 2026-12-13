import assert from "node:assert/strict";
import { test } from "node:test";
import { readBuildComponents } from "../../apps/studio/src/agentComponents.ts";
import { containsBuildPosition } from "../../packages/workflow-kernel/src/buildInspection.ts";
import { partHierarchy } from "../../apps/studio/src/partHierarchy.ts";

const p = (x, y, z) => ({ x, y, z });
const box = (from, to) => ({ from, to });
const part = (id, name, min, max) => ({ id, name, min, max });
const block = (position, state = "minecraft:stone") => ({ ...position, state });
const build = (blocks = []) => ({ projectId: "project-parts", revision: 11, blocks });
const view = { hidden: [] };

test("reads the Structure tree, collision-safe paths, exact air gaps and the user's display state", () => {
  const root = part("hall", "主楼", p(0, 0, 0), p(20, 10, 10));
  const east = part("east", "东/翼", p(0, 0, 0), p(8, 9, 9));
  const west = part("west", "西翼", p(12, 0, 0), p(19, 9, 9));
  const a = part("window-a", "窗", p(1, 2, 2), p(3, 5, 4));
  const b = part("window-b", "窗", p(13, 2, 2), p(15, 5, 4));
  const empty = part("window#empty", "窗", p(4, 2, 2), p(6, 5, 4));
  const sameArea = part("window-offset-model", "窗", a.min, a.max);
  const parts = [east, empty, root, a, b, west, sameArea];
  const blocks = [
    block(p(2, 2, 4), "minecraft:glass"),
    block(p(3, 5, 2), "minecraft:glass_pane"),
    block(p(15, 3, 3), "minecraft:glass_pane"),
    block(p(5, 3, 3), "minecraft:cave_air"),
    block(p(20, 10, 10)),
    block(p(21, 0, 1)),
  ];
  const scene = build(blocks);
  const actualView = { hidden: ["window-b", "east", "stale-id"], isolated: "east", selected: "window#empty" };
  const reply = readBuildComponents(scene, parts, actualView);
  const rows = Object.fromEntries(reply.components.map(component => [component.id, component]));
  assert.equal(reply.projectId, scene.projectId);
  assert.equal(reply.revision, 11);
  assert.deepEqual(reply.hidden, ["only:east", "component:window-b", "component:east"]);
  assert.deepEqual(reply.hiddenIds, ["window-b", "east"]);
  assert.equal(reply.hiddenOmitted, 0);
  assert.equal(reply.isolated, "east");
  assert.equal(reply.selected, "window#empty");
  assert.deepEqual(reply.regions, []);
  assert.equal(rows.east.isolated, true);
  assert.equal(rows["window-b"].hidden, true);
  assert.equal(rows["window-a"].parent, "east");
  assert.equal(rows["window-b"].parent, "west");
  assert.equal(rows["window-offset-model"].parent, "east");
  assert.equal(rows["window-a"].path, "主楼/东%2F翼/窗#window-a");
  assert.equal(rows["window#empty"].path, "主楼/东%2F翼/窗#window%23empty");
  assert.equal(rows["window-b"].path, "主楼/西翼/窗#window-b");
  assert.equal(rows["window-a"].nameMatches, 4);
  assert.equal(rows["window-a"].blockCount, 2);
  assert.deepEqual(rows["window-a"].occupied, box(p(2, 2, 2), p(3, 5, 4)));
  assert.deepEqual(rows["window-a"].boxes, [box(a.min, a.max)]);
  assert.deepEqual(rows["window-a"].cells, []);
  assert.equal(rows["window#empty"].blockCount, 0);
  assert.equal(rows["window#empty"].occupied, null);
  assert.equal(rows.hall.blockCount, 4);
  assert.equal(rows.hall.parent, undefined);
  assert.deepEqual(readBuildComponents(scene, [...parts].reverse(), actualView), reply);

  const shared = partHierarchy(parts);
  for (const p of parts) assert.equal(rows[p.id].parent, shared.parentOf(p)?.id);
  const exact = readBuildComponents(scene, parts, view, { name: "窗" });
  assert.equal(exact.total, 4);
  assert.equal(exact.components.filter(row => row.occupied === null).length, 1);
  assert.equal(readBuildComponents(scene, parts, view, { name: "窗户" }).total, 0);
});

test("cell-only areas exclude holes and recover long geometry and block filters at a fixed revision", () => {
  const cells = Array.from({ length: 275 }, (_, x) => p(x * 2, 0, 0));
  const filters = Array.from({ length: 64 }, (_, i) => `mod_${i}:${"x".repeat(480)}`);
  const sparse = { ...part("sparse", "分离部分", cells[0], cells.at(-1)), cells, blocks: filters };
  const oldBox = part("legacy", "旧矩形", p(1, 0, 0), p(3, 0, 0));
  const scene = build([block(cells[0], filters.at(-1)), block(p(1, 0, 0), filters.at(-1)), block(cells[1], "minecraft:glass")]);
  const directory = readBuildComponents(scene, [sparse, oldBox], view);
  const first = directory.components.find(row => row.id === sparse.id);
  assert.deepEqual(first.boxes, []);
  assert.equal(first.blockCount, 1);
  assert.deepEqual(first.occupied, box(cells[0], cells[0]));
  assert.deepEqual(directory.components.find(row => row.id === oldBox.id).boxes, [box(oldBox.min, oldBox.max)]);
  assert.equal(first.cellsTotal, cells.length);
  assert.equal(first.blocksTotal, filters.length);
  assert(first.cellsNextOffset > 0 && first.blocksNextOffset > 0);
  assert(Buffer.byteLength(JSON.stringify(directory)) <= 24 * 1024);

  const collectedCells = [...first.cells];
  const collectedFilters = [...first.blocks];
  let cellOffset = first.cellsNextOffset;
  let blockOffset = first.blocksNextOffset;
  while (cellOffset !== null || blockOffset !== null) {
    const page = readBuildComponents(scene, [sparse, oldBox], view, {
      componentId: sparse.id, expectedRevision: scene.revision, cellOffset: cellOffset ?? cells.length,
      cellLimit: 512, blockOffset: blockOffset ?? filters.length,
    });
    assert(Buffer.byteLength(JSON.stringify(page)) <= 24 * 1024);
    assert.equal(page.total, 1);
    const [row] = page.components;
    assert.equal(row.id, sparse.id);
    assert.deepEqual(row.boxes, []);
    if (row.cellsNextOffset !== null) assert(row.cellsNextOffset > cellOffset);
    if (row.blocksNextOffset !== null) assert(row.blocksNextOffset > blockOffset);
    collectedCells.push(...row.cells);
    collectedFilters.push(...row.blocks);
    cellOffset = row.cellsNextOffset;
    blockOffset = row.blocksNextOffset;
  }
  assert.deepEqual(collectedCells, cells);
  assert.deepEqual(collectedFilters, filters);
  assert.equal(readBuildComponents(scene, [sparse, oldBox], view, {
    componentId: sparse.id, expectedRevision: scene.revision - 1, cellOffset: 2,
  }).error.code, "stale_revision");
  assert.throws(() => readBuildComponents(scene, [sparse], view, { cellOffset: 1 }), /componentId/u);
});

test("large same-name matches on later pages stay discoverable, with an exact total and guarded offsets", () => {
  // Give interior parts volume 2 so they always precede 1-cell `last` entries regardless of host localeCompare order.
  const interior = Array.from({ length: 150 }, (_, n) => part(`a-${n}`, `A${n}`, p(n, 0, 0), p(n, 1, 0)));
  const longName = `最后${"窗".repeat(250)}`;
  const last = Array.from({ length: 81 }, (_, n) => {
    const position = p(500 + n, 1, 1);
    return part(`tail-${n.toString().padStart(2, "0")}-${"标".repeat(241)}`, longName, position, position);
  });
  const parts = [...interior, ...last];
  const scene = build([block(p(500, 1, 1)), block(p(580, 1, 1))]);
  const primary = readBuildComponents(scene, parts, view);
  assert.equal(primary.total, parts.length);
  assert.equal(primary.truncated, true);
  assert.equal(primary.nextOffset, primary.components.length);
  assert.ok(primary.components.every(candidate => candidate.name !== longName));

  const seen = [];
  let offset = 0;
  do {
    const reply = readBuildComponents(scene, parts, view, { name: longName, offset, limit: 128, expectedRevision: 11 });
    assert.equal(reply.total, last.length);
    assert.ok(reply.components.length > 0);
    assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 24 * 1024);
    assert.ok(reply.components.every(row => row.nameMatches === last.length));
    if (reply.nextOffset !== null) assert.equal(reply.nextOffset, offset + reply.components.length);
    seen.push(...reply.components);
    offset = reply.nextOffset;
  } while (offset !== null);
  assert.deepEqual(seen.map(row => row.id), last.map(p => p.id));
  assert.equal(new Set(seen.map(row => row.path)).size, last.length);
  assert.equal(seen.filter(row => row.blockCount === 1).length, 2);
  assert.equal(seen.filter(row => row.occupied === null).length, 79);
  const end = readBuildComponents(scene, parts, view, { name: longName, offset: 1000 });
  assert.deepEqual(end.components, []);
  assert.equal(end.nextOffset, null);
  assert.equal(readBuildComponents(scene, parts, view, { expectedRevision: 10 }).error.code, "stale_revision");
  assert.throws(() => readBuildComponents(scene, parts, view, { offset: -1 }), /offset/);
  assert.throws(() => readBuildComponents(scene, parts, view, { limit: 0 }), /limit/);
});

test("deep paths and extensive display metadata stay bounded with stable IDs and exact explicit flags", () => {
  const parts = Array.from({ length: 80 }, (_, n) => part(`item-${n}-${"记".repeat(245)}`, `${n}/${"段".repeat(250)}`, p(0, 0, 0), p(n, 0, 0)));
  const leaf = parts[0];
  const scene = build([block(leaf.min)]);
  const hidden = parts.map(p => p.id);
  const reply = readBuildComponents(scene, parts, { hidden, isolated: leaf.id }, { name: leaf.name });
  const [item] = reply.components;
  assert.equal(reply.truncated, false);
  assert.ok(reply.hiddenOmitted > 0);
  assert.equal(reply.hiddenOmitted + reply.hiddenIds.length, parts.length);
  assert.equal(item.id, leaf.id);
  assert.equal(item.parent, parts[1].id);
  assert.equal(item.hidden, true);
  assert.equal(item.isolated, true);
  assert.equal(item.pathTruncated, true);
  assert.ok(item.path.startsWith("…/"));
  assert.ok(item.path.endsWith(leaf.name.replace("/", "%2F")));
  assert.equal(reply.hidden[0], `only:${leaf.id}`);
  assert.ok(Buffer.byteLength(JSON.stringify(reply)) <= 24 * 1024);
});

test("sparse occupied bounds match a direct scan for large and narrow volumes", () => {
  const blocks = [];
  for (let x = 0; x < 150; x++) for (let y = 0; y < 24; y++) for (let z = 0; z < 72; z++) {
    if ((x * 3 + y * 5 + z) % 7 < 2) blocks.push(block(p(x, y, z), z % 19 === 0 ? "minecraft:void_air" : "minecraft:stone"));
  }
  blocks.push(block(p(65500, 4, 4)));
  const parts = [
    part("full", "all", p(0, 0, 0), p(65535, 50, 500)),
    part("inner", "inner", p(5, 0, 1), p(145, 4, 37)),
    part("thin", "thin", p(0, 0, 37), p(300, 23, 37)),
    part("sparse", "far", p(65000, 0, 0), p(65535, 30, 60)),
    part("gap", "empty", p(200, 0, 0), p(6500, 100, 100)),
  ];

  const scene = build(blocks);
  const reply = readBuildComponents(scene, parts, view);
  for (const row of reply.components) {
    const component = parts.find(part => part.id === row.id);
    const expected = blocks.filter(block => block.state !== "minecraft:void_air" && containsBuildPosition(component, block));
    assert.equal(row.blockCount, expected.length);
    if (!expected.length) {
      assert.equal(row.occupied, null);
      continue;
    }
    for (const axis of ["x", "y", "z"]) {
      const coordinates = expected.map(block => block[axis]);
      assert.equal(row.occupied.from[axis], Math.min(...coordinates));
      assert.equal(row.occupied.to[axis], Math.max(...coordinates));
    }
  }
  assert.deepEqual(readBuildComponents(scene, parts, view), reply);
});
