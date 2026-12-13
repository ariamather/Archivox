import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { writeFlatWorld } from "../src/index.ts";
import { regionBytes } from "../src/region.ts";
import { blockAt, decodeNbt, readRegions, types } from "./readback.mjs";

const spec = { levelName: "Gallery", seed: -8_765_432_109_876_543_210n };
const block = (x, y, z, state = "minecraft:bricks") => ({ x, y, z, state });
async function build(stamps, options = {}) {
  const files = new Map();
  const index = await writeFlatWorld({ ...spec, ...options }, stamps, {
    file: (name, bytes) => files.set(name, bytes),
    close() {},
  });
  return { files, index, level: decodeNbt(gunzipSync(files.get("level.dat"))).Data, chunks: readRegions(files) };
}

for (const preset of ["raised63", "classic"]) {
  test(preset + " writes only occupied chunks across signed section and region boundaries", async () => {
    const baseY = preset === "raised63" ? 64 : -60;
    const boundary = [-528, -513, -512, -17, -16, -1, 0, 15, 16, 511, 512, 528];
    const elevations = preset === "classic" ? [-60, -49, -48, -17, -16, -1, 0, 15, 16, 31, 32, 319]
      : [64, 79, 80, 95, 96, 111, 112, 127, 128, 143, 144, 319];
    const blocks = boundary.map((v, i) => block(v, elevations[i], v, "minecraft:oak_log[axis=x]"));
    blocks.push(block(-10000, -12345, 22345, "minecraft:air"));
    const { level, chunks, files, index } = await build([{ id: "boundary", blocks }], preset === "classic" ? { preset } : {});
    const dims = level.WorldGenSettings.dimensions;
    assert.equal(level.DataVersion, 3465);
    assert.equal(level.version, 19133);
    assert.deepEqual(level.Version, { Id: 3465, Name: "1.20.1", Series: "main", Snapshot: 0 });
    for (const key of ["Player", "fml", "WasModded"]) assert.ok(!(key in level));
    assert.equal(level.GameType, 1);
    assert.equal(level.Difficulty, 0);
    assert.equal(level.DayTime, 6000n);
    assert.equal(level.WorldGenSettings.seed, spec.seed);
    assert.equal(level.WorldGenSettings.generate_features, 0);
    assert.equal(level[types].SpawnAngle, 5);
    assert.equal(level[types].Difficulty, 1);
    assert.equal(level[types].GameType, 3);
    assert.equal(level[types].DayTime, 4);
    assert.equal(level.DragonFight.DragonKilled, 0);
    assert.deepEqual(level.enabled_features, ["minecraft:vanilla"]);
    assert.deepEqual(level.DataPacks, { Enabled: ["vanilla"], Disabled: [] });
    assert.deepEqual(Object.keys(dims).sort(), ["minecraft:overworld", "minecraft:the_end", "minecraft:the_nether"]);
    assert.equal(dims["minecraft:the_nether"].generator.biome_source.preset, "minecraft:nether");
    assert.equal(dims["minecraft:the_end"].generator.biome_source.type, "minecraft:the_end");
    for (const [rule, setting] of Object.entries(level.GameRules)) {
      assert.equal(setting, ["spawnRadius", "randomTickSpeed"].includes(rule) ? "0" : "false");
    }
    const settings = dims["minecraft:overworld"].generator.settings;
    assert.deepEqual(settings.structure_overrides, []);
    assert.equal(settings.lakes, 0);
    assert.equal(settings.features, 0);
    assert.equal(settings.biome, "minecraft:plains");
    const expectedLayers = [["minecraft:bedrock", 1], ...(preset === "raised63" ? [["minecraft:stone", 124]] : []),
      ["minecraft:dirt", 2], ["minecraft:grass_block", 1]];
    assert.deepEqual(settings.layers.map(l => [l.block, l.height]), expectedLayers);
    const ground = settings.layers.flatMap(({ block, height }) => Array(height).fill(block));
    const actual = new Set();
    assert.equal(chunks.size, new Set(boundary.map(v => Math.floor(v / 16))).size);
    for (const c of chunks.values()) {
      assert.equal(c.DataVersion, 3465);
      assert.equal(c.yPos, -4);
      assert.equal(c.Status, "minecraft:full");
      assert.equal(c.isLightOn, 0);
      assert.equal(c[types].isLightOn, 1);
      assert.ok(!("Heightmaps" in c));
      assert.deepEqual(c.block_entities, []);
      assert.deepEqual(c.sections.map(s => s.Y), Array.from({ length: 24 }, (_, i) => i - 4));
      for (const s of c.sections) {
        assert.equal(s[types].Y, 1);
        assert.deepEqual(s.biomes, { palette: ["minecraft:plains"] });
        assert.ok(!("SkyLight" in s || "BlockLight" in s));
        for (let i = 0; i < 4096; i++) {
          const x = c.xPos * 16 + i % 16, z = c.zPos * 16 + (i >> 4 & 15), y = s.Y * 16 + (i >> 8);
          const state = blockAt(c, x, y, z);
          if (state.Name === "minecraft:oak_log") {
            assert.deepEqual(state.Properties, { axis: "x" });
            actual.add([x, y, z].join());
          } else assert.equal(state.Name, ground[y + 64] ?? "minecraft:air");
        }
      }
    }
    assert.deepEqual(actual, new Set(boundary.map((v, i) => [v, elevations[i], v].join())));
    assert.deepEqual(index.stamps[0].bounds.min, { x: -528, y: baseY, z: -528 });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(files.get("index.json"))), index);
  });
}

test("palette lengths and every index survive independent disk readback", async () => {
  const sizes = [1, 2, 16, 17, 32, 33, 256, 257];
  const blocks = sizes.flatMap((size, s) => Array.from({ length: 4096 }, (_, i) =>
    block(i & 15, s * 16 + (i >> 8), i >> 4 & 15, "fixture:color_" + ((i * 113 + 3) % size))));
  const { chunks } = await build([{ id: "palettes", blocks }]);
  const c = chunks.get("0,0");
  const lengths = [0, 256, 256, 342, 342, 410, 512, 586];
  sizes.forEach((size, s) => {
    const { block_states: tag } = c.sections.find(section => section.Y === s + 4);
    assert.equal(tag.palette.length, size);
    assert.equal(tag.data?.length ?? 0, lengths[s]);
    assert.equal(tag[types].data, size === 1 ? undefined : 12);
    for (let i = 0; i < 4096; i++) {
      assert.equal(blockAt(c, i & 15, 64 + s * 16 + (i >> 8), i >> 4 & 15).Name,
        "fixture:color_" + ((i * 113 + 3) % size));
    }
  });
});

test("optional heightmaps pack 256 first-free heights relative to -64 in 37 nine-bit words", async () => {
  const blocks = [block(0, 0, 0), block(15, 255, 15), block(6, 15, 0, "minecraft:water"), block(7, 16, 0)];
  const predicate = (type, state) => state !== "minecraft:air" && !(type === "OCEAN_FLOOR" && state === "minecraft:water");
  const { chunks } = await build([{ id: "heights", blocks }], { heightmapPredicate: predicate });
  const maps = chunks.get("0,0").Heightmaps;
  assert.deepEqual(Object.keys(maps).sort(), ["MOTION_BLOCKING", "MOTION_BLOCKING_NO_LEAVES", "OCEAN_FLOOR", "WORLD_SURFACE"]);
  for (const [type, words] of Object.entries(maps)) {
    assert.equal(words.length, 37);
    for (let i = 0; i < 256; i++) {
      const height = Number((words[Math.floor(i / 7)] >> BigInt(i % 7 * 9)) & 511n);
      assert.equal(height, i === 0 ? 129 : i === 6 && type !== "OCEAN_FLOOR" ? 144 : i === 7 ? 145 : i === 255 ? 384 : 128);
    }
  }
});

test("region records accept exactly 255 sectors and report oversized chunk coordinates", () => {
  const compressed = new Uint8Array(255 * 4096 - 5);
  const bytes = regionBytes([{ cx: -33, cz: 32, compressed }], 123);
  assert.equal(bytes.length, 257 * 4096);
  assert.equal(bytes[31 * 4 + 3], 255);
  assert.throws(() => regionBytes([{ cx: -33, cz: 32, compressed: new Uint8Array(compressed.length + 1) }], 123), /\(-33, 32\).*256 sectors/);
});
