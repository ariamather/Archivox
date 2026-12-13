export type Position = { x: number; y: number; z: number };
export type PartBox = { min: Position; max: Position };
export type ScenePart = PartBox & {
  id: string; name: string; manual?: true; parent?: string; group?: string; note?: string;
  boxes?: PartBox[]; cells?: Position[]; blocks?: string[];
};
export type PartChange = ScenePart | { id: string; removed: true };

function position(value: unknown): Position {
  if (value === null || typeof value !== "object") throw new TypeError("Invalid part coordinates");
  const { x, y, z } = value as Position;
  if (![x, y, z].every(Number.isSafeInteger)) throw new RangeError("Invalid part coordinates");
  return { x, y, z };
}

function contains(box: PartBox, p: Position) {
  return p.x >= box.min.x && p.x <= box.max.x && p.y >= box.min.y && p.y <= box.max.y && p.z >= box.min.z && p.z <= box.max.z;
}

function pointKey(p: Position) {
  return `${p.x},${p.y},${p.z}`;
}

function readBox(min: unknown, max: unknown): PartBox {
  const box = { min: position(min), max: position(max) };
  if (!contains(box, box.min) || !contains(box, box.max)) throw new RangeError("Invalid part bounds");
  return box;
}

function optionalText(value: unknown, limit: number, allowBlank = false) {
  if (value === undefined) return;
  if (typeof value !== "string" || !allowBlank && !value.trim() || value.length > limit) throw new TypeError("Invalid part metadata");
  return value;
}

function readPartDetails(value: Record<string, unknown>, bounds: PartBox) {
  if (value.manual !== true && value.manual !== undefined) throw new TypeError("Invalid part source");
  const parent = optionalText(value.parent, 256);
  if (parent === value.id) throw new TypeError("A part cannot parent itself");
  const group = optionalText(value.group, 48);
  const note = optionalText(value.note, 300, true);
  const details: Partial<ScenePart> = {
    ...(value.manual ? { manual: true } : {}), ...(parent ? { parent } : {}),
    ...(group ? { group } : {}), ...(note === undefined ? {} : { note }),
  };
  if (value.boxes !== undefined) {
    if (!Array.isArray(value.boxes) || value.boxes.length > 64) throw new TypeError("Invalid part boxes");
    details.boxes = value.boxes.map(box => {
      const result = readBox(box?.min, box?.max);
      if (!contains(bounds, result.min) || !contains(bounds, result.max)) throw new RangeError("Part box exceeds its bounds");
      return result;
    });
  }
  if (value.cells !== undefined) {
    if (!Array.isArray(value.cells) || value.cells.length > 200_000) throw new TypeError("Invalid part cells");
    details.cells = value.cells.map(cell => {
      const result = position(cell);
      if (!contains(bounds, result)) throw new RangeError("Part cell exceeds its bounds");
      return result;
    });
  }
  if (value.blocks !== undefined) {
    if (!Array.isArray(value.blocks) || !value.blocks.length || value.blocks.length > 64 || value.blocks.some(block =>
      typeof block !== "string" || block.length > 512 || !/^[a-z0-9_.-]+:[a-z0-9_/.-]+$/u.test(block))) throw new TypeError("Invalid part block filter");
    details.blocks = [...new Set(value.blocks as string[])];
  }
  if (value.manual && !details.boxes?.length && !details.cells?.length) throw new TypeError("A manual part requires a box or a cell");
  return details;
}

export function readPartChange(value: unknown): PartChange {
  if (value === null || typeof value !== "object" || !("id" in value) ||
      typeof value.id !== "string" || !value.id.trim() || value.id.length > 256) throw new TypeError("Invalid part ID");
  if ("removed" in value) {
    if (value.removed !== true) throw new TypeError("Invalid part removal");
    return { id: value.id, removed: true };
  }
  if (!("name" in value) || typeof value.name !== "string" || !value.name.trim() || value.name.length > 256 ||
      !("min" in value) || !("max" in value)) throw new TypeError("Invalid named part");
  const box = readBox(value.min, value.max);
  return { id: value.id, name: value.name, ...box, ...readPartDetails(value as Record<string, unknown>, box) };
}

export function clonePart(part: ScenePart): ScenePart {
  return { ...part, min: { ...part.min }, max: { ...part.max },
    ...(part.boxes ? { boxes: part.boxes.map(box => ({ min: { ...box.min }, max: { ...box.max } })) } : {}),
    ...(part.cells ? { cells: part.cells.map(cell => ({ ...cell })) } : {}),
    ...(part.blocks ? { blocks: [...part.blocks] } : {}),
  };
}

function samePoint(a: Position, b: Position) {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

function sameArray<T>(a: T[] | undefined, b: T[] | undefined, equals: (a: T, b: T) => boolean) {
  if (!a || !b) return a === b;
  return a.length === b.length && a.every((item, i) => equals(item, b[i]));
}

export function samePart(a: ScenePart | undefined, b: ScenePart | undefined): boolean {
  if (!a || !b) return a === b;
  return a.name === b.name && samePoint(a.min, b.min) && samePoint(a.max, b.max) &&
    a.manual === b.manual && a.parent === b.parent && a.group === b.group && a.note === b.note &&
    sameArray(a.boxes, b.boxes, (x, y) => samePoint(x.min, y.min) && samePoint(x.max, y.max)) &&
    sameArray(a.cells, b.cells, samePoint) && sameArray(a.blocks, b.blocks, (x, y) => x === y);
}

export function partMatcher(part: ScenePart) {
  const cells = part.cells?.length ? new Set(part.cells.map(pointKey)) : undefined;
  const boxes = part.boxes ?? (part.cells ? [] : [part]);
  const blocks = part.blocks ? new Set(part.blocks) : undefined;
  return (position: Position & { state?: string }) => contains(part, position) &&
    (!blocks || position.state === undefined || blocks.has(position.state.split("[", 1)[0])) &&
    (boxes.some(box => contains(box, position)) || cells?.has(pointKey(position)) === true);
}
