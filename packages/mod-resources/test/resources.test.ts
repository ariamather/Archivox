import assert from "node:assert/strict";
import test from "node:test";
import { strToU8, zipSync } from "fflate";
import {
  formatBlockState, initialBlockProperties, parseBlockState, readBlockResources, updateBlockProperty,
} from "../src/index.ts";

const model = { model: "test:block/example" };
const json = (value: unknown) => strToU8(JSON.stringify(value));

test("Copycats+ empty model variant exposes the Java byte occupancy properties to writable catalogs", () => {
  const [block] = readBlockResources(zipSync({ "assets/copycats/blockstates/copycat_byte.json":
    json({ variants: { "": { model: "minecraft:block/air" } } }) }));
  assert.equal(Object.keys(block.agent!.states).length, 9);
  for (const key of ["waterlogged", "bottom_northwest", "top_southeast"]) {
    assert.deepEqual(block.agent!.states[key], ["false", "true"]);
    assert.equal(block.agent!.defaults?.[key], "false");
  }
});

test("lists block resources in multiple namespaces with Chinese and English fallback", () => {
  const data = zipSync({
    "assets/copycats/blockstates/copycat_byte.json": json({ variants: { "": model } }),
    "assets/test/blockstates/trim/wood.json": json({ variants: { "": model } }),
    "assets/test/blockstates/other.json": json({}),
    "assets/test/models/block/ignored.json": json({}),
    "assets/test/lang/en_us.json": json({ "block.test.trim.wood": "Wood trim", "block.copycats.copycat_byte": "Copycat Byte" }),
    "assets/copycats/lang/zh_cn.json": json({ "block.copycats.copycat_byte": "伪装小方块" }),
    "test/Main.class": new Uint8Array([1, 2]),
  });
  const blocks = readBlockResources(data);
  assert.deepEqual(blocks.map(({ id, name }) => ({ id, name })), [
    { id: "copycats:copycat_byte", name: "伪装小方块" },
    { id: "test:other", name: "test:other" },
    { id: "test:trim/wood", name: "Wood trim" },
  ]);
  assert.deepEqual(blocks[0].states, {
    path: "assets/copycats/blockstates/copycat_byte.json",
    source: "variants",
    status: "parsed",
    properties: [],
    variants: [{}],
  });
  assert.deepEqual(initialBlockProperties(blocks[0]), {});
  assert.equal(blocks[1].states?.status, "unavailable");
  assert.equal(blocks[0].agent?.nameEn, "Copycat Byte");
  assert.equal(blocks[0].agent?.nameZh, "伪装小方块");
  assert.equal(blocks[0].agent?.writable, true);
  assert.equal(blocks[1].agent, undefined);
});

test("rejects conflicting variant edits and preserves all untouched values", () => {
  const [block] = readBlockResources(zipSync({
    "assets/test/blockstates/hinge.json": json({
      variants: {
        "": model,
        "axis=y,open=true,facing=south": model,
        "open=false,axis=x,facing=north": [{ ...model, weight: 2 }, model],
        "open=true,axis=z": model,
        "axis=z|w,open=true": model,
      },
    }),
  }));

  assert.deepEqual(block.states?.properties, [
    { name: "axis", values: ["w", "x", "y", "z"] },
    { name: "facing", values: ["north", "south"] },
    { name: "open", values: ["false", "true"] },
  ]);
  assert.deepEqual(initialBlockProperties(block), { axis: "y", facing: "south", open: "true" });

  const current = { axis: "x", facing: "north", open: "false", waterlogged: "true" };
  assert.equal(updateBlockProperty(block, current, "axis", "y"), null);
  assert.equal(updateBlockProperty(block, current, "axis", "z"), null);
  assert.deepEqual(updateBlockProperty(block, { axis: "x", facing: "legacy", waterlogged: "true" }, "axis", "y"),
    { axis: "y", facing: "legacy", waterlogged: "true" });
  const cleared = updateBlockProperty(block, current, "open", null);
  assert.deepEqual(cleared, { axis: "x", facing: "north", waterlogged: "true" });
  assert.ok(cleared);
  assert.deepEqual(updateBlockProperty(block, cleared, "axis", "z"),
    { axis: "z", facing: "north", waterlogged: "true" });
  assert.equal(updateBlockProperty(block, current, "waterlogged", "false"), null);
  assert.equal(updateBlockProperty(block, current, "axis", "legacy"), null);
});

test("extracts positive multipart evidence through nested conditions without initializing a state", () => {
  const [block] = readBlockResources(zipSync({
    "assets/test/blockstates/window.json": json({
      multipart: [
        { apply: model },
        { when: { OR: [{ AND: [{ facing: "east|west" }, { open: true }] }, { facing: "north", open: false }] }, apply: [model] },
        { when: { facing: "!up|down" }, apply: model },
        { when: { powered: "!false" }, apply: model },
      ],
    }),
  }));
  assert.equal(block.states?.source, "multipart");
  assert.equal(block.states.status, "parsed");
  assert.deepEqual(block.states.properties, [
    { name: "facing", values: ["east", "north", "west"] },
    { name: "open", values: ["false", "true"] },
  ]);
  assert.deepEqual(initialBlockProperties(block), {});
  assert.deepEqual(updateBlockProperty(block, {}, "facing", "east"), { facing: "east" });
  assert.deepEqual(updateBlockProperty(block, { facing: "east", legacy: "kept" }, "open", "true"),
    { facing: "east", open: "true", legacy: "kept" });
  assert.equal(updateBlockProperty(block, { facing: "east" }, "open", "false"), null);
  assert.equal(updateBlockProperty(block, { facing: "east" }, "powered", "true"), null);
});

test("isolates oversized, unreadable and malformed individual resources", () => {
  const data = zipSync({
    "assets/test/blockstates/bad_crc.json": [json({ variants: { "": model } }), { level: 0 }],
    "assets/test/blockstates/bad_json.json": strToU8("{"),
    "assets/test/blockstates/forged_size.json": strToU8(" ".repeat(1024 * 1024)),
    "assets/test/blockstates/large.json": strToU8(" ".repeat(512 * 1024 + 1)),
    "assets/test/blockstates/partial.json": json({
      variants: { "axis=x": model, "axis=z,axis=y": model, "facing=": model, fake: model },
    }),
    "assets/test/blockstates/unknown.json": json({}),
    "assets/test/lang/zh_cn.json": strToU8("bad JSON"),
    "assets/test/lang/en_us.json": json({ "block.test.partial": "Partial" }),
  });
  const view = new DataView(data.buffer);
  const firstPayload = 30 + view.getUint16(26, true) + view.getUint16(28, true);
  data[firstPayload] ^= 1;
  const directoryStart = view.getUint32(data.length - 6, true);
  let forged = directoryStart;
  for (let i = 0; i < 2; i++) {
    forged += 46 + view.getUint16(forged + 28, true) + view.getUint16(forged + 30, true) + view.getUint16(forged + 32, true);
  }
  view.setUint32(forged + 24, 1, true);
  const byId = new Map(readBlockResources(data).map((block) => [block.id, block]));

  assert.equal(byId.get("test:bad_crc")?.states?.issue, "unreadable-entry");
  assert.equal(byId.get("test:bad_json")?.states?.issue, "invalid-json");
  assert.equal(byId.get("test:forged_size")?.states?.issue, "unreadable-entry");
  assert.equal(byId.get("test:large")?.states?.issue, "resource-limit");
  assert.equal(byId.get("test:unknown")?.states?.issue, "unrecognized-format");
  const partial = byId.get("test:partial");
  assert.equal(partial?.name, "Partial");
  assert.equal(partial?.states?.status, "partial");
  assert.deepEqual(partial?.states?.properties, [{ name: "axis", values: ["x"] }]);
});

test("a malformed multipart conjunction cannot broaden its remaining terms", () => {
  const [block] = readBlockResources(zipSync({
    "assets/test/blockstates/window.json": json({
      multipart: [
        { when: { AND: [{ facing: "north" }, { missing: null }] }, apply: model },
        { when: { OR: [{ facing: "east" }, { missing: null }] }, apply: model },
      ],
    }),
  }));
  assert.equal(block.states?.status, "partial");
  assert.deepEqual(block.states?.properties, [{ name: "facing", values: ["east"] }]);
  assert.deepEqual(block.agent?.defaults, { facing: "east" });
  assert.equal(updateBlockProperty(block, {}, "facing", "north"), null);
  assert.deepEqual(updateBlockProperty(block, {}, "facing", "east"), { facing: "east" });
});

test("agent defaults honor joint variants and multipart AND, OR and negation", () => {
  const [multipart, variants] = readBlockResources(zipSync({
    "assets/sample/blockstates/multipart.json": json({ multipart: [
      { when: { AND: [{ OR: [{ facing: "north", open: true }, { facing: "east", open: false }] }, { facing: "!east" }] }, apply: model },
      { when: { facing: "south", open: true }, apply: model },
    ] }),
    "assets/sample/blockstates/variants.json": json({ variants: {
      "facing=east,open=false": model, "facing=north,open=true": model, "facing=south,open=false": { model: "invalid model" },
    } }),
  }));
  assert.deepEqual(multipart.agent?.defaults, { facing: "north", open: "true" });
  assert.equal(variants.states?.status, "partial");
  assert.deepEqual(variants.agent?.defaults, { facing: "east", open: "false" });
  assert.deepEqual(variants.agent?.states.facing, ["east", "north"]);
});

test("asset multipart booleans can disable optional pieces, while manual fields remain observed", () => {
  const [block] = readBlockResources(zipSync({
    "assets/sample/blockstates/table.json": json({ multipart: [
      { apply: model }, { when: { leg_1: "true" }, apply: model }, { when: { attached: "true", up: "true" }, apply: model },
      { when: { back: "!false" }, apply: model },
      { when: { mode: "true|extra" }, apply: model },
    ] }),
  }));
  assert.deepEqual(block.states?.properties, [{ name: "attached", values: ["true"] }, { name: "leg_1", values: ["true"] },
    { name: "mode", values: ["extra", "true"] }, { name: "up", values: ["true"] }]);
  assert.deepEqual(block.agent?.states, { attached: ["false", "true"], leg_1: ["false", "true"], mode: ["extra", "true"],
    up: ["false", "true"], back: ["false", "true"] });
  assert.deepEqual(block.agent?.defaults, { attached: "false", leg_1: "true", mode: "extra", up: "false", back: "false" });
});

test("asset defaults prefer north, straight, left and floor without expanding restricted variants", () => {
  const [block] = readBlockResources(zipSync({
    "assets/sample/blockstates/fixture.json": json({ variants: {
      "attachment=ceiling,face=ceiling,hinge=right,horizontal_facing=east,shape=inner_left,up=true": model,
      "attachment=floor,face=floor,hinge=left,horizontal_facing=north,shape=straight,up=true": model,
    } }),
  }));
  assert.deepEqual(block.agent?.defaults, { attachment: "floor", face: "floor", hinge: "left", horizontal_facing: "north", shape: "straight", up: "true" });
  assert.deepEqual(block.agent?.states.up, ["true"]);
});

test("multipart edits respect negation inside a matching OR branch", () => {
  const [block] = readBlockResources(zipSync({
    "assets/test/blockstates/window.json": json({
      multipart: [
        { when: { OR: [{ AND: [{ facing: "north" }, { open: "!true" }] }, { facing: "east", open: true }] }, apply: model },
        { when: { open: false }, apply: model },
      ],
    }),
  }));
  assert.equal(updateBlockProperty(block, { facing: "east", open: "true" }, "facing", "north"), null);
  assert.deepEqual(updateBlockProperty(block, { facing: "east", open: "false" }, "facing", "north"),
    { facing: "north", open: "false" });
});

test("retains persisted state order and opaque values, with duplicate properties held read-only", () => {
  const source = "test:block[3=三,1=a+b,%mode=!unknown,axis=x]";
  const parsed = parseBlockState(source);
  assert.ok(parsed);
  assert.equal(formatBlockState(parsed.id, parsed.properties, source), source);
  assert.equal(formatBlockState(parsed.id, { ...parsed.properties, axis: "z", open: "true" }, source),
    "test:block[3=三,1=a+b,%mode=!unknown,axis=z,open=true]");
  assert.equal(formatBlockState("test:block", {}), "test:block");
  assert.equal(parseBlockState("test:block[axis=x,axis=y]"), null);
  assert.equal(parseBlockState("test:block[axis=x]\n"), null);
});

test("reports an unusable archive", () => {
  assert.throws(() => readBlockResources(new Uint8Array([0])), /ZIP 目录/);
  assert.throws(() => readBlockResources(zipSync({})), /方块状态资源/);
});
