import assert from "node:assert/strict";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { unzipSync } from "fflate";
import { Int32, read, write } from "nbtify";
import { encodeAgentExport } from "../src/agent-export.ts";
import { decodeBlueprint, encodeBlueprint } from "../src/exchange.ts";
import { createSchematic } from "../src/index.ts";

const targets = [
  ["26.3", 5023, 3, 7], ["26.1", 4786, 3, 7], ["1.21.9", 4554, 3, 7],
  ["1.21.5", 4325, 3, 7], ["1.21.4", 4189, 3, 6], ["1.21", 3953, 3, 6],
  ["1.20.3", 3698, 2, 6], ["1.20.1", 3465, 2, 6], ["1.20", 3463, 2, 5], ["1.19", 3105, 2, 5],
  ["1.17", 2724, 2, 5], ["1.16", 2566, 2, 5], ["1.13", 1631, 1, 4],
];
const document = { ...createSchematic({ width: 24, height: 24, length: 24 }), offset: [-8, 10, 2] };
const positions = [
  [3, 4, 5, "stone"], [4, 4, 5, "black_concrete_stairs[facing=east,waterlogged=true]"],
  [5, 4, 5, "oak_stairs[facing=west,waterlogged=true]"], [7, 6, 8, "oak_leaves[waterlogged=true]"],
  [8, 5, 7, "short_grass"], [8, 6, 8, "iron_chain[axis=z]"], [8, 7, 8, "water"],
  [7, 6, 9, "note_block[note=7]"], [6, 6, 9, "red_bed[facing=west]"], [5, 6, 9, "bell[facing=north]"],
  [9, 6, 9, "potted_poppy"],
];
const blocks = positions.map(([x, y, z, state]) => ({ x, y, z, state: "minecraft:" + state }));
const options = { title: "Export proof", revision: 27 };
const text = new TextDecoder();
const plain = value => value.valueOf();
const origin = [3, 4, 5];
const dims = [7, 4, 5];
const toJavaIndex = ([x, y, z]) => x + dims[0] * (z + dims[2] * y);

async function javaNbt(bytes) {
  assert.deepEqual([...bytes.subarray(0, 2)], [0x1f, 0x8b]);
  return read(gunzipSync(bytes), { endian: "big", rootName: true });
}

function spongeCells(container) {
  const palette = new Map(Object.entries(container.Palette).map(([state, index]) => [Number(index), state]));
  const cells = [];
  let value = 0;
  let shift = 0;
  for (const byte of container.Data ?? container.BlockData) {
    value |= (byte & 0x7f) << shift;
    if (byte & 128) {
      shift += 7;
    } else {
      assert(palette.has(value));
      cells.push(palette.get(value));
      value = shift = 0;
    }
  }
  assert.equal(shift, 0);
  return cells;
}

function litematicaCells(palette, words, volume) {
  const bits = Math.max(2, Math.ceil(Math.log2(palette.length)));
  const mask = (1n << BigInt(bits)) - 1n;
  const states = palette.map(({ Name, Properties }) => {
    const properties = Object.entries(Properties ?? {}).sort(([a], [b]) => a.localeCompare(b));
    return Name + (properties.length ? "[" + properties.map(([key, value]) => `${key}=${value}`).join(",") + "]" : "");
  });
  assert.equal(words.length, Math.ceil(bits * volume / 64));
  return Array.from({ length: volume }, (_, i) => {
    const bitIndex = i * bits;
    const word = Math.floor(bitIndex / 64);
    const bit = BigInt(bitIndex % 64);
    const lower = BigInt.asUintN(64, words[word]) >> bit;
    const upper = BigInt.asUintN(64, words[word + 1] ?? 0n) << (64n - bit);
    const id = Number((lower | upper) & mask);
    assert(id < states.length);
    return states[id];
  });
}

function expectedJavaCells(targetIndex) {
  const fixture = new Array(dims.reduce((a,b) => a*b)).fill("minecraft:air");
  const target = targets[targetIndex][0];
  for (const [x, y, z, block] of positions) {
    let state = block;
    if (block === "black_concrete_stairs[facing=east,waterlogged=true]" && targetIndex) state = "black_concrete";
    if (block === "short_grass" && targetIndex > 6) state = "grass";
    if (block === "iron_chain[axis=z]" && targetIndex > 2) state = target === "1.13" ? "iron_bars" : "chain[axis=z]";
    if (block === "oak_leaves[waterlogged=true]") state = ["1.17", "1.16", "1.13"].includes(target)
      ? "oak_leaves[persistent=true]" : "oak_leaves[persistent=true,waterlogged=true]";
    if (block === "water") state = "water[level=0]";
    if (block === "bell[facing=north]" && target === "1.13") state = "air";
    fixture[toJavaIndex([x - origin[0], y - origin[1], z - origin[2]])] = "minecraft:" + state;
  }
  return fixture;
}

test("each Java release writes Sponge and Litematic cells, version metadata and distinct origins", async () => {
  for (const [index, [version, dataVersion, sponge, litematica]] of targets.entries()) {
    const expected = expectedJavaCells(index);
    const substitutions = {
      ...(index ? { [positions[1][3]]: "minecraft:black_concrete" } : {}),
      ...(version === "1.13" ? { "iron_chain[axis=z]": "minecraft:iron_bars", "bell[facing=north]": "minecraft:air" } : {}),
    };
    const s = await encodeAgentExport("schem", document, blocks, { ...options, version });
    assert.equal(s.version, version);
    assert.deepEqual(s.replaced, substitutions);
    const spongeData = await javaNbt(s.bytes);
    assert.equal(spongeData.rootName, sponge === 3 ? "" : "Schematic");
    const root = spongeData.data.Schematic ?? spongeData.data;
    assert.equal(Number(root.Version), sponge);
    assert.equal(root.DataVersion?.valueOf(), sponge === 1 ? undefined : dataVersion);
    assert.equal(root.Metadata.Name, options.title);
    assert.equal(root.Metadata.Author, "Archivox");
    assert.deepEqual([root.Width, root.Height, root.Length].map(Number), dims);
    assert.deepEqual(Array.from(root.Offset), [-5, 14, 7]);
    assert.deepEqual(spongeCells(root.Blocks ?? root), expected, version);
    if (sponge !== 3) {
      const entities = sponge === 1 ? root.TileEntities : root.BlockEntities;
      assert.deepEqual(Array.from(entities), []);
      assert.equal(Number(root.PaletteMax), Object.keys(root.Palette).length);
    }

    const l = await encodeAgentExport("litematic", document, blocks, { ...options, version });
    assert.deepEqual(l.replaced, substitutions);
    const { data: tags } = await javaNbt(l.bytes);
    assert.equal(Number(tags.Version), litematica);
    assert.equal(tags.SubVersion?.valueOf(), litematica >= 6 ? 1 : undefined);
    assert.equal(Number(tags.MinecraftDataVersion), dataVersion);
    assert.equal(Number(tags.Metadata.RegionCount), 1);
    assert.equal(Number(tags.Metadata.TotalBlocks), expected.filter(block => block !== "minecraft:air").length);
    const region = tags.Regions[options.title];
    assert.deepEqual(Object.values(region.Position).map(plain), [0, 0, 0]);
    assert.deepEqual(Object.values(region.Size).map(plain), dims);
    assert.deepEqual(litematicaCells(region.BlockStatePalette, region.BlockStates, expected.length), expected, version);
    assert.equal((await decodeBlueprint("litematic", l.bytes)).blocks.length, Number(tags.Metadata.TotalBlocks));
  }
});

test("omitting the Java release selects 1.20.1 and inherits its block substitutions", async () => {
  const scene = [{ x: 0, y: 0, z: 0, state: "minecraft:tuff_stairs" }];
  for (const format of ["schem", "litematic"]) {
    const out = await encodeAgentExport(format, document, scene, options);
    assert.equal(out.version, "1.20.1");
    assert.deepEqual(out.replaced, { tuff_stairs: "minecraft:andesite_stairs" });
    const { data } = await javaNbt(out.bytes);
    assert.equal(Number(data.Version), format === "schem" ? 2 : 6);
    assert.equal(Number(data.DataVersion ?? data.MinecraftDataVersion), 3465);
  }
});

test("Sponge v1 and v2 flatten optional entity Data and preserve the cropped positions", async () => {
  const entity = { Id: "fixture:container", Pos: new Int32Array([7, 8, 9]) };
  const invalid = await write({ ...entity, Data: "invalid" }, { rootName: "", endian: "big" });
  const scene = await Promise.all([entity, { ...entity, Data: { Count: new Int32(7) } }].map(async (tag, i) => ({
    x: 7 + i, y: 8, z: 9, state: "fixture:container", entity: await write(tag, { rootName: "", endian: "big" }),
  })));
  for (const version of ["1.13", "1.20.1"]) {
    const out = await encodeAgentExport("schem", document, scene, { ...options, version });
    const { data } = await javaNbt(out.bytes);
    const entities = Array.from(data.TileEntities ?? data.BlockEntities);
    assert.deepEqual(entities, [
      { Id: entity.Id, Pos: new Int32Array([0, 0, 0]) },
      { Id: entity.Id, Pos: new Int32Array([1, 0, 0]), Count: new Int32(7) },
    ]);
    await assert.rejects(encodeAgentExport("schem", document, [{ ...scene[0], entity: invalid }], { ...options, version }),
      /Block entity Data must be an NBT compound/i);
  }
});

test("both Java 1.20.1 exports use that release's property keys and enum values after renaming", async () => {
  const heads = ["skeleton_skull", "wither_skeleton_skull", "zombie_head", "player_head", "creeper_head", "dragon_head", "piglin_head"];
  const states = ["barrier[waterlogged=true]", ...heads.flatMap(head => [
    head + "[powered=true,rotation=3]", head.replace(/_(head|skull)$/, "_wall_$1") + "[facing=south,powered=false]",
  ]), "iron_chain[axis=z,waterlogged=true]", "fixture:barrier[waterlogged=true]", "copper_block"];
  const scene = states.map((state, x) => ({ state, x, y: 0, z: 0 }));
  scene.push({ state: "note_block[note=7]", x: states.length - 1, y: 1, z: 0 });
  for (const format of ["schem", "litematic"]) {
    for (const version of [undefined, "1.20.1", "26.3"]) {
      const out = await encodeAgentExport(format, document, scene, { ...options, version });
      const { blocks } = await decodeBlueprint(format, out.bytes);
      const newest = version === "26.3";
      const expected = states.map(state => {
        if (state.includes(":")) return state;
        if (!newest) state = state.replace("barrier[waterlogged=true]", "barrier").replace("powered=true,", "")
          .replace(",powered=false", "").replace("iron_chain", "chain");
        return "minecraft:" + state;
      });
      assert.deepEqual(blocks.filter(b => b.y === 0).sort((a, b) => a.x - b.x).map(b => b.state), expected);
      assert.equal(blocks.find(b => b.y === 1).state,
        newest ? "minecraft:note_block[instrument=trumpet,note=7]" : "minecraft:note_block[note=7]");
    }
  }
});

test("only Sponge stores and range-checks the translated source origin", async () => {
  const max = 0x7fff_ffff;
  const plot = { ...document, offset: [max - 1, max - 1, max - 1] };
  const stone = { x: 1, y: 1, z: 1, state: "minecraft:stone" };
  const atLimit = await encodeAgentExport("schem", plot, [stone], options);
  assert.deepEqual(Array.from((await javaNbt(atLimit.bytes)).data.Offset), [max, max, max]);
  const overflow = { ...plot, offset: [max, max, max] };
  await assert.rejects(encodeAgentExport("schem", overflow, [stone], options), /32 位坐标/);
  const lite = await encodeAgentExport("litematic", overflow, [stone], options);
  assert.deepEqual((await decodeBlueprint("litematic", lite.bytes)).offset, [0, 0, 0]);
  const structure = await encodeAgentExport("mcstructure", overflow, [stone], options);
  assert.equal((await readBedrock(structure.bytes)).blockAt(0, 0, 0).name, stone.state);
  const pack = await encodeAgentExport("mcpack", overflow, [stone], options);
  const [entry] = Object.entries(unzipSync(pack.bytes)).filter(([path]) => path.endsWith(".mcstructure"));
  assert.equal((await readBedrock(entry[1])).blockAt(0, 0, 0).name, stone.state);
});

test("old Java wall and leaf conversions preserve custom namespaces", async () => {
  const states = ["minecraft:cobblestone_wall[east=none,north=tall]", "fixture:marble_wall[east=none,north=tall]",
    "minecraft:oak_leaves[waterlogged=true]", "fixture:maple_leaves[waterlogged=true]"];
  const scene = states.map((state, x) => ({ x, y: 0, z: 0, state }));
  const out = await encodeAgentExport("schem", document, scene, { ...options, version: "1.13" });
  const { data } = await javaNbt(out.bytes);
  assert.deepEqual(spongeCells(data), [
    "minecraft:cobblestone_wall[east=false,north=true]", states[1], "minecraft:oak_leaves[persistent=true]", states[3],
  ]);
});

test("binary exports limit the occupied box and validate every source coordinate before cropping", async () => {
  const plot = { ...document, size: { width: 200, height: 100, length: 200 } };
  const stone = { x: 180, y: 82, z: 145, state: "minecraft:stone" };
  const air = { x: 0, y: 0, z: 0, state: "minecraft:air" };
  for (const format of ["schem", "litematic", "mcpack", "mcstructure"]) {
    const out = await encodeAgentExport(format, plot, [stone, air], options);
    if (format === "schem" || format === "litematic") {
      const decoded = await decodeBlueprint(format, out.bytes);
      assert.deepEqual(decoded.size, { width: 1, height: 1, length: 1 });
      assert.deepEqual(decoded.blocks, [{ ...stone, x: 0, y: 0, z: 0 }]);
      assert.deepEqual(decoded.offset, format === "schem" ? [172, 92, 147] : [0, 0, 0]);
    } else {
      assert.deepEqual(out.size, [1, 1, 1]);
    }
    await assert.rejects(encodeAgentExport(format, plot, [stone, { ...air, state: stone.state }], options), /100 万格/);
    for (const invalid of [{ ...stone, x: 200 }, { ...stone, y: 0.5 }, { ...air, z: -1 }]) {
      await assert.rejects(encodeAgentExport(format, plot, [stone, invalid], options), /超出建筑范围/);
    }
    await assert.rejects(encodeAgentExport(format, plot, [stone, { ...stone, state: air.state }], options), /重复/);
  }
  for (const format of ["json", "mcfunction"]) {
    await assert.rejects(encodeAgentExport(format, plot, [stone], options), /100 万格/);
  }
});

function simulateFunction(bytes, initial = new Map()) {
  const points = new Map(initial);
  const placements = [];
  const numbers = tokens => tokens.map(value => Number(value.slice(1)));
  for (const line of text.decode(bytes).split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const [command, ...tokens] = line.split(" ");
    const from = numbers(tokens.slice(0, 3));
    const to = command === "fill" ? numbers(tokens.slice(3, 6)) : from;
    const state = tokens.at(-1);
    assert(["fill","setblock"].includes(command));
    placements.push({ command, from, to, state });
    assert(to.reduce((prod, coordinate, axis) => prod * (coordinate - from[axis] + 1), 1) <= 32_768);
    for (let x = from[0]; x <= to[0]; x++) for (let y = from[1]; y <= to[1]; y++) for (let z = from[2]; z <= to[2]; z++) {
      if (state === "minecraft:air") points.delete(`${x},${y},${z}`);
      else points.set(`${x},${y},${z}`, state);
    }
  }
  return { points, placements };
}

test("JSON and mcfunction preserve plot dimensions and modern states even when given a legacy release", async () => {
  const custom = { x: 20, y: 20, z: 20, state: "fixture:stone_lamp[powered=false]" };
  const scene = [...blocks, custom];
  const spawn = { x: 3, y: 5, z: 5, facing: "north" };
  const json = await encodeAgentExport("json", document, scene, { ...options, version: "1.13", clearVolume: true, spawn });
  assert.deepEqual(JSON.parse(text.decode(json.bytes)), {
    format: "genmcp-build", version: 1, target: "Minecraft Java 1.21.1+",
    build: { name: "Export proof", size: { x:24, y:24, z:24 }, revision: 27,
      blocks: [...positions, [20,20,20,custom.state]], spawn },
  });
  assert(json.warnings.some(line => line.includes(custom.state)));
  const existing = new Map([["1,1,1", "minecraft:dirt"], ["23,23,23", "minecraft:dirt"], ["24,24,24", "minecraft:dirt"]]);
  const expected = new Map(scene.map(({ x, y, z, state }) => [`${x},${y},${z}`, state
    .replace("oak_leaves[", "oak_leaves[persistent=true,").replace(/^minecraft:water$/, "minecraft:water[level=0]")]));
  for (const clearVolume of [false, true]) {
    const fn = await encodeAgentExport("mcfunction", document, scene, { ...options, version: "1.13", clearVolume });
    assert.match(text.decode(fn.bytes), /^# Archivox • Minecraft Java 1\.21\.1\+/);
    const { points, placements } = simulateFunction(fn.bytes, existing);
    assert.deepEqual(points, new Map([...(clearVolume ? [["24,24,24","minecraft:dirt"]] : existing), ...expected]));
    assert.equal(placements.at(-1).state, "minecraft:water[level=0]");
    if (clearVolume) assert.deepEqual(placements[0], {command:"fill", from:[0,0,0], to:[23,23,23], state:"minecraft:air"});
  }
});

test("game exports derive note instruments from the material below and a mob head above", async () => {
  const scene = [
    { x: 2, y: 2, z: 2, state: "minecraft:gold_block" },
    { x: 2, y: 3, z: 2, state: "minecraft:note_block[note=5]" },
    { x: 3, y: 2, z: 2, state: "minecraft:stone" },
    { x: 3, y: 3, z: 2, state: "minecraft:note_block[instrument=harp,note=7]" },
    { x: 3, y: 4, z: 2, state: "minecraft:creeper_head" },
  ];
  const fn = await encodeAgentExport("mcfunction", document, scene, options);
  const { points } = simulateFunction(fn.bytes);
  assert.equal(points.get("2,3,2"), "minecraft:note_block[instrument=bell,note=5]");
  assert.equal(points.get("3,3,2"), "minecraft:note_block[instrument=creeper,note=7]");
  for (const format of ["schem", "litematic"]) {
    const binary = await encodeAgentExport(format, document, scene, options);
    const noteBlocks = (await decodeBlueprint(format, binary.bytes)).blocks.filter(block => block.y === 1);
    assert.deepEqual(noteBlocks.map(block => block.state), [points.get("2,3,2"), points.get("3,3,2")]);
  }
  const json = await encodeAgentExport("json", document, scene, options);
  assert.equal(JSON.parse(text.decode(json.bytes)).build.blocks[1][3], "note_block[note=5]");
});

async function readBedrock(bytes) {
  const { rootName, data } = await read(bytes, { endian: "little", rootName: true, bedrockLevel: false });
  assert.equal(rootName, "");
  const { size, structure, structure_world_origin, format_version } = data;
  assert.equal(Number(format_version), 1);
  assert.deepEqual(structure_world_origin.map(Number), [0,0,0]);
  const dims = size.map(Number);
  const palette = structure.palette.default.block_palette;
  assert(palette.every(block => Number(block.version) === 18168865));
  const cells = structure.block_indices.map(row => row.map(value => {
    const id = Number(value);
    if (id === -1) return null;
    assert(id >= 0 && id < palette.length);
    return palette[id];
  }));
  assert(cells.every(layer => layer.length === dims[0] * dims[1] * dims[2]));
  const indexAt = (x,y,z) => z + dims[2] * (y + dims[1] * x);
  const blockAt = (x,y,z,layer = 0) => cells[layer][indexAt(x,y,z)];
  const entities = structure.palette.default.block_position_data;
  const entityAt = (x,y,z) => entities[String(indexAt(x,y,z))]?.block_entity_data;
  return { dims, cells, blockAt, entityAt };
}

test("Bedrock raw structure writes explicit air, substitutions, water and block entities", async () => {
  const out = await encodeAgentExport("mcstructure", document, blocks, { ...options, clearVolume:true });
  assert.deepEqual(out.size, dims);
  assert.deepEqual(out.replaced, { [positions[1][3]]: "minecraft:black_concrete[]" });
  const r = await readBedrock(out.bytes);
  assert.deepEqual(r.dims, dims);
  assert.equal(r.blockAt(0,0,0).name, "minecraft:stone");
  assert.equal(r.blockAt(0,0,1).name, "minecraft:air");
  assert.equal(r.blockAt(1,0,0).name, "minecraft:black_concrete");
  assert.equal(r.blockAt(1,0,0,1), null);
  assert.equal(r.blockAt(2,0,0).name, "minecraft:oak_stairs");
  assert.equal(Number(r.blockAt(2,0,0).states.weirdo_direction), 1);
  assert.equal(r.blockAt(2,0,0,1).name, "minecraft:water");
  assert.equal(Number(r.blockAt(4,2,3).states.persistent_bit), 1);
  assert.equal(r.cells[0].filter(block => block.name !== "minecraft:air").length, blocks.length);
  assert.equal(r.entityAt(4,2,4).id, "Music");
  assert.equal(Number(r.entityAt(4,2,4).note), 7);
  assert.deepEqual([r.entityAt(4,2,4).x, r.entityAt(4,2,4).y, r.entityAt(4,2,4).z].map(Number), [4,2,4]);
  assert.equal(r.entityAt(3,2,4).id, "Bed");
  assert.equal(r.entityAt(6,2,4).PlantBlock.name, "minecraft:poppy");
  await assert.rejects(encodeAgentExport("mcstructure", document, [{ x: 0,y: 0,z: 0,state:"fixture:unknown" }], options),
    /No Bedrock block for fixture:unknown/);
});

test("Bedrock pack covers every shard with relative placement and cropped edge sizes", async () => {
  const examples = [
    { size: { width:144, height:24, length:144 }, end:[138,8,136], limits:[3,1,3] },
    { size: { width:80, height:400, length:10 }, end:[70,391,7], limits:[2,2,1] },
  ];
  for (const { size, end, limits } of examples) {
    const fixture = createSchematic(size);
    const [x,y,z] = end;
    const input = [{x:5,y:6,z:7,state:"minecraft:stone"}, {x,y,z,state:"minecraft:oak_stairs[facing=east,waterlogged=true]"}];
    await assert.rejects(encodeAgentExport("mcstructure", fixture, input, options), /Export the .mcpack/);
    const out = await encodeAgentExport("mcpack", fixture, input, options);
    const zip = unzipSync(out.bytes);
    const manifest = JSON.parse(text.decode(zip["manifest.json"]));
    assert.equal(manifest.format_version, 2);
    assert.equal(manifest.modules[0].type, "data");
    assert.equal(manifest.header.name, "Archivox · Export proof");
    assert.deepEqual(manifest.header.min_engine_version, [1,21,60]);
    const basename = out.command.slice("/function genmc/".length);
    const script = text.decode(zip[`functions/genmc/${basename}.mcfunction`]);
    assert.match(script, /^# Archivox · Export proof/);
    const directives = script.split("\n").filter(line => line.startsWith("structure load "));
    assert.equal(directives.length, limits[0] * limits[1] * limits[2]);
    const found = {};
    let i = 0;
    for (let gx=0; gx<limits[0]; gx++) for (let gy=0; gy<limits[1]; gy++) for (let gz=0; gz<limits[2]; gz++) {
      const name = `${basename}_${gx}_${gy}_${gz}`;
      const offset = [64*gx,384*gy,64*gz];
      assert.equal(directives[i], `structure load "genmc:${name}" ${offset.map(n=>`~${n}`).join(" ")}`);
      assert.equal(out.structures[i++], "genmc:" + name);
      const r = await readBedrock(zip[`structures/genmc/${name}.mcstructure`]);
      assert.deepEqual(r.dims, [64,384,64].map((n,axis)=>Math.min(n,out.size[axis]-offset[axis])));
      for (let x=0; x<r.dims[0]; x++) for (let y=0; y<r.dims[1]; y++) for (let z=0; z<r.dims[2]; z++) {
        const name = r.blockAt(x,y,z).name;
        if (name !== "minecraft:air") found[[x+offset[0],y+offset[1],z+offset[2]]] = [name,r.blockAt(x,y,z,1)?.name ?? null];
      }
    }
    assert.deepEqual(found, {
      "0,0,0": ["minecraft:stone",null],
      [[x-5,y-6,z-7]]: ["minecraft:oak_stairs","minecraft:water"],
    });
  }
  const single = await encodeAgentExport("mcpack", document, blocks, options);
  assert.deepEqual(single.structures, [single.command.replace("/function genmc/", "genmc:")]);
});

test("legacy ordinary download contracts remain separate from agent exports", async () => {
  const fixture = [{ x:3,y:4,z:5,state:"minecraft:black_concrete_stairs[facing=east]" }];
  const json = await encodeBlueprint("json", document, fixture);
  assert.equal(JSON.parse(text.decode(json.bytes)).build.revision, 0);
  const fn = await encodeBlueprint("mcfunction", document, fixture);
  assert.match(text.decode(fn.bytes), /Minecraft Java 1\.20\.1/);
  assert(fn.warnings.some(line => line.includes("minecraft:black_concrete_stairs")));
  const newFn = await encodeAgentExport("mcfunction", document, fixture, options);
  assert.match(text.decode(newFn.bytes), /setblock ~3 ~4 ~5 minecraft:black_concrete_stairs\[facing=east\]/);
  const empty = await encodeAgentExport("json", document, [], options);
  assert.deepEqual(JSON.parse(text.decode(empty.bytes)).build.blocks, []);
  for (const format of ["schem","litematic","mcstructure","mcpack"]) {
    await assert.rejects(encodeAgentExport(format, document, [], options), /Add blocks/);
  }
});
