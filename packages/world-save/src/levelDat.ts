import { gzipSync } from "fflate";
import { Float32, Int32, write, type CompoundTag } from "nbtify";
import { JAVA_1201_DATA_VERSION, JAVA_NBT } from "@voxel-studio/schematic/nbt";
import type { Entrance } from "./layout.ts";
import type { FlatTerrain } from "./terrain.ts";

export async function levelDat(levelName: string, seed: bigint, terrain: FlatTerrain, spawn: Entrance, now: number,
    biome = "minecraft:plains", rules: Record<string, boolean | number> = {}) {
  const version = new Int32(JAVA_1201_DATA_VERSION);
  const zero = new Int32(0);
  const dimensions = {
    "minecraft:overworld": {
      type: "minecraft:overworld", generator: { type: "minecraft:flat", settings: {
        biome, features: false, lakes: false, structure_overrides: [],
        layers: terrain.layers.map(({ block, height }) => ({ block, height: new Int32(height) })),
      } },
    },
    "minecraft:the_nether": {
      type: "minecraft:the_nether", generator: { type: "minecraft:noise", settings: "minecraft:nether",
        biome_source: { type: "minecraft:multi_noise", preset: "minecraft:nether" } },
    },
    "minecraft:the_end": {
      type: "minecraft:the_end", generator: { type: "minecraft:noise", settings: "minecraft:end",
        biome_source: { type: "minecraft:the_end" } },
    },
  };
  const Data: CompoundTag = {
    DataVersion: version, version: new Int32(19133), Version: { Id: version, Name: "1.20.1", Series: "main", Snapshot: false },
    LevelName: levelName, GameType: new Int32(1), Difficulty: false, DifficultyLocked: false, hardcore: false,
    allowCommands: true, initialized: true, Time: 0n, DayTime: 6000n, LastPlayed: BigInt(now),
    raining: false, thundering: false, rainTime: zero, thunderTime: zero, clearWeatherTime: zero,
    SpawnX: new Int32(spawn.x), SpawnY: new Int32(spawn.y), SpawnZ: new Int32(spawn.z), SpawnAngle: new Float32(spawn.yaw),
    GameRules: {
      doDaylightCycle: "false", doWeatherCycle: "false", doMobSpawning: "false", doTraderSpawning: "false",
      doPatrolSpawning: "false", doInsomnia: "false", doFireTick: "false", mobGriefing: "false",
      spawnRadius: "0", randomTickSpeed: "0",
      ...Object.fromEntries(Object.entries(rules).sort().map(([key,value]) => [key,String(value)])),
    },
    enabled_features: ["minecraft:vanilla"], DataPacks: { Enabled: ["vanilla"], Disabled: [] },
    DragonFight: { NeedsStateScanning: true, DragonKilled: false, PreviouslyKilled: false },
    WorldGenSettings: { seed, generate_features: false, bonus_chest: false, dimensions },
  };
  return gzipSync(await write({ Data }, { ...JAVA_NBT, rootName: "" }), { mtime: 0 });
}
