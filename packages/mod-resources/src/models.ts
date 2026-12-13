import { finiteInRange, integerInRange } from "../../core/src/workflowNumbers.ts";
import { resourceIdentifier, resourceObject, readRotationDegrees, type RotationDegrees as QuarterTurn } from "./resource-values.ts";
import { textureHeader } from "./png-header.ts";
import { conditionApplies, maxBlockStateEntries, parseBlockState, readVariant, type BlockStateResource, type Condition } from "./blockstates.ts";
type Vector = [number, number, number];
type UV = [number, number];
type Rectangle = [number, number, number, number];
type Quad = [Vector, Vector, Vector, Vector];
type Axis = 0 | 1 | 2;
type SignedAxis = 1 | 2 | 3 | -1 | -2 | -3;

const faceNames = ["east", "west", "up", "down", "south", "north"] as const;
const normals = [1, -1, 2, -2, 3, -3] as const;
const textureAxes: readonly [SignedAxis, SignedAxis][] = [[-3, -2], [3, -2], [1, 3], [1, -3], [1, -2], [-1, -2]];
const faceAxes: readonly [Axis, Axis][] = [[1, 2], [2, 1], [2, 0], [0, 2], [0, 1], [1, 0]];
const bounds = [16, 16, 16] satisfies Vector;
const origin = [0, 0, 0] satisfies Vector;
const modelPath = /^assets\/[a-z0-9_.-]+\/models\/[a-z0-9_./-]+\.json$/;
const texturePath = /^assets\/[a-z0-9_.-]+\/textures\/[a-z0-9_./-]+\.png$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export const isBlockModelEntry = (path: string) => modelPath.test(path) || texturePath.test(path);

export type ModelFace = { tinted?: boolean; tintIndex?: number; texture?: Uint8Array; uv: Rectangle; turn: QuarterTurn; cull: boolean; cullDirection?: number };
type ElementRotation = { axis: Axis; angle: number; origin: Vector; rescale: boolean };
type ModelElement = { min: Vector; max: Vector; faces: (ModelFace | undefined)[]; rotation?: ElementRotation; shade?: false };
type BlockModel = { elements: ModelElement[]; complete: boolean; cutout: boolean; particle?: Uint8Array };
export type BlockModelCache = Map<string, BlockModel | undefined>;
type ModelChoice = { model: BlockModel; x: QuarterTurn; y: QuarterTurn; uvlock: boolean };
export type BlockPreviewResource = {
  defaults?: Record<string, string>;
  parts?: { when?: Condition; choice?: ModelChoice }[];
  variants: { conditions: [string, string[]][]; modelId: string; choice?: ModelChoice }[];
};
export type PreviewFace = { tinted?: boolean; texture?: Uint8Array; cull: boolean; cullDirection?: number; shade?: false;
  direction: number; vertices: Quad; uv: (vertex: Vector) => UV };
export type PreviewBox = { min: Vector; max: Vector; faces: (PreviewFace | undefined)[]; complex?: boolean };

function coordinate(axis: SignedAxis): Axis { return (Math.abs(axis) - 1) as Axis; }

function component(point: Vector, axis: SignedAxis) {
  return axis > 0 ? point[coordinate(axis)] : 16 - point[coordinate(axis)];
}

function defaultUV(min: Vector, max: Vector, index: number): Rectangle {
  const [u, v] = textureAxes[index];
  return [component(u > 0 ? min : max, u), component(v > 0 ? min : max, v),
    component(u > 0 ? max : min, u), component(v > 0 ? max : min, v)];
}

function templateBox(min: Vector, max: Vector, textures: string[], omit: string[] = [], rotateUp = false) {
  return {
    from: min,
    to: max,
    faces: Object.fromEntries(faceNames.flatMap((face, index) => {
      if (omit.includes(face)) return [];
      const axis = coordinate(normals[index]);
      const cullface = (index % 2 === 0 ? max[axis] === 16 : min[axis] === 0) ? face : undefined;
      return [[face, { texture: textures[index], cullface, rotation: rotateUp && face === "up" ? 180 : undefined }]];
    })),
  };
}

const stairsTextures = ["#side", "#side", "#top", "#bottom", "#side", "#side"];
const templateTextures = faceNames.map((name) => "#" + name);
const columnTextures = { east: "#side", west: "#side", north: "#side", south: "#side", up: "#end", down: "#end" };
const stairsBase = templateBox(origin, [16, 8, 16], stairsTextures);
const stairsStep = templateBox([8, 8, 0], bounds, stairsTextures, ["down"]);
// Standard templates referenced by mod JARs usually live in the separate game client.
const templates = new Map<string, Record<string, unknown>>(Object.entries({
  block: {},
  cube: { elements: [templateBox(origin, bounds, templateTextures)] },
  cube_all: { parent: "minecraft:block/cube", textures: Object.fromEntries(faceNames.map((face) => [face, "#all"])) },
  cube_column: { parent: "minecraft:block/cube", textures: columnTextures },
  cube_column_horizontal: { textures: columnTextures, elements: [templateBox(origin, bounds, templateTextures, [], true)] },
  stairs: { elements: [stairsBase, stairsStep] },
  inner_stairs: { elements: [stairsBase, stairsStep, templateBox([0, 8, 8], [8, 16, 16], stairsTextures, ["down", "east"])] },
  outer_stairs: { elements: [stairsBase, templateBox([8, 8, 8], bounds, stairsTextures, ["down"])] },
  slab: { elements: [stairsBase] },
  slab_top: { elements: [templateBox([0, 8, 0], bounds, stairsTextures)] },
}));

function modelDefinition(id: string, entries: Record<string, Uint8Array>) {
  const [namespace, path] = id.split(":");
  const bytes = entries[`assets/${namespace}/models/${path}.json`];
  if (bytes) {
    try { return resourceObject(JSON.parse(decoder.decode(bytes))); } catch { return undefined; }
  }
  return namespace === "minecraft" && path.startsWith("block/") ? templates.get(path.slice(6)) : undefined;
}

function png(id: string, entries: Record<string, Uint8Array>) {
  const [namespace, path] = id.split(":");
  const bytes = entries[`assets/${namespace}/textures/${path}.png`];
  const header = bytes && textureHeader(bytes);
  if (header && header.height >= header.width) return bytes;
}

function texture(value: string, variables: Map<string, string>, entries: Record<string, Uint8Array>) {
  const seen = new Set<string>();
  while (value.startsWith("#")) {
    if (seen.has(value)) return undefined;
    seen.add(value);
    value = variables.get(value.slice(1)) ?? "";
  }
  const id = resourceIdentifier(value);
  return id ? png(id, entries) : undefined;
}

function finiteCoordinates(value: unknown, length: number, min: number, max: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(part => finiteInRange(part, min, max));
}

const elementAxes = new Map<string, Axis>([["x", 0], ["y", 1], ["z", 2]]);
const elementAngles: readonly unknown[] = [0, 22.5, -22.5, 45, -45];

function elementRotation(value: unknown): ElementRotation | undefined {
  const rotation = resourceObject(value);
  if (!rotation || !finiteCoordinates(rotation.origin, 3, -4096, 4096)) return;
  const { angle, rescale } = rotation;
  const axis = elementAxes.get(rotation.axis as string);
  if (axis === undefined || !elementAngles.includes(angle)) return;
  return { axis, angle: angle as number, origin: rotation.origin as Vector, rescale: rescale === true };
}

function readElement(value: unknown, variables: Map<string, string>, entries: Record<string, Uint8Array>): ModelElement | undefined {
  const definition = resourceObject(value);
  if (!definition || !finiteCoordinates(definition.from, 3, -16, 32) || !finiteCoordinates(definition.to, 3, -16, 32)) return undefined;
  const rotation = elementRotation(definition.rotation);
  if (definition.rotation !== undefined && !rotation) return undefined;
  const min = definition.from as Vector;
  const max = definition.to as Vector;
  const rawFaces = resourceObject(definition.faces);
  if (!rawFaces || Object.keys(rawFaces).length === 0) return undefined;
  const faces: ModelElement["faces"] = Array(faceNames.length);
  for (const [index, name] of faceNames.entries()) {
    if (rawFaces[name] === undefined) continue;
    const face = resourceObject(rawFaces[name]);
    if (!face || typeof face.texture !== "string") return undefined;
    const turn = readRotationDegrees(face.rotation);
    if (turn === undefined || face.uv !== undefined && !finiteCoordinates(face.uv, 4, -4096, 4096)) return undefined;
    const [u, v] = faceAxes[index];
    if (min[u] === max[u] || min[v] === max[v]) continue;
    const uv = (face.uv as Rectangle | undefined) ?? defaultUV(min, max, index);
    const cullDirection = faceNames.indexOf(face.cullface as typeof faceNames[number]);
    const tintIndex = integerInRange(face.tintindex) ? face.tintindex : undefined;
    faces[index] = { ...(tintIndex === 0 && { tinted: true }), ...(tintIndex !== undefined && { tintIndex }),
      texture: texture(face.texture, variables, entries), uv, turn, cull: cullDirection >= 0, ...(cullDirection >= 0 && { cullDirection }) };
  }
  if (!faces.some(Boolean)) return undefined;
  return { min, max, faces, ...(rotation?.angle && { rotation }), ...(definition.shade === false && { shade: false }) };
}

function loadModel(id: string, entries: Record<string, Uint8Array>): BlockModel | undefined {
  const variables = new Map<string, string>();
  const ancestors = new Set<string>();
  let elements: unknown[] | undefined;
  let cutout = false;
  let customLoader = false;
  let next: string | undefined = id;
  while (next) {
    if (ancestors.has(next) || ancestors.size >= 24) return undefined;
    ancestors.add(next);
    const definition = modelDefinition(next, entries);
    if (!definition) return undefined;
    if (definition.loader !== undefined) customLoader = true;
    if (definition.render_type !== undefined && definition.render_type !== "minecraft:solid") cutout = true;
    const inherited = resourceObject(definition.textures);
    if (inherited) for (const [key, value] of Object.entries(inherited)) {
      if (!variables.has(key) && typeof value === "string") variables.set(key, value);
    }
    if (elements === undefined && Array.isArray(definition.elements)) elements = definition.elements;
    next = definition.parent === undefined ? undefined : resourceIdentifier(definition.parent);
    if (definition.parent !== undefined && !next) return undefined;
  }
  const particle = texture("#particle", variables, entries);
  const particleOnly = particle && { elements: [], cutout, complete: false, particle };
  if (customLoader || !elements?.length || elements.length > 32) return particleOnly;
  const parsed = elements.map((element) => readElement(element, variables, entries));
  if (!parsed.every((element) => element !== undefined)) return particleOnly;
  return { elements: parsed, cutout, complete: parsed.every(({ faces }) => faces.every((face) => !!face?.texture)),
    ...(particle && { particle }) };
}

function sameCoordinates(a: readonly number[], b: readonly number[]) {
  return a.every((value, index) => value === b[index]);
}

function sameElement(a: ModelElement, b: ModelElement) {
  if (!sameCoordinates(a.min, b.min) || !sameCoordinates(a.max, b.max) || a.shade !== b.shade) return false;
  if (a.rotation?.axis !== b.rotation?.axis || a.rotation?.angle !== b.rotation?.angle || a.rotation?.rescale !== b.rotation?.rescale
    || a.rotation && b.rotation && !sameCoordinates(a.rotation.origin, b.rotation.origin)) return false;
  return faceNames.every((_, index) => {
    const first = a.faces[index];
    const second = b.faces[index];
    if (!first || !second) return first === second;
    return first.texture === second.texture && first.tintIndex === second.tintIndex && first.turn === second.turn
      && first.cull === second.cull && first.cullDirection === second.cullDirection && sameCoordinates(first.uv, second.uv);
  });
}

function restingModel(block: BlockModel, modelId: string, statePath: string, entries: Record<string, Uint8Array>) {
  const [namespace, path] = modelId.split(":");
  const prefix = `assets/${namespace}/blockstates/`;
  if (!block.complete || !path.startsWith("block/") || !statePath.startsWith(prefix) || !statePath.endsWith(".json")) return block;
  const itemId = resourceIdentifier(`${namespace}:item/${statePath.slice(prefix.length, -5)}`);
  const item = itemId && loadModel(itemId, entries);
  if (!item || !item.complete || item.cutout !== block.cutout || item.elements.length <= block.elements.length) return block;

  // Some inventory models include a static pose for pieces that move in-game.
  // Reuse just the additions if every block element has an identical counterpart.
  const additions = item.elements.slice();
  for (const element of block.elements) {
    const matched = additions.findIndex(candidate => sameElement(element, candidate));
    if (matched < 0) return block;
    additions.splice(matched, 1);
  }
  return { ...block, elements: [...block.elements, ...additions] };
}

export function readBlockPreview(blockstate: unknown, entries: Record<string, Uint8Array>, cache: BlockModelCache,
  states?: BlockStateResource): BlockPreviewResource | undefined {
  function resolve(value: unknown, statePath?: string) {
    // Use the first authored alternative for a deterministic studio preview.
    const variant = resourceObject(Array.isArray(value) ? value[0] : value);
    const modelId = resourceIdentifier(variant?.model);
    if (!variant || !modelId) return;
    const x = readRotationDegrees(variant.x);
    const y = readRotationDegrees(variant.y);
    let choice: ModelChoice | undefined;
    if (x !== undefined && y !== undefined && variant.z === undefined) {
      if (!cache.has(modelId)) cache.set(modelId, loadModel(modelId, entries));
      const model = cache.get(modelId);
      const uvlock = variant.uvlock === true;
      if (model) {
        const preview = statePath && x === 0 && y === 0 && !uvlock ? restingModel(model, modelId, statePath, entries) : model;
        choice = { model: preview, x, y, uvlock };
      }
    }
    return { modelId, choice };
  }

  const definition = resourceObject(blockstate);
  if (Array.isArray(definition?.multipart) && states?.parts) {
    const raw = definition.multipart;
    if (states.status !== "parsed" || states.parts.length > 128) return;
    return { variants: [], parts: states.parts.map(({ index, when }) =>
      ({ when, choice: resolve(resourceObject(raw[index])?.apply)?.choice })) };
  }
  const variants = resourceObject(definition?.variants);
  if (!variants) return;
  const conditions = Object.keys(variants).sort().slice(0, maxBlockStateEntries);
  const unconditional = conditions.length === 1 && conditions[0] === "" && resourceObject(variants[""]);
  const restingPath = unconditional && definition?.multipart === undefined && states?.status === "parsed" && states.source === "variants"
    ? states.path : undefined;
  const result: BlockPreviewResource["variants"] = [];
  for (const condition of conditions) {
    const values = readVariant(condition);
    const resolved = resolve(variants[condition], restingPath);
    if (values && resolved) result.push({ conditions: Object.entries(values), ...resolved });
  }
  return result.length ? { variants: result } : undefined;
}

function activeChoices(preview: BlockPreviewResource | undefined, state: string) {
  if (!preview) return undefined;
  const parsed = parseBlockState(state);
  if (!parsed) return undefined;
  const properties = { ...preview.defaults, ...parsed.properties };
  if (preview.parts) {
    return preview.parts.filter(part => !part.when || conditionApplies(part.when, key => properties[key])).map(part => part.choice);
  }
  // Legacy bare block IDs may predate placement of imported states. Use a declared model until edited.
  let partial: BlockPreviewResource["variants"][number] | undefined;
  for (const variant of preview.variants) {
    if (variant.conditions.some(([key, values]) => Object.hasOwn(properties, key) && !values.includes(properties[key]))) continue;
    if (variant.conditions.every(([key]) => Object.hasOwn(properties, key))) return [variant.choice];
    partial ??= variant;
  }
  return partial && [partial.choice];
}

function match(preview: BlockPreviewResource | undefined, state: string) {
  const choices = activeChoices(preview, state);
  if (choices?.length && choices.every((choice): choice is ModelChoice => choice !== undefined && choice.model.elements.length > 0)) return choices;
}

/** Resolved particle textures can describe a state even when its geometry is supplied at runtime. */
export function blockPreviewParticles(preview: BlockPreviewResource | undefined, state: string) {
  return activeChoices(preview, state)?.flatMap(choice => choice?.model.particle ? [choice.model.particle] : []) ?? [];
}

export function blockPreviewStatus(preview: BlockPreviewResource | undefined, state: string): "model" | "geometry" | "placeholder" {
  const choices = match(preview, state);
  if (!choices) return "placeholder";
  return choices.every(choice => choice.model.complete) ? "model" : "geometry";
}

function orient(point: Vector, x: QuarterTurn, y: QuarterTurn): Vector {
  let [a, b, c] = point;
  // Variant quarter turns use the block center and apply X before Y.
  for (let i = 0; i < x; i += 90) [b, c] = [c, 16 - b];
  for (let i = 0; i < y; i += 90) [a, c] = [16 - c, a];
  return [a, b, c];
}

function rotatedAxes({ x, y }: ModelChoice): SignedAxis[] {
  const rotatedOrigin = orient(origin, x, y);
  return bounds.map((_, axis) => {
    const endpoint = [...origin] as Vector;
    endpoint[axis] = 1;
    const rotated = orient(endpoint, x, y);
    const changed = rotated.findIndex((value, index) => value !== rotatedOrigin[index]);
    return ((changed + 1) * Math.sign(rotated[changed] - rotatedOrigin[changed])) as SignedAxis;
  });
}

function signed(axis: SignedAxis, orientation: SignedAxis[]): SignedAxis {
  return (orientation[coordinate(axis)] * Math.sign(axis)) as SignedAxis;
}

function rotateElement(point: Vector, { axis, angle, origin, rescale }: ElementRotation): Vector {
  const radians = angle * Math.PI / 180;
  const sin = Math.sin(radians);
  const cos = Math.cos(radians);
  const scale = rescale ? 1 / cos : 1;
  const u = (axis + 1) % 3;
  const v = (axis + 2) % 3;
  const a = point[u] - origin[u];
  const b = point[v] - origin[v];
  const rotated = [...point] as Vector;
  rotated[u] = origin[u] + (a * cos - b * sin) * scale;
  rotated[v] = origin[v] + (a * sin + b * cos) * scale;
  return rotated;
}

function offset(a: Vector, b: Vector): Vector { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function dot(a: Vector, b: Vector) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

function quadDirection(u: Vector, v: Vector) {
  const normal = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
  const axis = normal.reduce((best, value, i) => Math.abs(value) > Math.abs(normal[best]) ? i : best, 0);
  return axis * 2 + Number(normal[axis] < 0);
}

function faceCorners(index: number) {
  const normal = normals[index];
  const edge = normal > 0 ? 1 << coordinate(normal) : 0;
  const [u, v] = faceAxes[index].map(axis => 1 << axis);
  return [edge, edge | u, edge | u | v, edge | v] as const;
}

function sampleFace(face: ModelFace, corner: number, index: number, rotatedIndex: number, orientation: SignedAxis[], uvlock: boolean): UV {
  const [left, top, right, bottom] = face.uv;
  let [s, t] = textureAxes[index].map(axis => Number(Boolean(corner & (1 << coordinate(axis))) !== (axis < 0)));
  for (let i = 0; i < face.turn; i += 90) [s, t] = [t, 1 - s];
  let sample: UV = [(left + s * (right - left)) / 16, (top + t * (bottom - top)) / 16];
  if (uvlock) {
    // Compare the rotated texture axes with the destination face's usual UV axes.
    const mapped = textureAxes[index].map(axis => signed(axis, orientation));
    sample = textureAxes[rotatedIndex].map(axis => {
      const component = coordinate(mapped[0]) === coordinate(axis) ? 0 : 1;
      return mapped[component] === axis ? sample[component] : 1 - sample[component];
    }) as UV;
  }
  // Keep oversized UVs inside the sprite so they cannot sample a neighboring atlas tile.
  return sample.map(value => Math.max(0, Math.min(1, value))) as UV;
}

export function blockPreviewGeometry(preview: BlockPreviewResource | undefined, state: string) {
  const choices = match(preview, state);
  if (!choices) return;
  return { boxes: choices.flatMap(orientedBoxes), cutout: choices.some(choice => choice.model.cutout) };
}

function orientedBoxes(choice: ModelChoice) {
  const { model, x, y, uvlock } = choice;
  const orientation = rotatedAxes(choice);
  return model.elements.map((element): PreviewBox => {
    // Retain the authored order of reversed bounds. Lamps use it to create inward-facing shade surfaces.
    const corners = Array.from({ length: 8 }, (_, i) => {
      const point = element.min.map((value, axis) => i & (1 << axis) ? element.max[axis] : value) as Vector;
      return orient(element.rotation ? rotateElement(point, element.rotation) : point, x, y).map(value => value / 16) as Vector;
    });
    const min = origin.map((_, axis) => Math.min(...corners.map(point => point[axis]))) as Vector;
    const max = origin.map((_, axis) => Math.max(...corners.map(point => point[axis]))) as Vector;
    const complex = !!element.rotation || element.min.some((value, axis) => value >= element.max[axis]);
    const faces: PreviewBox["faces"] = Array(faceNames.length);
    element.faces.forEach((face, index) => {
      if (!face) return;
      const rotatedIndex = normals.indexOf(signed(normals[index], orientation));
      const indices = faceCorners(index);
      const vertices = indices.map(corner => corners[corner]) as Quad;
      const [base, alongU, , alongV] = indices.map(corner => sampleFace(face, corner, index, rotatedIndex, orientation, uvlock));
      const u = offset(vertices[1], vertices[0]);
      const v = offset(vertices[3], vertices[0]);
      const lengthU = dot(u, u);
      const lengthV = dot(v, v);
      const cullIndex = face.cullDirection ?? index;
      faces[rotatedIndex] = {
        vertices, direction: complex ? quadDirection(u, v) : rotatedIndex,
        texture: face.texture, tinted: face.tinted, shade: element.shade, cull: face.cull,
        ...(face.cull && { cullDirection: normals.indexOf(signed(normals[cullIndex], orientation)) }),
        uv(vertex): UV {
          const local = offset(vertex, vertices[0]);
          const s = dot(local, u) / lengthU;
          const t = dot(local, v) / lengthV;
          return [base[0] + s * (alongU[0] - base[0]) + t * (alongV[0] - base[0]),
            base[1] + s * (alongU[1] - base[1]) + t * (alongV[1] - base[1])];
        },
      };
    });
    return { min, max, faces, complex };
  });
}

