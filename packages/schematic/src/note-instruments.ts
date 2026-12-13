import groups from "./data/agent-note-instruments.json" with { type: "json" };

const materials = new Map(Object.entries(groups).flatMap(([instrument, blocks]) => blocks.map(block => [block, instrument] as const)));
const heads = new Map([
  ["zombie_head", "zombie"], ["skeleton_skull", "skeleton"], ["creeper_head", "creeper"],
  ["dragon_head", "dragon"], ["wither_skeleton_skull", "wither_skeleton"], ["piglin_head", "piglin"], ["player_head", "custom_head"],
]);
const air = new Set(["", "air", "cave_air", "void_air"]);
const octaves: Readonly<Record<string, number>> = {
  bass: -2, didgeridoo: -2, guitar: -1, flute: 1, cow_bell: 1, bell: 2, chime: 2, xylophone: 2,
};
const base = (state?: string | null) => state?.split("[", 1)[0]?.replace(/^minecraft:/, "") ?? "";

export function materialNoteInstrument(state?: string | null) {
  return materials.get(base(state)) ?? "harp";
}

export function noteInstrument(above?: string | null, below?: string | null) {
  const cover = base(above);
  const head = heads.get(cover);
  if (head) return { instrument: head, tunable: false };
  return air.has(cover) ? { instrument: materialNoteInstrument(below), tunable: true } : null;
}

export function noteFrequency(note: number, instrument: string) {
  return 185 * 2 ** (note / 12 + (Object.hasOwn(octaves, instrument) ? octaves[instrument]! : 0));
}
