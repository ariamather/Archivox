import { SCENE_PAGE_VOLUME, scenePageCoordsFromKey, type SceneBlock, type Position, type SceneQueryHandle } from "../../../packages/core/src/index.ts";
import { parseBlockState } from "../../../packages/mod-resources/src/blockstates.ts";
import { noteInstrument } from "../../../packages/schematic/src/note-instruments.ts";
import { perf, type PerfSceneToken } from "./perf.ts";
import { cardinalMoves, moveRedstoneCell, planPistonMove, redstoneBlockName, redstoneCellKey,
  type RedstoneDelta } from "./agentNavigationRedstone.ts";

const directions = {
  north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0], up: [0, 1, 0], down: [0, -1, 0],
} as const;
const sides: readonly RedstoneDelta[] = cardinalMoves.slice(0, 4);
const around: readonly RedstoneDelta[] = cardinalMoves;
const sameDirection = (left: RedstoneDelta, right: RedstoneDelta) => left.every((value, index) => value === right[index]);
const adjacent = (position: Position, delta: RedstoneDelta) => redstoneCellKey(moveRedstoneCell(position, delta));

type Kind = "source" | "constant" | "dust" | "repeater" | "comparator" | "lamp" | "note" | "door" | "torch" |
  "observer" | "daylight" | "piston" | "piston_head" | "bulb" | "container" | "rail" | "bell" | "tnt" | "sensor";

function kindOf(id: string): Kind | undefined {
  if (!id.startsWith("minecraft:")) return;
  const name = redstoneBlockName(id);
  if (/^lever$|_button$|_pressure_plate$|^(?:target|tripwire|tripwire_hook|lectern)$/u.test(name)) return "source";
  if (name === "sculk_sensor" || name === "calibrated_sculk_sensor") return "sensor";
  if (/_(?:door|trapdoor|fence_gate)$/u.test(name)) return "door";
  if (/_copper_bulb$|^copper_bulb$/u.test(name)) return "bulb";
  if (/^(?:redstone_)(?:wall_)?torch$/u.test(name)) return "torch";
  if (/^(?:sticky_)?piston$/u.test(name)) return "piston";
  if (/^(?:trapped_)?chest$|^(?:barrel|dropper|dispenser|hopper|chiseled_bookshelf)$/u.test(name)) return "container";
  if (/^(?:powered|activator|detector)_rail$/u.test(name)) return "rail";
  return ({ redstone_block: "constant", redstone_wire: "dust", repeater: "repeater", comparator: "comparator",
    redstone_lamp: "lamp", note_block: "note", observer: "observer", daylight_detector: "daylight",
    piston_head: "piston_head", bell: "bell", tnt: "tnt" } as Record<string, Kind>)[name];
}

type CircuitBlockState = NonNullable<ReturnType<typeof parseBlockState>> & { kind: Kind | undefined };
const blockStates = new Map<string, CircuitBlockState | null>();
function readCircuitState(state: string) {
  const cached = blockStates.get(state);
  if (cached !== undefined) return cached;
  const parsed = parseBlockState(state);
  const result = parsed && { ...parsed, kind: kindOf(parsed.id) };
  if (blockStates.size >= 1024) blockStates.delete(blockStates.keys().next().value!);
  blockStates.set(state, result);
  return result;
}

export function isCircuitCandidate(state: string) { return Boolean(readCircuitState(state)?.kind); }

const isWalkInput = (id: string) => id.endsWith("_pressure_plate") || id === "minecraft:tripwire";
export function isCircuitWalkInput(state: string) {
  const parsed = readCircuitState(state);
  return Boolean(parsed?.kind && isWalkInput(parsed.id));
}

type CircuitScan = Readonly<{ hasCandidates: boolean; stepCells: ReadonlySet<string> }>;
const circuitScans = new WeakMap<readonly SceneBlock[], CircuitScan>();

export function scanCircuit(blocks: readonly SceneBlock[]): CircuitScan {
  const cached = circuitScans.get(blocks);
  if (cached) return cached;
  let candidates: Map<string, boolean> | undefined;
  for (const block of blocks) {
    const parsed = readCircuitState(block.state);
    if (parsed?.kind) {
      candidates ??= new Map();
      candidates.set(redstoneCellKey(block), isWalkInput(parsed.id));
    } else if (candidates?.size) {
      // The simulation uses the last block placed at a coordinate.
      candidates.delete(redstoneCellKey(block));
    }
  }
  const stepCells = new Set<string>();
  if (candidates) for (const [key, walkInput] of candidates) if (walkInput) stepCells.add(key);
  const result = { hasCandidates: Boolean(candidates?.size), stepCells };
  circuitScans.set(blocks, result);
  return result;
}

export function redstoneState(state: string, prop: string, value: string) {
  const match = readCircuitState(state);
  if (!match) return state;
  const fields = { ...match.properties, [prop]: value };
  return match.id + "[" + Object.entries(fields).sort(([a], [b]) => a.localeCompare(b)).map(([field, entry]) => field + "=" + entry).join(",") + "]";
}

type PreviewProperty = "power" | "powered" | "lit";
type Node = { block: SceneBlock; key: string; kind: Kind; id: string; props: Record<string, string>; front: RedstoneDelta;
  delay: number; previewProperty?: PreviewProperty };
function previewProperty(kind: Kind, id: string): PreviewProperty | undefined {
  if (["constant", "piston", "piston_head", "bulb", "door", "container", "tnt"].includes(kind)) return;
  if (kind === "dust" || kind === "daylight" || kind === "sensor" || id.includes("weighted_pressure_plate")) return "power";
  return kind === "lamp" || kind === "torch" ? "lit" : "powered";
}
type Options = { inside?: (position: Position) => boolean; perfToken?: PerfSceneToken };
type Component = { cell: Position; state: string; power: number; lit?: boolean; powered?: boolean; open?: boolean; extended?: boolean };
const solidPowerSources: readonly Kind[] = ["source", "constant", "dust", "repeater", "comparator", "torch", "observer", "daylight", "sensor"];
const openSpace = /^(?:air|cave_air|void_air|water|lava|torch|wall_torch|redstone_wire|short_grass|tall_grass|tripwire)$/u;
const blastResistant = /^(?:obsidian|crying_obsidian|bedrock|barrier|light|end_portal_frame|end_portal|end_gateway|\w*anvil|enchanting_table|ender_chest|respawn_anchor|netherite_block|ancient_debris|reinforced_deepslate|water|lava|bubble_column|\w*command_block|structure_block|jigsaw|moving_piston)$/u;
type PistonMotion = { end: number; blocks: SceneBlock[]; retract: boolean };
type SensorPulse = { arrival: number; cooldown: number; end: number; power: number; frequency: number };
export type CircuitSound = ({ kind: "note"; note: number; instrument: string; tunable: boolean } |
  { kind: "bell" | "fuse" | "explode" }) & { cell: Position };

function capacity(node: Node) {
  return node.id.endsWith("hopper") ? 5 : /(?:dropper|dispenser)$/u.test(node.id) ? 9 : node.id.endsWith("chiseled_bookshelf") ? 6 : 27;
}

class PreviewMap<Value> extends Map<string, Value> {
  #onWrite?: (key?: string, value?: Value) => void;

  observeWrites(onWrite: (key?: string, value?: Value) => void) { this.#onWrite = onWrite; }

  protected wrote(key?: string, value?: Value) { this.#onWrite?.(key, value); }

  override set(key: string, value: Value) {
    super.set(key, value);
    this.wrote(key, value);
    return this;
  }

  override delete(key: string) {
    const deleted = super.delete(key);
    if (deleted) this.wrote(key);
    return deleted;
  }

  override clear() {
    if (!this.size) return;
    super.clear();
    this.wrote();
  }
}

function unsupportedCircuitState(id: string) {
  return id !== "minecraft:moving_piston" &&
    /redstone|piston|observer|hopper|tripwire|daylight_detector|sculk_sensor|dispenser|dropper|target/u.test(id);
}

function cellFromKey(key: string): Position {
  const [x, y, z] = key.split(",").map(Number);
  return { x, y, z };
}

function* queryPages(query: SceneQueryHandle) {
  for (const key of query.pageKeys()) {
    const { px, py, pz } = scenePageCoordsFromKey(key);
    yield query.pageAt(px, py, pz)!;
  }
}

export function isCurrentCircuitQuery(query: SceneQueryHandle) {
  try {
    void query.token;
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Stale scene query handle or page")) return false;
    throw error;
  }
}

class QueryWorld extends PreviewMap<SceneBlock> {
  readonly #placedCircuit = new Map<string, SceneBlock>();
  readonly overrides = new Map<string, SceneBlock | undefined>();
  #cleared = false;
  query: SceneQueryHandle;

  constructor(query: SceneQueryHandle) {
    super();
    this.query = query;
    for (const page of queryPages(query)) {
      const circuitIds = new Set<number>();
      for (let id = 1; id <= page.paletteSize; id++) {
        const state = readCircuitState(page.stateForId(id)!);
        if (state && (state.kind || unsupportedCircuitState(state.id))) circuitIds.add(id);
      }
      if (!circuitIds.size) continue;
      for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
        if (!circuitIds.has(page.stateIdAt(index))) continue;
        const block = page.blockAt(index)!;
        this.#placedCircuit.set(redstoneCellKey(block), block);
      }
    }
  }

  private placedAt(key: string) {
    const { x, y, z } = cellFromKey(key);
    return redstoneCellKey({ x, y, z }) === key ? this.query.blockAt(x, y, z) : undefined;
  }

  override get(key: string) {
    if (this.overrides.has(key)) return this.overrides.get(key);
    if (!this.#cleared) return this.#placedCircuit.get(key) ?? this.placedAt(key);
  }

  override has(key: string) { return this.get(key) !== undefined; }

  override set(key: string, block: SceneBlock) {
    this.overrides.set(key, block);
    this.wrote(key, block);
    return this;
  }

  override delete(key: string) {
    if (!this.has(key)) return false;
    if (!this.#cleared && this.placedAt(key)) this.overrides.set(key, undefined);
    else this.overrides.delete(key);
    this.wrote(key);
    return true;
  }

  override clear() {
    if (!this.size) return;
    this.#cleared = true;
    this.overrides.clear();
    this.wrote();
  }

  override get size() {
    let count = this.#cleared ? 0 : this.query.blockCount;
    for (const [key, block] of this.overrides) count += Number(Boolean(block)) - Number(!this.#cleared && Boolean(this.placedAt(key)));
    return count;
  }

  *circuitEntries() {
    if (!this.#cleared) for (const [key, placed] of this.#placedCircuit) {
      const block = this.overrides.has(key) ? this.overrides.get(key) : placed;
      if (block) yield [key, block] as const;
    }
    for (const [key, block] of this.overrides) {
      if (block && (this.#cleared || !this.#placedCircuit.has(key))) yield [key, block] as const;
    }
  }

  *viewportKeys() {
    if (this.#cleared) for (const key of this.placedKeys()) yield key;
    yield* this.overrides.keys();
  }

  private *placedKeys() {
    for (const page of queryPages(this.query)) for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
      const block = page.blockAt(index);
      if (block) yield redstoneCellKey(block);
    }
  }

  // Whole-world iteration is only used by the public Map and previewWorld APIs.
  override *entries(): MapIterator<[string, SceneBlock]> {
    if (!this.#cleared) for (const page of queryPages(this.query)) for (let index = 0; index < SCENE_PAGE_VOLUME; index++) {
      const placed = page.blockAt(index);
      if (!placed) continue;
      const key = redstoneCellKey(placed);
      const block = this.overrides.has(key) ? this.overrides.get(key) : this.#placedCircuit.get(key) ?? placed;
      if (block) yield [key, block];
    }
    for (const [key, block] of this.overrides) if (block && (this.#cleared || !this.placedAt(key))) yield [key, block];
  }

  override [Symbol.iterator]() { return this.entries(); }
  override *keys(): MapIterator<string> { for (const [key] of this) yield key; }
  override *values(): MapIterator<SceneBlock> { for (const [, block] of this) yield block; }
  override forEach(visit: (value: SceneBlock, key: string, map: Map<string, SceneBlock>) => void, thisArg?: unknown) {
    for (const [key, block] of this) visit.call(thisArg, block, key, this);
  }
}

function sameEntity(left?: Uint8Array, right?: Uint8Array) {
  return left === right || !!left && !!right && left.length === right.length && left.every((byte, i) => byte === right[i]);
}

export class RedstoneTrial {
  readonly nodes = new Map<string, Node>();
  readonly levels: Map<string, number>;
  readonly inputs = new Map<string, number>();
  readonly pending = new Map<string, { at: number; value: number }>();
  readonly unsupported = new Set<string>();
  readonly world: Map<string, SceneBlock>;
  private readonly items = new Map<string, number>();
  private readonly observed = new Map<string, string>();
  private readonly primed = new Map<string, { cell: Position; end: number }>();
  private readonly removed = new Set<string>();
  private readonly sensorPulses = new Map<string, SensorPulse>();
  private readonly sensorFrequencies = new Map<string, number>();
  private readonly pistonMotions = new Map<string, PistonMotion>();
  private readonly inputLevels = new Map<string, number>();
  private readonly inside: (position: Position) => boolean;
  private readonly sounds = new Map<string, CircuitSound>();
  #previewDirty = true;
  #previewCache: readonly SceneBlock[] = [];
  readonly #previewValues = new Map<string, string>();
  readonly #changedPreviewSignals = new Set<string>();
  // The simulator indexes by cell key. Public Map writers can supply arbitrary keys.
  readonly #previewCellAliases = new Map<string, string>();
  readonly #previewEntities = new WeakMap<SceneBlock, { source: Uint8Array; bytes: Uint8Array }>();
  #derivedPreviewRows = new Map<number, SceneBlock>();
  #publicPreviewBasis?: readonly Readonly<SceneBlock>[];
  #publicPreview: readonly SceneBlock[] = [];
  #queryPreview: readonly SceneBlock[] = [];
  #queryFullBasis?: readonly SceneBlock[];
  #queryFullDirty = true;
  readonly #queryWorld?: QueryWorld;
  private daylight = 15;
  damaged = false;
  tick = 0;
  gameTick = 0;

  constructor(input: readonly SceneBlock[] | SceneQueryHandle, options: Options = {}) {
    const query = "pageKeys" in input ? input : undefined;
    const revision = query?.token;
    const token = options.perfToken ?? perf?.token(input) ?? (revision && {
      projectId: revision.projectId, revision: revision.draftRevision, generation: revision.confirmedGeneration,
    });
    perf?.count("redstoneTrial", 1, { ...token, blockCount: "pageKeys" in input ? input.blockCount : input.length });
    this.inside = options.inside ?? (({ x, y, z }) => x >= 0 && y >= 0 && z >= 0);
    const world = "pageKeys" in input ? this.#queryWorld = new QueryWorld(input) : new PreviewMap<SceneBlock>();
    if (!("pageKeys" in input)) for (const block of input) world.set(redstoneCellKey(block), block.entity
      ? { ...block, entity: new Uint8Array(block.entity) } : block);
    world.observeWrites((key, block) => {
      this.#previewDirty = true;
      this.#queryFullDirty = true;
      if (key === undefined) this.#previewCellAliases.clear();
      else if (!block) this.#previewCellAliases.delete(key);
      else {
        const cell = redstoneCellKey(block);
        if (key === cell) this.#previewCellAliases.delete(key);
        else this.#previewCellAliases.set(key, cell);
      }
    });
    this.world = world;
    const levels = new PreviewMap<number>();
    levels.observeWrites(key => {
      if (key === undefined) this.#previewDirty = true;
      else if (this.nodes.get(key)?.previewProperty) this.#changedPreviewSignals.add(key);
    });
    this.levels = levels;
    this.index();
    this.update(false);
  }

  // A metadata-only publication can keep the circuit running on the new borrow.
  rebindQuery(query: SceneQueryHandle) {
    if (this.#queryWorld) this.#queryWorld.query = query;
  }

  private index() {
    const prior = new Map(this.nodes);
    this.nodes.clear();
    this.unsupported.clear();
    for (const [key, block] of this.#queryWorld?.circuitEntries() ?? this.world) {
      const parsed = readCircuitState(block.state);
      if (!parsed) continue;
      const { id, properties, kind } = parsed;
      if (!kind) {
        if (unsupportedCircuitState(id)) this.unsupported.add(id);
        continue;
      }
      const front = directions[properties.facing as keyof typeof directions] ?? (id.endsWith("hopper") ? directions.down : directions.north);
      this.nodes.set(key, { block, key, kind, id, props: { ...properties }, front,
        delay: Math.max(1, Math.min(4, Number(properties.delay) || 1)), previewProperty: previewProperty(kind, id) });
      if (prior.get(key)?.id === id) continue;
      if (kind === "source" && (properties.powered === "true" || Number(properties.power) > 0)) this.inputs.set(key, Infinity);
      if (kind === "repeater" && properties.powered === "true") this.setLevel(key, 15);
      if (kind === "lamp" && properties.lit === "true") this.setLevel(key, 15);
    }
    for (const [key, node] of prior) if (this.nodes.get(key)?.id !== node.id) {
      for (const values of [this.levels, this.inputs, this.pending, this.items, this.observed, this.inputLevels,
        this.sensorPulses, this.sensorFrequencies]) values.delete(key);
    }
  }

  private setLevel(key: string, level: number) {
    if (this.levels.get(key) !== level) this.levels.set(key, level);
  }

  trigger(key: string) {
    const node = this.nodes.get(key);
    if (node?.kind !== "source") return;
    if (node.id === "minecraft:lever") {
      if (this.inputs.has(key)) this.inputs.delete(key);
      else this.inputs.set(key, Infinity);
    } else {
      const short = /(?:stone_button|blackstone_button|target|tripwire)/u.test(node.id);
      this.inputs.set(key, this.tick + (short ? 10 : 15));
    }
    const frequency = node.id === "minecraft:target" ? 2 : this.inputs.has(key) ? 10 : 9;
    if (node.id !== "minecraft:tripwire") this.vibrate(node.block, frequency);
    this.update(false);
  }

  hold(key: string, active: boolean) {
    const node = this.nodes.get(key);
    if (!node || !isWalkInput(node.id)) return;
    if (active) {
      if (!this.inputs.has(key) && node.id.endsWith("_pressure_plate")) this.vibrate(node.block, 10);
      this.inputs.set(key, Infinity);
    }
    else this.inputs.set(key, this.tick + (node.id.endsWith("tripwire") || node.id.includes("weighted_pressure_plate") ? 5 : 10));
    this.update(false);
  }

  use(position: Position, remove = false) {
    const key = redstoneCellKey(position), node = this.nodes.get(key);
    if (!node) return false;
    if (node.kind === "source") {
      if (node.id.endsWith("_button") && this.inputs.has(key) || node.id.endsWith("tripwire_hook") ||
          node.id.endsWith("lectern") && (node.props.has_book !== "true" || this.inputs.has(key))) return false;
      if (node.id.endsWith("lectern")) {
        this.inputs.set(key, this.tick + 1);
        this.vibrate(position, 11);
        this.update(false);
      } else this.trigger(key);
      return true;
    }
    const prop = (name: string, value: string) => this.change(node, name, value);
    if (node.kind === "repeater") prop("delay", String(node.delay % 4 + 1));
    else if (node.kind === "comparator") prop("mode", node.props.mode === "subtract" ? "compare" : "subtract");
    else if (node.kind === "note" || node.kind === "bell") this.play(node);
    else if (node.kind === "door" && !node.id.startsWith("minecraft:iron_")) {
      const open = node.props.open === "true" ? "false" : "true";
      prop("open", open);
      const counterpart = this.doorHalf(node);
      if (counterpart) this.change(counterpart, "open", open);
      this.vibrate(position, open === "true" ? 10 : 9);
    } else if (node.kind === "daylight") prop("inverted", node.props.inverted === "true" ? "false" : "true");
    else if (node.kind === "container") {
      if (!remove && node.id.endsWith("trapped_chest")) {
        if (this.inputs.has(key)) this.inputs.delete(key);
        else this.inputs.set(key, Infinity);
        this.vibrate(position, this.inputs.has(key) ? 10 : 9);
      } else if (!remove && node.id.endsWith("barrel")) {
        prop("open", String(node.props.open !== "true"));
        this.vibrate(position, node.props.open === "true" ? 10 : 9);
      } else {
        const old = this.items.get(key) ?? 0;
        const next = Math.max(0, Math.min(capacity(node), old + (remove ? -1 : 1)));
        if (old === next) return false;
        this.items.set(key, next);
      }
    } else return false;
    this.update(false);
    return true;
  }

  advanceGameTicks(count: number) {
    for (let i = 0; i < count; i++) {
      this.gameTick++;
      const sensorChanged = this.refreshSensors();
      let settled = this.explodeDueCharges();
      for (const [key, motion] of this.pistonMotions) {
        if (motion.end > this.gameTick) continue;
        this.pistonMotions.delete(key);
        for (const block of motion.blocks) {
          const at = redstoneCellKey(block);
          if (redstoneBlockName(this.world.get(at)?.state ?? "") === "moving_piston") this.world.set(at, block);
        }
        const piston = this.nodes.get(key);
        if (motion.retract && piston?.kind === "piston") this.change(piston, "extended", "false");
        settled = true;
      }
      if (settled) this.index();
      if (this.gameTick % 2 === 0) {
        this.tick++;
        this.update(true);
      } else if (settled || sensorChanged) this.update(false);
      this.ignitePoweredCharges();
    }
  }

  step() { this.advanceGameTicks(2); }

  drainSounds() {
    const sounds = [...this.sounds.values()];
    this.sounds.clear();
    return sounds;
  }

  noteAt(cell: Position) {
    const node = this.nodes.get(redstoneCellKey(cell));
    if (node?.kind !== "note") return;
    const note = Math.max(0, Math.min(24, Number(node.props.note) || 0));
    const above = this.world.get(adjacent(cell, directions.up))?.state;
    const below = this.world.get(adjacent(cell, directions.down))?.state;
    const sound = noteInstrument(above, below);
    return sound ? { note, ...sound, muted: false } : { note, instrument: null, tunable: false, muted: true };
  }

  private play(node: Node) {
    const {x, y, z} = node.block;
    const cell = {x, y, z};
    if (node.kind === "bell") this.sounds.set(node.key, { kind: "bell", cell });
    else {
      const note = this.noteAt(cell);
      if (note?.instrument == null) return;
      this.sounds.set(node.key, { kind: "note", cell, instrument: note.instrument, note: note.note, tunable: note.tunable });
    }
    this.vibrate(cell, 10);
  }

  stepAt(cell: Position) { this.vibrate(cell, 1); }

  private vibrate(cell: Position, frequency: number) {
    for (const node of this.nodes.values()) {
      if (node.kind !== "sensor" || this.sensorPulses.has(node.key)) continue;
      const calibrated = node.id === "minecraft:calibrated_sculk_sensor";
      const radius = calibrated ? 16 : 8;
      const distance = Math.hypot(cell.x - node.block.x, cell.y - node.block.y, cell.z - node.block.z);
      if (distance > radius || distance < 0.5) continue;
      if (calibrated) {
        const filter = this.signal(node, [-node.front[0], -node.front[1], -node.front[2]]);
        if (filter !== 0 && filter !== frequency) continue;
      }
      const arrival = this.gameTick + Math.max(1, Math.floor(distance));
      const cooldown = arrival + (calibrated ? 10 : 30);
      this.sensorPulses.set(node.key, { arrival, cooldown, end: cooldown + 10,
        power: Math.max(1, 15 - Math.floor(distance / radius * 15)), frequency });
      this.#changedPreviewSignals.add(node.key);
    }
  }

  private refreshSensors() {
    let changed = false;
    for (const [key, pulse] of this.sensorPulses) {
      if (this.gameTick === pulse.arrival) {
        this.sensorFrequencies.set(key, pulse.frequency);
        this.setLevel(key, pulse.power);
        changed = true;
      } else if (this.gameTick === pulse.cooldown) {
        this.setLevel(key, 0);
        this.#changedPreviewSignals.add(key);
        changed = true;
      } else if (this.gameTick === pulse.end) {
        this.sensorPulses.delete(key);
        this.#changedPreviewSignals.add(key);
        changed = true;
      }
    }
    return changed;
  }

  sensorAt(cell: Position) {
    const key = redstoneCellKey(cell);
    if (this.nodes.get(key)?.kind !== "sensor") return;
    return { phase: this.sensorPhase(key),
      power: this.levels.get(key) ?? 0, frequency: this.sensorFrequencies.get(key) ?? 0 };
  }

  fuseTicksAt(cell: Position) {
    const charge = this.primed.get(redstoneCellKey(cell));
    return charge ? charge.end - this.gameTick : undefined;
  }

  private ignite(node: Node, ticks: number) {
    const { x, y, z } = node.block;
    const cell = { x, y, z };
    this.primed.set(node.key, { cell, end: this.gameTick + ticks });
    this.#previewDirty = true;
    this.world.delete(node.key);
    this.removed.add(node.key);
    this.sounds.set("fuse:" + node.key, { kind: "fuse", cell });
    this.vibrate(cell, 10);
  }

  private ignitePoweredCharges() {
    let changed = false;
    for (const node of this.nodes.values()) {
      if (node.kind !== "tnt" || !this.allPower(node)) continue;
      this.ignite(node, 80);
      changed = true;
    }
    if (changed) this.index();
  }

  private explodeDueCharges() {
    let changed = false;
    for (const [key, { cell, end }] of this.primed) {
      if (end > this.gameTick) continue;
      this.primed.delete(key);
      this.#previewDirty = true;
      this.sounds.set("explode:" + key, { kind: "explode", cell });
      this.vibrate(cell, 15);
      for (let dy = -3; dy <= 3; dy++) for (let dz = -3; dz <= 3; dz++) for (let dx = -3; dx <= 3; dx++) {
        if (dx * dx + dy * dy + dz * dz > 12.25) continue;
        const x = cell.x + dx, y = cell.y + dy, z = cell.z + dz;
        const target = redstoneCellKey({ x, y, z });
        const block = this.world.get(target);
        if (!block || blastResistant.test(redstoneBlockName(block.state))) continue;
        const node = this.nodes.get(target);
        if (node?.kind === "tnt") this.ignite(node, 10 + ((x * 7 + y * 3 + z * 13) % 21 + 21) % 21);
        else {
          this.world.delete(target);
          this.removed.add(target);
          this.damaged = true;
        }
        changed = true;
      }
    }
    return changed;
  }

  setDaylight(level: number) {
    if (this.daylight === level) return;
    this.daylight = level;
    this.update(false);
  }

  private change(node: Node, prop: string, value: string) {
    if (node.props[prop] === value) return;
    node.props = { ...node.props, [prop]: value };
    if (prop === "delay") node.delay = Number(value);
    node.block = { ...node.block, state: redstoneState(node.block.state, prop, value) };
    this.world.set(node.key, node.block);
  }

  private doorHalf(node: Node) {
    if (!node.id.endsWith("_door") || !["lower", "upper"].includes(node.props.half)) return;
    const cell = adjacent(node.block, node.props.half === "lower" ? directions.up : directions.down);
    const other = this.nodes.get(cell);
    return other?.id === node.id && other.props.half !== node.props.half ? other : undefined;
  }

  private updateTripwires() {
    for (const hook of this.nodes.values()) {
      if (!hook.id.endsWith("tripwire_hook")) continue;
      const wires: Node[] = [];
      let attached = false;
      for (let span = 1; span <= 41; span++) {
        const [dx, dy, dz] = hook.front;
        const neighbor = this.nodes.get(adjacent(hook.block, [dx * span, dy * span, dz * span]));
        if (neighbor?.id === "minecraft:tripwire") { wires.push(neighbor); continue; }
        attached = Boolean(wires.length && neighbor?.id === hook.id &&
          sameDirection(neighbor.front, [-dx, -dy, -dz]));
        break;
      }
      const powered = attached && wires.some(wire => wire.props.disarmed !== "true" && this.inputs.has(wire.key));
      this.setLevel(hook.key, powered ? 15 : 0);
      this.change(hook, "attached", String(attached));
      for (const wire of wires) this.change(wire, "attached", String(attached));
    }
  }

  private updateRails(powerAt: (node: Node) => number) {
    const powered = [...this.nodes.values()].filter(node => node.id === "minecraft:powered_rail" || node.id === "minecraft:activator_rail");
    const found = new Map<Node, number>();
    const queue = powered.filter(node => {
      if (!powerAt(node)) return false;
      found.set(node, 0);
      return true;
    });
    for (const rail of queue) {
      const distance = found.get(rail)!;
      if (distance === 8) continue;
      const shape = rail.props.shape ?? "north_south";
      const northSouth = /north|south/.test(shape);
      const sides = northSouth ? ["north", "south"] as const : ["west", "east"] as const;
      for (const side of sides) {
        const [dx, , dz] = directions[side];
        const rising = shape === `ascending_${side}`;
        for (const dy of rising ? [1] : [0, -1]) {
          const next = this.nodes.get(adjacent(rail.block, [dx, dy, dz]));
          if (next?.id !== rail.id || /north|south/.test(next.props.shape ?? "north_south") !== northSouth) continue;
          if (!found.has(next)) { found.set(next, distance + 1); queue.push(next); }
          break;
        }
      }
    }
    for (const rail of powered) this.setLevel(rail.key, found.has(rail) ? 15 : 0);
  }

  private piston(node: Node, extend: boolean) {
    if (this.pistonMotions.has(node.key) || extend === (node.props.extended === "true")) return false;
    const head = moveRedstoneCell(node.block, node.front), headKey = redstoneCellKey(head);
    if (!this.inside(head)) return false;
    const settled: SceneBlock[] = [];
    const facing = node.props.facing ?? "north";
    const type = node.id.endsWith("sticky_piston") ? "sticky" : "normal";
    if (extend) {
      const plan = planPistonMove(this.world, head, node.front, node.block, this.inside);
      if (!plan) return false;
      if (plan.broken.size) this.damaged = true;
      for (const key of plan.broken) this.world.delete(key);
      for (const move of plan.moves) this.world.delete(move.start);
      for (const move of plan.moves) settled.push({ ...move.block, ...move.to });
      settled.push({ ...head, state: `minecraft:piston_head[facing=${facing},short=false,type=${type}]` });
      this.change(node, "extended", "true");
    } else {
      if (redstoneBlockName(this.world.get(headKey)?.state ?? "") === "piston_head") this.world.delete(headKey);
      if (node.id.endsWith("sticky_piston")) {
        const behind = moveRedstoneCell(head, node.front);
        const back: RedstoneDelta = [-node.front[0], -node.front[1], -node.front[2]];
        const plan = planPistonMove(this.world, behind, back, node.block, this.inside, true);
        if (plan) {
          for (const move of plan.moves) this.world.delete(move.start);
          for (const move of plan.moves) settled.push({ ...move.block, ...move.to });
        }
      }
    }
    for (const {x, y, z} of settled) this.world.set(redstoneCellKey({x,y,z}), {
      x, y, z, state: `minecraft:moving_piston[facing=${facing},type=${type}]`,
    });
    this.vibrate(node.block, extend ? 10 : 9);
    this.pistonMotions.set(node.key, { end: this.gameTick + 2, blocks: settled, retract: !extend });
    return true;
  }

  private directSignal(position: Position, delta: RedstoneDelta) {
    const from = this.nodes.get(adjacent(position, delta));
    if (!from || !solidPowerSources.includes(from.kind) && from.kind !== "container") return 0;
    if (["repeater", "comparator", "observer"].includes(from.kind) && !sameDirection(delta, from.front)) return 0;
    return this.levels.get(from.key) ?? 0;
  }

  private strongPowerAt(position: Position, except?: string) {
    return Math.max(0, ...around.map(delta => {
      const key = adjacent(position, delta);
      const source = this.nodes.get(key);
      if (!source || key === except || !solidPowerSources.includes(source.kind) || source.kind === "dust") return 0;
      if (source.kind === "torch" && delta[1] >= 0) return 0;
      if (source.kind === "sensor" && delta[1] !== 1) return 0;
      return this.directSignal(position, delta);
    }));
  }

  private signal(target: Node, delta: RedstoneDelta) {
    const at = moveRedstoneCell(target.block, delta), key = redstoneCellKey(at), placed = this.world.get(key);
    if (!placed || this.nodes.has(key) || openSpace.test(redstoneBlockName(placed.state))) return this.directSignal(target.block, delta);
    return this.strongPowerAt(at, target.key);
  }

  private allPower(node: Node) { return Math.max(0, ...around.map(delta => this.signal(node, delta))); }

  private update(advance: boolean) {
    if (advance) {
      for (const [id, expires] of this.inputs) if (expires <= this.tick) {
        this.inputs.delete(id);
        const released = this.nodes.get(id);
        if (released && /(?:_button|_pressure_plate)$/.test(released.id)) this.vibrate(released.block, 9);
      }
      for (const [id, event] of this.pending) {
        if (event.at > this.tick) continue;
        this.setLevel(id, event.value);
        this.pending.delete(id);
      }
    }
    const signal = (node: Node, delta: RedstoneDelta) => this.signal(node, delta);
    const allPower = (node: Node) => this.allPower(node);
    const dust: Node[] = [];
    for (const node of this.nodes.values()) {
      if (node.kind === "dust") { this.setLevel(node.key, 0); dust.push(node); }
      if (node.kind === "constant") this.setLevel(node.key, 15);
      if (node.kind === "source") this.setLevel(node.key, this.inputs.has(node.key) ?
        (node.id.includes("weighted_pressure") || node.id.endsWith("lectern") ? 1 : 15) : 0);
      if (node.kind === "container") this.setLevel(node.key, this.inputs.has(node.key) ? 1 : 0);
      if (node.kind === "daylight") this.setLevel(node.key, node.props.inverted === "true" ? 15 - this.daylight : this.daylight);
      if (node.kind === "observer") {
        const key = adjacent(node.block, node.front);
        const watched = this.world.get(key);
        const observation = watched ? this.projectedState(watched, this.nodes.get(key)) : "";
        if (this.observed.has(node.key) && this.observed.get(node.key) !== observation) this.inputs.set(node.key, this.tick + 1);
        this.observed.set(node.key, observation);
        this.setLevel(node.key, this.inputs.has(node.key) ? 15 : 0);
      }
    }
    this.updateTripwires();
    const queue: Node[] = [];
    for (const node of dust) {
      const value = Math.max(0, ...around.map(delta => this.nodes.get(adjacent(node.block, delta))?.kind === "dust" ? 0 : signal(node, delta)));
      if (value) { this.setLevel(node.key, value); queue.push(node); }
    }
    for (let index = 0; index < queue.length; index++) {
      const node = queue[index], value = (this.levels.get(node.key) ?? 0) - 1;
      if (value <= 0) continue;
      for (const side of sides) {
        const target = this.nodes.get(adjacent(node.block, side));
        const upper = this.nodes.get(adjacent(node.block, [side[0], 1, side[2]]));
        const lower = this.nodes.get(adjacent(node.block, [side[0], -1, side[2]]));
        const next = target?.kind === "dust" ? target
          : upper?.kind === "dust" && this.world.has(adjacent(node.block, side)) && !this.world.has(adjacent(node.block, directions.up)) ? upper
          : lower?.kind === "dust" && !this.world.has(adjacent(node.block, side)) ? lower : undefined;
        if (next && (this.levels.get(next.key) ?? 0) < value) {
          this.setLevel(next.key, value); queue.push(next);
        }
      }
    }

    this.updateRails(allPower);
    let reindex = false;
    for (const node of this.nodes.values()) {
      let value: number, delay: number;
      if (node.kind === "piston") {
        const above = { ...node, block: { ...node.block, y: node.block.y + 1 } };
        const powered = around.some(delta => !sameDirection(delta, node.front) && signal(node, delta) > 0) ||
          around.some(delta => delta[1] >= 0 && signal(above, delta) > 0);
        this.setLevel(node.key, powered ? 15 : 0);
        if (advance && this.piston(node, powered)) reindex = true;
        continue;
      }
      if (node.kind === "container") {
        const powered = allPower(node) > 0;
        const edge = powered && !this.inputLevels.get(node.key);
        if (advance) this.inputLevels.set(node.key, Number(powered));
        const hopper = node.id.endsWith("hopper");
        const dispenses = /(?:dropper|dispenser)$/u.test(node.id) && edge;
        const to = this.nodes.get(adjacent(node.block, node.front));
        if (advance && (dispenses || hopper && !powered && this.tick % 4 === 0)) {
          const count = this.items.get(node.key) ?? 0;
          if (count > 0) {
            const destination = to?.kind === "container" ? this.items.get(to.key) ?? 0 : undefined;
            if (to && destination !== undefined && destination < capacity(to)) {
              this.items.set(node.key, count - 1);
              this.items.set(to.key, destination + 1);
            } else if (dispenses && destination === undefined) this.items.set(node.key, count - 1);
            if (dispenses) this.vibrate(node.block, node.id === "minecraft:dispenser" ? 3 : 11);
          }
        }
        continue;
      }
      if (node.kind === "bulb") {
        const power = allPower(node) > 0;
        if (power && !this.inputLevels.get(node.key)) this.change(node, "lit", String(node.props.lit !== "true"));
        this.inputLevels.set(node.key, Number(power));
        this.change(node, "powered", String(power));
        this.setLevel(node.key, power ? 15 : 0);
        continue;
      }
      if (node.kind === "door") {
        const powered = allPower(node) > 0;
        const half = this.doorHalf(node);
        const active = powered || !!half && allPower(half) > 0;
        if (Boolean(this.inputLevels.get(node.key)) !== active) {
          this.inputLevels.set(node.key, Number(active));
          this.change(node, "open", String(active));
          this.change(node, "powered", String(active));
          if (node.props.half !== "upper") this.vibrate(node.block, active ? 10 : 9);
        }
        this.setLevel(node.key, active ? 15 : 0);
        continue;
      }
      if (node.kind === "repeater" || node.kind === "comparator") {
        const source = this.nodes.get(adjacent(node.block, node.front));
        const inventory = source?.kind === "container" ? this.items.get(source.key) ?? 0 : 0;
        let rear = signal(node, node.front);
        if (node.kind === "comparator" && source?.kind === "sensor") rear = this.sensorFrequencies.get(source.key) ?? 0;
        if (node.kind === "comparator" && source && inventory) rear = 1 + Math.floor(14 * inventory / capacity(source));
        const sideDirs = sides.filter(delta => delta[0] * node.front[0] + delta[2] * node.front[2] === 0);
        const side = Math.max(0, ...sideDirs.map(delta => signal(node, delta)));
        if (node.kind === "repeater" && sideDirs.some(delta => {
          const neighbor = this.nodes.get(adjacent(node.block, delta));
          return (neighbor?.kind === "repeater" || neighbor?.kind === "comparator") && signal(node, delta) > 0;
        })) { this.pending.delete(node.key); continue; }
        value = node.kind === "repeater" ? (rear ? 15 : 0) : node.props.mode === "subtract" ? Math.max(0, rear - side) : rear >= side ? rear : 0;
        delay = node.kind === "repeater" ? node.delay : 1;
      } else if (node.kind === "torch") {
        const support: RedstoneDelta = node.id.endsWith("wall_torch") ? [-node.front[0], -node.front[1], -node.front[2]] : directions.down;
        const attached = moveRedstoneCell(node.block, support);
        const external = this.strongPowerAt(attached, node.key) > 0 || this.directSignal(node.block, support) > 0;
        value = external ? 0 : 15;
        delay = 1;
        if (!this.levels.has(node.key)) this.setLevel(node.key, value);
      } else if (node.kind === "lamp" || node.kind === "note" || node.kind === "bell") {
        value = allPower(node) > 0 || this.inputs.has(node.key) ? 15 : 0;
        if (value && !this.levels.get(node.key) && (node.kind === "note" || node.kind === "bell")) this.play(node);
        delay = node.kind === "lamp" && !value ? 2 : 0;
      } else continue;
      const current = this.levels.get(node.key) ?? 0;
      if (value === current) { this.pending.delete(node.key); continue; }
      if (!delay) { this.setLevel(node.key, value); this.pending.delete(node.key); }
      else if (this.pending.get(node.key)?.value !== value) this.pending.set(node.key, { at: this.tick + delay, value });
    }
    if (reindex) {
      this.index();
      this.update(false);
    }
  }

  private sensorPhase(key: string) {
    const pulse = this.sensorPulses.get(key);
    return !pulse ? "inactive" : this.gameTick >= pulse.cooldown ? "cooldown" : "active";
  }

  private previewValue(node: Node) {
    const value = this.levels.get(node.key) ?? 0;
    return String(node.previewProperty === "power" ? value : value > 0);
  }

  private previewSignal(node?: Node) {
    if (!node?.previewProperty) return;
    const value = this.previewValue(node);
    return node.kind === "sensor" ? `${value}/${this.sensorPhase(node.key)}` : value;
  }

  private projectedState(block: SceneBlock, node?: Node) {
    if (!node?.previewProperty) return block.state;
    const state = redstoneState(block.state, node.previewProperty, this.previewValue(node));
    if (node.kind === "sensor") {
      return redstoneState(state, "sculk_sensor_phase", this.sensorPhase(node.key));
    }
    return state;
  }

  preview(block: SceneBlock) {
    const state = this.projectedState(block, this.nodes.get(redstoneCellKey(block)));
    if (state === block.state) return block;
    return block.entity ? { ...block, state, entity: new Uint8Array(block.entity) } : { ...block, state };
  }

  private takePreviewDirty() {
    let dirty = this.#previewDirty;
    if (!dirty) for (const key of this.#changedPreviewSignals) {
      // Dust is temporarily zeroed during propagation. Compare its settled value.
      const previous = this.#previewValues.get(key);
      if (previous !== undefined && this.previewSignal(this.nodes.get(key)) !== previous) {
        dirty = true;
        break;
      }
    }
    this.#changedPreviewSignals.clear();
    this.#previewDirty = false;
    return dirty;
  }

  /** @internal Query trials return changed cells. Air marks a removed cell. */
  previewViewport(): readonly Readonly<SceneBlock>[] {
    const dirty = this.takePreviewDirty();
    const world = this.#queryWorld;
    if (!world) return dirty ? this.fullViewport() : this.#previewCache;
    if (!dirty) return this.#queryPreview;

    const keys = new Set([...world.viewportKeys(), ...this.nodes.keys(), ...this.primed.keys()]);
    const next = new Map<string, SceneBlock>();
    this.#previewValues.clear();
    for (const key of keys) {
      const node = this.nodes.get(key);
      const signal = this.previewSignal(node);
      if (signal !== undefined) this.#previewValues.set(key, signal);
      const primed = this.primed.get(key);
      const block = primed ? { ...primed.cell, state: "minecraft:tnt" } : world.get(key);
      const cell = block ?? cellFromKey(key);
      const placed = world.query.blockAt(cell.x, cell.y, cell.z);
      const state = block ? this.projectedState(block, this.nodes.get(redstoneCellKey(block))) : "minecraft:air";
      if (state === (placed?.state ?? "minecraft:air") && sameEntity(block?.entity, placed?.entity)) continue;
      const bytes = block?.entity?.slice();
      const { x, y, z } = cell;
      next.set(redstoneCellKey(cell), Object.freeze(bytes
        ? { x, y, z, state, get entity() { return bytes.slice(); } } : { x, y, z, state }));
    }
    const previous = this.#queryPreview;
    if (next.size !== previous.length || previous.some(block => {
      const value = next.get(redstoneCellKey(block));
      return !value || value.state !== block.state || !sameEntity(value.entity, block.entity);
    })) this.#queryPreview = [...next.values()];
    return this.#queryPreview;
  }

  private fullViewport() {
    const previous = this.#previewCache;
    const derived = new Map<number, SceneBlock>();
    let next: SceneBlock[] | undefined;
    let index = 0;
    if (!this.#queryWorld) this.#previewValues.clear();
    const append = (block: SceneBlock, key: string, temporary = false) => {
      const node = this.nodes.get(key);
      const signal = this.previewSignal(node);
      if (signal !== undefined && !this.#queryWorld) this.#previewValues.set(key, signal);
      const state = this.projectedState(block, node);
      const cached = previous[index];
      if (cached === block && state === block.state && !block.entity && !temporary) {
        next?.push(block);
        index++;
        return;
      }
      const cachedEntity = cached && this.#previewEntities.get(cached);
      if (cached && block.x === cached.x && block.y === cached.y && block.z === cached.z &&
          state === cached.state && block.entity === cachedEntity?.source && sameEntity(block.entity, cachedEntity?.bytes)) {
        if (this.#derivedPreviewRows.has(index)) derived.set(index, cached);
        next?.push(cached);
      } else {
        next ??= previous.slice(0, index);
        const entity = block.entity;
        let row = block;
        if (entity) {
          const bytes = new Uint8Array(entity);
          row = { ...block, state, get entity() { return bytes.slice(); } };
          this.#previewEntities.set(row, { source: entity, bytes });
        } else if (state !== block.state) row = { ...block, state };
        if (row !== block || temporary) derived.set(index, row);
        next.push(row);
      }
      index++;
    };
    const aliases = this.#previewCellAliases.size ? this.#previewCellAliases : undefined;
    for (const [key, block] of this.world) append(block, aliases?.get(key) ?? key);
    for (const [key, { cell }] of this.primed) append({ ...cell, state: "minecraft:tnt" }, key, true);
    if (next || index !== previous.length) this.#previewCache = next ?? previous.slice(0, index);
    this.#derivedPreviewRows = derived;
    return this.#previewCache;
  }

  previewWorld(): readonly SceneBlock[] {
    const preview = this.previewViewport();
    if (this.#queryWorld && (this.#queryFullDirty || this.#queryFullBasis !== preview)) {
      this.fullViewport();
      this.#queryFullBasis = preview;
      this.#queryFullDirty = false;
    }
    const view = this.#queryWorld ? this.#previewCache : preview;
    const basis = this.#publicPreviewBasis;
    const previous = this.#publicPreview;
    let next = basis !== view && this.#derivedPreviewRows.size ? view.slice() : undefined;
    // Mutable public projections and entity copies are independent of the viewport.
    // Ordinary placed blocks retain the original shared identity in both views.
    for (const [index, row] of this.#derivedPreviewRows) {
      const cached = basis?.[index] === row ? previous[index] : undefined;
      if (cached && cached.x === row.x && cached.y === row.y && cached.z === row.z && cached.state === row.state &&
          sameEntity(cached.entity, this.#previewEntities.get(row)?.bytes)) {
        if (next) next[index] = cached;
      } else {
        next ??= previous.slice();
        next[index] = { ...row };
      }
    }
    this.#publicPreviewBasis = view;
    return this.#publicPreview = next ?? (basis === view ? previous : view);
  }

  stateAt(cell: Position) {
    const key = redstoneCellKey(cell);
    const block = this.world.get(key);
    return block ? this.projectedState(block, this.nodes.get(key)) : this.removed.has(key) ? "minecraft:air" : null;
  }

  itemsAt(cell: Position) {
    return this.items.get(redstoneCellKey(cell)) ?? 0;
  }

  snapshot(limit = 400): Component[] {
    const rows: Component[] = [];
    for (const node of this.nodes.values()) {
      const { x, y, z } = node.block;
      const state = this.stateAt({ x, y, z });
      if (!state) continue;
      const props = parseBlockState(state)?.properties ?? {};
      const power = this.levels.get(node.key) ?? 0;
      if (node.kind === "dust" || !(Number(props.power) > 0 || [props.lit, props.powered, props.open, props.extended].includes("true"))) continue;
      rows.push({
        cell: { x, y, z }, state, power,
        ...props.lit === "true" && { lit: true },
        ...props.powered === "true" && { powered: true },
        ...props.open === "true" && { open: true },
        ...props.extended === "true" && { extended: true },
      });
      if (rows.length >= limit) break;
    }
    return rows;
  }
}
