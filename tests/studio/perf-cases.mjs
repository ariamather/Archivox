export const oak = "minecraft:oak_planks";
export const paint = "minecraft:stone_bricks";
export const air = "minecraft:air";

const cube = { width: 64, height: 64, length: 64 };
const denseLarge = { width: 192, height: 16, length: 192 };
const shellRoom = { width: 160, height: 32, length: 160 };
const origin = { x: 0, y: 0, z: 0 };
export const cases = [
  { name: "sparse", group: "baseline", size: { width: 128, height: 48, length: 128 }, count: 64_000, pattern: "sparse" },
  { name: "dense", group: "baseline", size: { width: 128, height: 12, length: 128 }, count: 196_608, pattern: "dense" },
  { name: "sparse-large", group: "large", size: { width: 128, height: 60, length: 128 }, count: 180_000, pattern: "sparse" },
  { name: "dense-large", group: "large", size: denseLarge, count: 589_824, pattern: "dense" },
  { name: "empty-64", group: "phase0", size: cube, count: 0, pattern: "empty", initial: air },
  { name: "solid-64", group: "phase0", size: cube, count: 262_144, pattern: "solid" },
  { name: "checkerboard-64", group: "phase0", size: cube, count: 131_072, pattern: "checkerboard" },
  { name: "shell-room", group: "phase0", size: shellRoom, count: 84_455, pattern: "shell" },
  { name: "sparse-high-noise", group: "phase0", size: { width: 128, height: 60, length: 128 }, count: 98_304, pattern: "noise" },
  { name: "one-lever", group: "phase0", size: denseLarge, count: 589_824, pattern: "lever",
    lever: { x: 96, y: 15, z: 96 }, leverState: "minecraft:lever[face=wall,facing=north,powered=false]" },
  { name: "nbt-templates", group: "phase0", extension: "nbt", size: { width: 32, height: 3, length: 32 }, count: 2048,
    pattern: "templates", entityCount: 1024, cell: { x: 0, y: 1, z: 0 },
    initial: "create:copycat_panel[facing=east,waterlogged=false]", initialMaterial: "minecraft:oak_log[axis=x]" },
  { name: "deep-history", group: "phase0", extension: "voxelproj", size: { width: 32, height: 32, length: 32 },
    count: 32_768, pattern: "solid", history: 5_000 },
  // A fresh profile contributes the starter project as the twentieth library row.
  ...Array.from({ length: 19 }, (_, index) => ({
    name: `library-${String(index + 2).padStart(2, "0")}`, group: "library", extension: "voxelproj",
    size: { width: 32, height: 8, length: 32 }, count: 8192, pattern: "dense",
  })),
].map(test => ({ extension: "schem", cell: origin, initial: oak, ...test }));
