import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { strToU8, zipSync, zlibSync } from "fflate";
import { crc32 } from "../src/archive.ts";
import { formatBlockState, readResourceLayer, resolveResourceLayers, type BlockStateProperties, type ResourceLayer } from "../src/index.ts";
import type { Condition } from "../src/blockstates.ts";
import { blockPreviewGeometry } from "../src/models.ts";
import { textureSampler } from "../src/png-tones.ts";

test("blockstate domains identify unnamed slabs and furniture tags preserve the authored form", async () => {
  const model = { model: "minecraft:block/stone" };
  const jar = zipSync({
    "assets/workshop/blockstates/flagstone.json": strToU8(JSON.stringify({
      variants: { "type=top": model, "type=bottom": model, "type=double": model },
    })),
    "assets/workshop/blockstates/ash_stool.json": strToU8(JSON.stringify({ variants: { "": model } })),
  });
  const blocks = resolveResourceLayers([await readResourceLayer(jar)]);
  assert.equal(blocks.find(row => row.id.endsWith(":flagstone"))?.agent?.form, "slab");
  assert.ok(blocks.find(row => row.id.endsWith(":ash_stool"))?.agent?.tags?.includes("stool"));
});

function chunk(type: string, payload: Uint8Array) {
  const bytes = Buffer.alloc(12 + payload.length);
  bytes.writeUInt32BE(payload.length, 0);
  bytes.write(type, 4, 4, "ascii");
  bytes.set(payload, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

const indexedImage = (width: number, height: number, scanlines: number[]) => Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", Uint8Array.of(0, 0, width >>> 8, width & 255, 0, 0, height >>> 8, height & 255, 1, 3, 0, 0, 0)),
  chunk("PLTE", Uint8Array.of(12, 72, 132, 250, 15, 5)), chunk("tRNS", Uint8Array.of(255, 0)),
  chunk("IDAT", zlibSync(Uint8Array.from(scanlines))), chunk("IEND", new Uint8Array()),
]);

test("indexed PNG sampling honors UVs, transparent pixels and first-frame bounds", () => {
  const image = indexedImage(2, 4, [0, 0b0100_0000, 0, 0b0100_0000, 0, 0b1100_0000, 0, 0b1100_0000]);
  const sample = textureSampler();
  assert.deepEqual(sample(image, [0, 0, 0.5, 1]), { red: 12, green: 72, blue: 132, alpha: 1 });
  assert.deepEqual(sample(image, [0.5, 0, 1, 1]), { red: 0, green: 0, blue: 0, alpha: 0 });
  assert.deepEqual(sample(image, [0, 0, 1, 1]), { red: 6, green: 36, blue: 66, alpha: 0.5 });
  const corrupt = Buffer.from(image);
  corrupt[20] ^= 1;
  assert.equal(sample(corrupt, [0, 0, 1, 1]), undefined);
  const badHeaderCrc = Buffer.from(image);
  badHeaderCrc[29] ^= 1;
  assert.equal(sample(badHeaderCrc, [0, 0, 1, 1]), undefined);
  assert.equal(sample(indexedImage(600, 1, [0, 0]), [0, 0, 1, 1]), undefined);
  assert.equal(sample(indexedImage(2, 2, [0, 0]), [0, 0, 1, 1]), undefined);
  assert.equal(sample(indexedImage(2, 2, [0, 0, 0, 0, 0, 0]), [0, 0, 1, 1]), undefined);
});

function matches(when: Condition, state: BlockStateProperties): boolean {
  if ("all" in when) return when.all.every(part => matches(part, state));
  if ("any" in when) return when.any.some(part => matches(part, state));
  return Object.hasOwn(state, when.property) && when.values.includes(state[when.property]) !== when.negated;
}

let base: Promise<ResourceLayer> | undefined;
for (const [namespace, jar, expected] of [
  ["decorative_blocks", process.env.VOXEL_DECORATIVE_BLOCKS_JAR, { rows: 56, textured: 55, tone: 56, topTone: 56 }],
  ["another_furniture", process.env.VOXEL_ANOTHER_FURNITURE_JAR, { rows: 177, textured: 177, tone: 177, topTone: 177 }],
] as const) {
  const vanilla = process.env.VANILLA_JAR;
  test(`official ${namespace} observes authored defaults and samples resolved vanilla and mod textures`, { skip: !jar || !vanilla }, async t => {
    base ??= readFile(vanilla!).then(readResourceLayer);
    const layer = await readResourceLayer(await readFile(jar!));
    const rows = resolveResourceLayers([await base, layer]).filter(({ id }) => id.startsWith(namespace + ":"));
    const stats = { parsed: 0, writable: 0, textured: 0, tone: 0, topTone: 0, defaultHits: 0 };
    assert.equal(rows.length, expected.rows);
    for (const { id, agent, states, preview } of rows) {
      if (states?.status === "parsed") stats.parsed++;
      if (agent?.writable) stats.writable++;
      assert.ok(agent?.defaults && states, id);
      const { defaults } = agent;
      for (const [key, values] of Object.entries(agent.states)) assert(values.includes(defaults[key]), `${id}[${key}]`);
      const authored = states.source === "multipart" ? states.parts?.some(({ when }) => !when || matches(when, defaults))
        : states.variants.some(variant => Object.entries(variant).every(([key, values]) => values.includes(defaults[key])));
      if (authored) stats.defaultHits++;
      const geometry = blockPreviewGeometry(preview, formatBlockState(id, defaults));
      if (geometry?.boxes.some(box => box.faces.some(face => face?.texture))) stats.textured++;
      if (agent.tone) { assert.match(agent.tone, /^#[0-9a-f]{6}$/u); stats.tone++; }
      if (agent.topTone) { assert.match(agent.topTone, /^#[0-9a-f]{6}$/u); stats.topTone++; }
    }
    t.diagnostic(JSON.stringify(stats));
    assert.equal(stats.parsed, rows.length);
    assert.equal(stats.writable, rows.length);
    assert.equal(stats.defaultHits, rows.length);
    // Allow fidelity improvements from additional model syntax without relaxing real color coverage.
    for (const metric of ["textured", "tone", "topTone"] as const) assert(stats[metric] >= expected[metric], metric);
    if (namespace === "decorative_blocks") {
      const seat = rows.find(({ id }) => id === "decorative_blocks:oak_seat_post")!;
      assert.deepEqual(seat.agent?.defaults, { attached: "false", facing: "north" });
      assert(blockPreviewGeometry(seat.preview, seat.id)?.boxes.some(box => box.faces.some(face => face?.texture)));
      const thatch = rows.find(({ id }) => id === "decorative_blocks:thatch")!;
      assert.equal(thatch.agent?.tone, "#c0a745");
      assert.equal(thatch.agent?.topTone, thatch.agent?.tone);
      assert.equal(blockPreviewGeometry(thatch.preview, thatch.id), undefined);
    }
  });
}
