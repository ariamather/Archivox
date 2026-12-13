type Point = { x: number; y: number; z: number };
export type SavedCamera = { id: string; name: string; eye: Point; target: Point; projection: "perspective" | "orthographic"; scale: number };
export type SavedSpawn = Point & { facing: "north" | "south" | "east" | "west" };
export type SavedTourStop = {
  position: Point; target: Point; travel?: number; hold?: number; look?: number; fov?: number; label?: string;
};
export type InspectionSettings = { waypoints: SavedCamera[]; supplies: Record<string, number>; blocksPerMinute: number;
  spawn?: SavedSpawn; route?: SavedTourStop[] };
export const emptyInspection: InspectionSettings = { waypoints: [], supplies: {}, blocksPerMinute: 20 };

function invalid(): never { throw new Error("工程包中的导览或备料记录无效。"); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function point(value: unknown): Point {
  const { x, y, z } = object(value);
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number" || ![x,y,z].every(Number.isFinite)) invalid();
  return { x, y, z };
}

export function readSavedSpawn(value: unknown): SavedSpawn {
  const position = point(value);
  const { facing } = object(value);
  if (!Object.values(position).every(coordinate => Number.isSafeInteger(coordinate) && coordinate >= 0) ||
      facing !== "north" && facing !== "south" && facing !== "east" && facing !== "west") invalid();
  return { ...position, facing };
}

function numberInRange(value: unknown, min: number, max: number) {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) invalid();
  return value;
}

export function readSavedTour(value: unknown): SavedTourStop[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > 64) invalid();
  return value.map(entry => {
    const stop = object(entry);
    const position = point(stop.position), target = point(stop.target);
    if ([...Object.values(position), ...Object.values(target)].some(coordinate => Math.abs(coordinate) > 9999) ||
        position.x === target.x && position.y === target.y && position.z === target.z ||
        stop.label !== undefined && (typeof stop.label !== "string" || stop.label.length > 60)) invalid();
    const travel = numberInRange(stop.travel, 0, 60), hold = numberInRange(stop.hold, 0, 30);
    const look = numberInRange(stop.look, 0, 240), fov = numberInRange(stop.fov, 25, 90);
    return { position, target, ...(travel !== undefined && { travel }), ...(hold !== undefined && { hold }),
      ...(look !== undefined && { look }), ...(fov !== undefined && { fov }), ...(typeof stop.label === "string" && { label: stop.label }) };
  });
}

export function readInspection(value: unknown): InspectionSettings {
  const { waypoints, supplies, blocksPerMinute, spawn, route } = object(value);
  if (!Array.isArray(waypoints) || waypoints.length > 256 || !Number.isInteger(blocksPerMinute) || Number(blocksPerMinute) < 1 || Number(blocksPerMinute) > 3600) invalid();
  const ids = new Set<string>();
  const cameras = waypoints.map((entry): SavedCamera => {
    const { id, name, projection, scale, eye, target } = object(entry);
    if (typeof id !== "string" || !id.length || id.length > 256 || ids.has(id) || typeof name !== "string" || name.length > 256 ||
        (projection !== "perspective" && projection !== "orthographic") || typeof scale !== "number" || !Number.isFinite(scale) || scale <= 0) invalid();
    ids.add(id);
    return { id, name, projection, scale, eye: point(eye), target: point(target) };
  });
  const rows = Object.entries(object(supplies));
  if (rows.length > 65536) invalid();
  const inventory: Record<string, number> = {};
  for (const [id, count] of rows) {
    if (!/^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(id) || !Number.isSafeInteger(count) || Number(count) < 0) invalid();
    inventory[id] = Number(count);
  }
  return { waypoints: cameras, supplies: inventory, blocksPerMinute: Number(blocksPerMinute),
    ...(spawn !== undefined && { spawn: readSavedSpawn(spawn) }), ...(route !== undefined && { route: readSavedTour(route) }) };
}
