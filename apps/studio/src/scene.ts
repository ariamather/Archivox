import { blockFaceColor } from "./blockColors.ts";
import type { SceneBlock } from "../../../packages/core/src/index";
import type { PlotSize } from "../../../packages/agent-tools/src/planGrowth.ts";

export type Size = { width: number; height: number; length: number };

export const air = "minecraft:air";
export const palette = ([
  ["minecraft:stone_bricks", "石砖"],
  ["minecraft:cobblestone", "圆石"],
  ["minecraft:spruce_planks", "云杉木板"],
  ["minecraft:oak_planks", "橡木木板"],
  ["minecraft:stripped_spruce_log[axis=y]", "去皮云杉原木"],
  ["minecraft:glass", "玻璃"],
  ["minecraft:bricks", "红砖"],
  ["minecraft:lantern[hanging=false,waterlogged=false]", "灯笼"],
  ["minecraft:grass_block[snowy=false]", "草方块"],
  ["minecraft:spruce_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]", "云杉楼梯朝东"],
  ["minecraft:spruce_stairs[facing=west,half=bottom,shape=straight,waterlogged=false]", "云杉楼梯朝西"],
] as const).map(([id, name]) => [id, name, blockFaceColor(id)] as const);

export function material(state: string): { name: string; color: string } {
  const match = palette.find(([id]) => id === state) ?? palette.find(([id]) => id.split("[")[0] === state.split("[")[0]);
  return { name: match?.[1] ?? state.split("[", 1)[0].replace(/^minecraft:/, ""), color: blockFaceColor(state) };
}

export const demoSize: Size = { width: 19, height: 12, length: 17 };

export function newProjectSize(): PlotSize {
  return { width: 100, height: 100, length: 100 };
}

export function cabin(): SceneBlock[] {
  const blocks = new Map<string, SceneBlock>();
  const set = (x: number, y: number, z: number, state: string) => blocks.set(`${x},${y},${z}`, { x, y, z, state });
  for (let x = 5; x <= 13; x++) {
    for (let z = 4; z <= 12; z++) {
      const edge = x === 5 || x === 13 || z === 4 || z === 12;
      set(x, 0, z, edge ? palette[0][0] : palette[3][0]);
      if (!edge) continue;
      for (let y = 1; y <= 3; y++) {
        const corner = (x === 5 || x === 13) && (z === 4 || z === 12);
        const window = y === 2 && ((x === 5 || x === 13) ? z === 7 || z === 8 : x === 7 || x === 11);
        if (x === 9 && z === 12 && y < 3) continue;
        set(x, y, z, corner ? palette[4][0] : window ? palette[5][0] : palette[2][0]);
      }
    }
  }
  for (let x = 4; x <= 14; x++) {
    for (let z = 3; z <= 13; z++) {
      const y = 4 + Math.min(x - 4, 14 - x);
      set(x, y, z, x < 9 ? palette[9][0] : x > 9 ? palette[10][0] : palette[2][0]);
    }
  }
  for (let y = 1; y <= 8; y++) set(12, y, 6, palette[6][0]);
  for (let z = 13; z <= 15; z++) set(9, 0, z, palette[1][0]);
  set(7, 1, 12, palette[7][0]);
  set(11, 1, 12, palette[7][0]);
  return [...blocks.values()];
}
