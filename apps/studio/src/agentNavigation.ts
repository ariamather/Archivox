import { Quaternion, Vector3 } from "three";
import type { SceneBlock, SceneQueryHandle } from "../../../packages/core/src/index.ts";
import { readSavedSpawn, readSavedTour, type SavedSpawn, type SavedTourStop } from "../../../packages/project-file/src/inspection.ts";
import { buildPositionKey, type BuildPosition, type BuildVolume, type CameraPose } from "@voxel/workflow-kernel/buildInspection";
import type { Size } from "./scene.ts";

export type AgentNavigationTool = "navigation.set_spawn" | "navigation.walk" | "navigation.set_tour" | "navigation.tour" |
  "navigation.check_tour" | "navigation.play_tour" | "navigation.redstone";
export type AutoTour = "orbit" | "flyover" | "reveal" | "cutaway";
export type AgentWalk = { source: "agent" | "fallback"; feet: BuildPosition; yaw: number };
export type TourGeometry = { section?: BuildVolume; layer?: number };
export type TourMotion = { seconds: number; poseAt: (seconds: number) => CameraPose; geometryAt?: (seconds: number) => TourGeometry };
export type AgentNavigationCommand = { id: string; session: string } & (
  { kind: "walk"; walk: AgentWalk } | { kind: "tour"; motion: TourMotion; record: boolean; offscreen: boolean }
);
type NavigationScene = { size: Size } & ({ query: SceneQueryHandle } | { blocks: readonly SceneBlock[] });

function visitScene(scene: NavigationScene, visit: (block: SceneBlock) => void) {
  if ("query" in scene) scene.query.forEachBlock(block => { if (!air.test(block.state)) visit(block); });
  else for (const block of sceneIndex(scene.blocks).values()) visit(block);
}

function navigationBlock(scene: NavigationScene, { x, y, z }: BuildPosition) {
  const block = "query" in scene ? scene.query.blockAt(x, y, z) : sceneIndex(scene.blocks).get(buildPositionKey({ x, y, z }));
  return block && !air.test(block.state) ? block : undefined;
}
const air = /^(?:minecraft:)?(?:air|void_air|cave_air)$/;
const fluid = /^(?:minecraft:)?(?:water|lava|bubble_column)(?:\[|$)/u;
const nonsolid = /^(?:minecraft:)?(?:short_grass|tall_grass|fern|large_fern|torch|wall_torch|redstone_wire|lily_pad|fire)(?:\[|$)/u;
const headings = { south: 0, east: Math.PI / 2, north: Math.PI, west: -Math.PI / 2 } as const;
const vector = ({ x, y, z }: BuildPosition) => new Vector3(x, y, z);
const forward = new Vector3(0, 0, -1);
const up = new Vector3(0, 1, 0);
const occupied = new WeakMap<readonly SceneBlock[], Map<string, SceneBlock>>();

function sceneIndex(blocks: readonly SceneBlock[]) {
  const cached = occupied.get(blocks);
  if (cached) return cached;
  const index = new Map(blocks.filter(block => !air.test(block.state)).map(block => [buildPositionKey(block), block]));
  occupied.set(blocks, index);
  return index;
}

export function navigationBounds(scene: NavigationScene): BuildVolume | null {
  let bounds: BuildVolume | null = null;
  visitScene(scene, ({ x, y, z }) => {
    const at = { x, y, z };
    if (!bounds) bounds = { min: { ...at }, max: { ...at } };
    for (const axis of ["x", "y", "z"] as const) {
      bounds.min[axis] = Math.min(bounds.min[axis], at[axis]);
      bounds.max[axis] = Math.max(bounds.max[axis], at[axis]);
    }
  });
  return bounds;
}

function floorTop(state: string) {
  if (fluid.test(state) || nonsolid.test(state)) return 0;
  if (/_slab\[/.test(state) && /(?:\[|,)type=bottom(?:,|\])/.test(state)) return 0.5;
  return 1;
}

function standAt(scene: NavigationScene, bounds: BuildVolume, spawn: SavedSpawn): BuildPosition | undefined {
  const { x, y, z } = spawn;
  if (x < bounds.min.x || x > bounds.max.x || z < bounds.min.z || z > bounds.max.z ||
      y < bounds.min.y || y > bounds.max.y + 1 || y >= scene.size.height) return;
  for (const floor of [y, y - 1]) {
    const block = navigationBlock(scene, { x, y: floor, z });
    const top = block ? floorTop(block.state) : 0;
    const feet = floor + top;
    if (!top || feet <= y - 1 || feet >= y + 1 || feet + 1.8 > scene.size.height) continue;
    let clear = true;
    for (let scan = Math.floor(feet); scan < Math.ceil(feet + 1.8); scan++) {
      if (scan === floor) continue;
      const obstruction = navigationBlock(scene, { x, y: scan, z });
      if (obstruction && !nonsolid.test(obstruction.state)) { clear = false; break; }
    }
    if (clear) return { x: x + 0.5, y: feet, z: z + 0.5 };
  }
}

export function resolveAgentSpawn(scene: NavigationScene, value: unknown) {
  const spawn = readSavedSpawn(value);
  const bounds = navigationBounds(scene);
  const feet = bounds ? standAt(scene, bounds, spawn)
    : spawn.y === 0 && spawn.x < scene.size.width && spawn.z < scene.size.length && scene.size.height >= 2
      ? { x: spawn.x + 0.5, y: 0, z: spawn.z + 0.5 } : undefined;
  if (!feet) throw new Error("Spawn needs a clear, dry standing area with actual support inside the occupied build.");
  return { spawn, feet };
}

export function chooseAgentWalk(scene: NavigationScene, spawn?: SavedSpawn): AgentWalk {
  const bounds = navigationBounds(scene);
  if (!bounds) {
    const valid = spawn?.y === 0 && spawn.x < scene.size.width && spawn.z < scene.size.length;
    const entry = valid ? spawn : { x: Math.floor(scene.size.width / 2), y: 0, z: Math.floor(scene.size.length / 2), facing: "north" } as const;
    return { source: valid ? "agent" : "fallback", feet: resolveAgentSpawn(scene, entry).feet, yaw: headings[entry.facing] };
  }
  const saved = spawn && standAt(scene, bounds, spawn);
  if (saved && spawn) return { source: "agent", feet: saved, yaw: headings[spawn.facing] };
  const centerX = (bounds.min.x + bounds.max.x + 1) / 2, centerZ = (bounds.min.z + bounds.max.z + 1) / 2;
  const distance = (x: number, z: number) => (x - centerX) ** 2 + (z - centerZ) ** 2;
  const doors: SceneBlock[] = [];
  visitScene(scene, block => {
    if (/_door(?:\[|$)/.test(block.state) && !/half=upper/.test(block.state)) doors.push(block);
  });
  doors.sort((a, b) => a.y - b.y || distance(b.x + 0.5, b.z + 0.5) - distance(a.x + 0.5, a.z + 0.5));
  for (const door of doors.slice(0, 12)) {
    const direction = /(?:\[|,)facing=(north|south|east|west)(?:,|\])/.exec(door.state)?.[1] as keyof typeof headings | undefined;
    const heading = headings[direction ?? "north"];
    let dx = Math.round(Math.sin(heading)), dz = Math.round(Math.cos(heading));
    if (distance(door.x + 0.5 + dx, door.z + 0.5 + dz) > distance(door.x + 0.5 - dx, door.z + 0.5 - dz)) {
      dx = -dx; dz = -dz;
    }
    for (const offset of [1, 2, 3]) for (const y of [door.y, door.y + 1, door.y - 1]) {
      const feet = standAt(scene, bounds, { x: door.x + dx * offset, y, z: door.z + dz * offset, facing: direction ?? "north" });
      if (feet) return { source: "fallback", feet, yaw: Math.atan2(dx, dz) };
    }
  }
  let best: { score: number; feet: BuildPosition } | undefined;
  visitScene(scene, block => {
    if (!floorTop(block.state)) return;
    const { x, y, z } = block;
    const score = distance(x + 0.5, z + 0.5);
    if (best && score > best.score) return;
    const feet = standAt(scene, bounds, { x, y: y + (floorTop(block.state) === 1 ? 1 : 0), z, facing: "north" });
    if (feet && (!best || score < best.score || feet.y < best.feet.y ||
        feet.y === best.feet.y && (feet.x < best.feet.x || feet.x === best.feet.x && feet.z < best.feet.z))) best = { score, feet };
  });
  if (!best) throw new Error("There is no supported floor inside the build.");
  return { source: "fallback", feet: best.feet, yaw: headings.north };
}

const direction = (stop: SavedTourStop) => vector(stop.target).sub(vector(stop.position)).normalize();
const durationBetween = (a: SavedTourStop, b: SavedTourStop) => {
  const angle = direction(a).angleTo(direction(b));
  return Math.min(9, Math.max(1.8, 1.2 + vector(a.position).distanceTo(vector(b.position)) / 7 + angle * 0.9));
};

export function agentTourPlan(value: unknown, size: Size) {
  const stops = readSavedTour(value);
  const margin = Math.max(size.width, size.height, size.length);
  if (stops.some(({ position, target }) => [position, target].some(point =>
    point.x < -margin || point.x > size.width + margin || point.y < -8 || point.y > size.height + margin ||
    point.z < -margin || point.z > size.length + margin))) {
    throw new Error("A tour stop is too far from the plot.");
  }
  return stops.map(({ label, ...stop }) => {
    if (vector(stop.position).distanceTo(vector(stop.target)) < 0.5) throw new Error("Tour position and target must be at least 0.5 blocks apart.");
    const name = label?.trim();
    return { ...stop, hold: stop.hold ?? 0, look: stop.look ?? 0, ...(name ? { label: name } : {}) };
  });
}

export function tourTiming(stops: readonly SavedTourStop[]) {
  let elapsed = 0;
  let fov = stops[0]?.fov ?? 55;
  const legs = stops.map((stop, index) => {
    const from = stops[Math.max(0, index - 1)], fromFov = fov;
    fov = stop.fov ?? fov;
    const travel = index === 0 ? 0 : stop.travel ?? durationBetween(from, stop);
    const hold = stop.hold ?? 0;
    const departure = elapsed, arrival = elapsed + travel;
    elapsed = arrival + hold;
    return { stop, from, fromFov, fov, travel, hold, departure, arrival, end: elapsed, speedIn: 0, speedOut: 0 };
  });
  for (let i = 1; i + 1 < legs.length; i++) {
    const earlier = legs[i]!, later = legs[i + 1]!;
    if (earlier.hold || earlier.travel === 0 || later.travel === 0) continue;
    const from = vector(earlier.from.position).distanceTo(vector(earlier.stop.position)) / earlier.travel;
    const to = vector(later.from.position).distanceTo(vector(later.stop.position)) / later.travel;
    const speed = from && to ? 2 * from * to / (from + to) : 0;
    earlier.speedOut = speed;
    later.speedIn = speed;
  }
  return { legs, seconds: elapsed };
}

export function authoredTourMotion(stops: readonly SavedTourStop[]): TourMotion {
  const { legs, seconds } = tourTiming(stops);
  return { seconds, poseAt(time) {
    const index = time <= 0 ? 0 : legs.findIndex(leg => time < leg.end);
    const leg = index < 0 ? legs.at(-1)! : legs[index];
    const hold = leg.hold > 0 ? Math.max(0, Math.min(1, (time - leg.arrival) / leg.hold)) : 1;
    if (time >= leg.arrival || index <= 0) {
      const degrees = Math.min((leg.stop.look ?? 0) / 2, 30 * leg.hold / Math.PI);
      const yaw = ((index % 2 === 1 ? 1 : -1) * degrees * Math.PI / 180) * Math.sin(Math.PI * hold) ** 2;
      const eye = vector(leg.stop.position), target = vector(leg.stop.target).sub(eye).applyAxisAngle(up, yaw).add(eye);
      return { eye, target, projection: "perspective", scale: 1, fov: leg.fov };
    }
    const fraction = Math.max(0, Math.min(1, (time - leg.departure) / leg.travel));
    const distance = vector(leg.from.position).distanceTo(vector(leg.stop.position));
    const entrySpeed = distance > 1e-9 ? leg.speedIn * leg.travel / distance : 0;
    const exitSpeed = distance > 1e-9 ? leg.speedOut * leg.travel / distance : 0;
    const square = fraction * fraction, cube = square * fraction;
    const hermite = (cube - 2 * square + fraction) * entrySpeed + (3 * square - 2 * cube) + (cube - square) * exitSpeed;
    const blend = distance > 1e-9 ? Math.min(1, Math.max(0, hermite))
      : fraction <= 0.5 ? 4 * cube : 1 - (-2 * fraction + 2) ** 3 / 2;
    const eye = vector(leg.from.position).lerp(vector(leg.stop.position), blend);
    const rotation = new Quaternion().setFromUnitVectors(forward, direction(leg.from));
    const startDistance = vector(leg.from.position).distanceTo(vector(leg.from.target));
    const endDistance = vector(leg.stop.position).distanceTo(vector(leg.stop.target));
    const target = forward.clone().applyQuaternion(rotation.slerp(new Quaternion().setFromUnitVectors(forward, direction(leg.stop)), blend))
      .multiplyScalar(startDistance + (endDistance - startDistance) * blend).add(eye);
    return { eye, target, projection: "perspective", scale: 1, fov: leg.fromFov + (leg.fov - leg.fromFov) * blend };
  } };
}

export function checkAgentTour(scene: NavigationScene, stops: readonly SavedTourStop[]) {
  function hit(point: Vector3) {
    const radius = 0.35;
    for (const [x, y, z] of [[0, 0, 0], [radius, 0, 0], [-radius, 0, 0], [0, radius, 0], [0, -radius, 0], [0, 0, radius], [0, 0, -radius]]) {
      const at = { x: Math.floor(point.x + x!), y: Math.floor(point.y + y!), z: Math.floor(point.z + z!) };
      const block = navigationBlock(scene, at);
      if (block) return { at, block: block.state.replace(/^minecraft:/u, "") };
    }
  }
  const collisions = [];
  for (const [index, stop] of stops.entries()) {
    const eye = vector(stop.position), label = stop.label ?? null;
    const stopHit = hit(eye);
    if (stopHit) collisions.push({ stop: index, segment: -1, label, ...stopHit });
    if (index === 0 || stop.travel === 0) continue;
    const from = vector(stops[index - 1].position);
    const distance = from.distanceTo(eye);
    for (let offset = 0.25; offset < distance; offset += 0.25) {
      const crossing = hit(from.clone().lerp(eye, offset / distance));
      if (crossing) { collisions.push({ stop: index, segment: index, label, ...crossing }); break; }
    }
  }
  return { stops: stops.length, clear: collisions.length === 0, collisions: collisions.slice(0, 64),
    note: "Camera stops and connecting segments use 0.35-block clearance, sampled every quarter block. Explicit cuts skip connecting segments." };
}

export function automaticTour(scene: NavigationScene, kind: AutoTour, seconds: number): TourMotion {
  const bounds = navigationBounds(scene) ?? { min: { x: 0, y: 0, z: 0 },
    max: { x: scene.size.width - 1, y: 0, z: scene.size.length - 1 } };
  const extents = vector(bounds.max).sub(vector(bounds.min)).addScalar(1);
  const center = vector(bounds.min).addScaledVector(extents, 0.5);
  const distance = Math.max(4, extents.length() / 2) / Math.sin(55 * Math.PI / 360) * 0.8;
  const toRadians = Math.PI / 180;
  const fraction = (time: number) => Math.min(1, Math.max(0, time / seconds));
  const smooth = (value: number) => value < 0.5 ? 4 * value ** 3 : 1 - (-2 * value + 2) ** 3 / 2;
  const view = (angle: number, tilt: number, radius: number, target = center): CameraPose => {
    const a = angle * toRadians, t = tilt * toRadians;
    const eye = new Vector3(target.x + radius * Math.cos(t) * Math.cos(a), target.y + radius * Math.sin(t),
      target.z + radius * Math.cos(t) * Math.sin(a));
    return { eye, target, projection: "perspective", scale: 1, fov: 55 };
  };
  const poseAt = (time: number) => {
    const p = fraction(time);
    if (kind === "orbit") return view(45 + p * 360, 26, distance);
    if (kind === "flyover") {
      const t = smooth(p);
      const target = center.clone();
      target.y -= extents.y * 0.15 * t;
      return view(-110 + t * 150, 62 - 50 * t, distance * (2.4 - 1.65 * t), target);
    }
    if (kind === "reveal") return view(20 + p * 180, 32, distance);
    return view(-35 + p * 70, 22, distance * 0.95);
  };
  if (kind === "reveal") return { seconds, poseAt, geometryAt: time => ({
    layer: Math.round(bounds.min.y + smooth(Math.min(1, fraction(time) / 0.85)) * (extents.y - 1)),
  }) };
  if (kind === "cutaway") return { seconds, poseAt, geometryAt: time => {
    const p = fraction(time);
    const progress = p < 0.5 ? smooth(p * 2) : 1 - smooth((p - 0.5) * 2) * 0.35;
    return { section: { min: { x: 0, y: 0, z: 0 }, max: {
      x: Math.round(bounds.max.x - progress * (extents.x - 1) * 0.55), y: scene.size.height - 1, z: scene.size.length - 1,
    } } };
  } };
  return { seconds, poseAt };
}
