import assert from 'node:assert/strict';
import test from 'node:test';
import { gunzipSync, inflateSync } from 'node:zlib';
import { read } from 'nbtify';
import { preflightFlatWorld, writeFlatWorld } from '../src/index.ts';

const spec = { levelName: 'Void', seed: 0n, preset: 'void' };
const stamps = (...ys) => [{ id: 'tower', pages: () => [{ sequence: 0,
  blocks: ys.map(y => ({ x: 0, y, z: 0, state: 'minecraft:stone' })) }] }];

test('void uses the entire build height without changing automatic flat exports', () => {
  assert.equal(preflightFlatWorld(spec, stamps(0)).baseY, 64);
  assert.equal(preflightFlatWorld(spec, stamps(0, 383)).baseY, -64);
  assert.throws(() => preflightFlatWorld(spec, stamps(0, 384)), { code: 'WORLD_HEIGHT' });
  assert.equal(preflightFlatWorld({ ...spec, preset: 'auto' }, stamps(0, 256)).preset, 'classic');
});

async function readVoid(builds) {
  const files = new Map();
  const index = await writeFlatWorld(spec, builds, { file: (name, bytes) => files.set(name, bytes), close() {} });
  const { Data } = (await read(gunzipSync(files.get('level.dat')))).data;
  assert.equal(Number(Data.DataVersion), 3465);
  const { settings } = Data.WorldGenSettings.dimensions['minecraft:overworld'].generator;
  assert.equal(settings.biome, 'minecraft:the_void');
  assert.deepEqual(settings.layers.map(l => l.block), ['minecraft:air']);
  const blocks = new Map();
  for (const [name, bytes] of files) {
    if (!name.endsWith('.mca')) continue;
    const header = new DataView(bytes.buffer, bytes.byteOffset);
    for (let slot = 0; slot < 1024; slot++) {
      const offset = (header.getUint32(slot * 4) >>> 8) * 4096;
      if (!offset) continue;
      const { data: chunk } = await read(inflateSync(bytes.subarray(offset + 5, offset + 4 + header.getUint32(offset))));
      assert.equal(name, `region/r.${Math.floor(chunk.xPos / 32)}.${Math.floor(chunk.zPos / 32)}.mca`);
      assert.equal(slot, (chunk.xPos & 31) + (chunk.zPos & 31) * 32);
      for (const { Y, biomes, block_states: { palette, data } } of chunk.sections) {
        assert.equal(biomes.palette[0], 'minecraft:the_void');
        for (let i = 0; i < 4096; i++) {
          const id = data ? Number((data[i >> 4] >> BigInt(4 * (i & 15))) & 15n) : 0;
          if (palette[id].Name === 'minecraft:air') continue;
          const pos = [chunk.xPos * 16 + (i & 15), Y * 16 + (i >> 8), chunk.zPos * 16 + ((i >> 4) & 15)];
          blocks.set(pos.join(','), palette[id].Name);
        }
      }
    }
  }
  assert.deepEqual([+Data.SpawnX, +Data.SpawnY, +Data.SpawnZ], [index.spawn.x, index.spawn.y, index.spawn.z]);
  return { index, blocks };
}

test('full-height void build preserves both vertical limits', async () => {
  const { index, blocks } = await readVoid(stamps(0, 383));
  const { x, z } = index.stamps[0].bounds.min;
  assert.deepEqual(blocks, new Map([
    [`${x},-64,${z}`, 'minecraft:stone'], [`${x},319,${z}`, 'minecraft:stone'],
  ]));
});

test('void export preserves fixed placements across region boundaries', async () => {
  const origin = { x: 0, y: 0, z: 0 };
  const { blocks } = await readVoid([0, 512].map(x => ({ ...stamps(0)[0], id: String(x),
    anchor: { local: origin, world: { x, y: 64, z: -6 } } })));
  assert.deepEqual(blocks, new Map([['0,64,-6', 'minecraft:stone'], ['512,64,-6', 'minecraft:stone']]));
});
