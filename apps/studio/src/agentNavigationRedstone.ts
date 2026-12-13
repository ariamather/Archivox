import type { Position, SceneBlock } from "../../../packages/core/src/index.ts";

export type RedstoneDelta = readonly [number, number, number];
export const redstoneCellKey = ({ x, y, z }: Position) => `${x},${y},${z}`;
export const moveRedstoneCell = ({ x, y, z }: Position, [dx, dy, dz]: RedstoneDelta): Position =>
  ({ x: x + dx, y: y + dy, z: z + dz });
export const cardinalMoves = [[0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0], [0, 1, 0], [0, -1, 0]] as const;
export const redstoneBlockName = (state: string) => state.split("[", 1)[0].replace(/^minecraft:/u, "");
const fixed = /^(?:air|bedrock|obsidian|crying_obsidian|reinforced_deepslate|respawn_anchor|barrier|light|end_portal(?:_frame)?|end_gateway|nether_portal|piston_head|moving_piston|structure_block|structure_void|jigsaw|\w*command_block|\w*anvil|grindstone|enchanting_table|daylight_detector|\w*sculk_(?:sensor|shrieker|catalyst)|suspicious_(?:sand|gravel)|\w*_sign|\w*_shelf|crafter|creaking_heart)$/u;
const breakable = /^(?:redstone_wire|lever|repeater|comparator|tripwire(?:_hook)?|\w*torch|\w*_button|\w*pressure_plate|\w*_door|\w*_bed|\w*carpet|\w*leaves|\w*sapling|\w*_candle(?:_cake)?|\w*lantern|short_grass|tall_grass|fern|large_fern|snow|lily_pad|seagrass|tall_seagrass|kelp(?:_plant)?|scaffolding|cobweb|dragon_egg|ladder|vine|cactus|sugar_cane|bamboo|sea_pickle|flower_pot|potted_\w+|\w*_rail|rail)$/u;
const unmovableContainers = /^(?:\w*_)?chest$|(?:furnace|barrel|hopper|dropper|dispenser|spawner|chiseled_bookshelf|lectern|brewing_stand|beacon|conduit|decorated_pot|campfire|jukebox|beehive|bee_nest|vault)$/u;
const adhesive = (name: string) => name === "slime_block" || name === "honey_block";
const replaceable = /^(?:air|void_air|cave_air|water|lava)$/u;

function unmovable(block: SceneBlock) {
  const id = redstoneBlockName(block.state);
  return Boolean(block.entity || fixed.test(id) || unmovableContainers.test(id) ||
    /^(?:sticky_)?piston$/u.test(id) && /(?:\[|,)extended=true(?:,|\])/u.test(block.state));
}

type Move = { start: string; block: SceneBlock; to: Position };

/** Resolve a piston move before changing the trial grid. Adhesive neighbors
 * use the same 12-block budget as the column in front of the piston. */
export function planPistonMove(world: ReadonlyMap<string, SceneBlock>, start: Position, push: RedstoneDelta,
  piston: Position, inside: (cell: Position) => boolean, pulling = false) {
  const moves = new Map<string, Move>(), broken = new Set<string>();
  const pistonKey = redstoneCellKey(piston);
  const sideMoves = cardinalMoves.filter(delta => delta[0] * push[0] + delta[1] * push[1] + delta[2] * push[2] === 0);
  function gather(cell: Position, sideways = false, attachedTo = ""): boolean {
    const key = redstoneCellKey(cell);
    if (key === pistonKey) return sideways;
    const block = world.get(key);
    if (!block) return inside(cell) || sideways;
    const name = redstoneBlockName(block.state);
    if (replaceable.test(name)) return true;
    if (attachedTo && adhesive(name) && name !== attachedTo) return true;
    if (unmovable(block)) return sideways;
    if (name.endsWith("glazed_terracotta") && (pulling || sideways)) return sideways;
    if (breakable.test(name)) {
      if (!pulling && !sideways) broken.add(key);
      return sideways || !pulling;
    }
    if (moves.has(key)) return true;
    if (moves.size === 12) return false;
    const to = moveRedstoneCell(cell, push);
    if (!inside(to)) return false;
    moves.set(key, { start: key, block, to });
    if (!gather(to)) return false;
    return !adhesive(name) || sideMoves.every(delta => gather(moveRedstoneCell(cell, delta), true, name));
  }
  return gather(start) ? { moves: [...moves.values()], broken } : undefined;
}
