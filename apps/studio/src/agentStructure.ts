import { isWorkflowObject } from "../../../packages/core/src/workflowGeometry.ts";
import { finiteInRange } from "../../../packages/core/src/workflowNumbers.ts";
import { readPosition } from "../../../packages/agent-tools/src/index.ts";
import type { PartChange } from "../../../packages/core/src/index.ts";
import type { ScenePart } from "../../../packages/core/src/parts.ts";
import { parseBlockState } from "../../../packages/mod-resources/src/blockstates.ts";
import { buildAxes, buildPositionKey, buildVolume, containsBuildPosition, type BuildPosition, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";

const tools = ["construction.set_components", "construction.set_selection", "construction.set_view"] as const;
export type StructureTool = (typeof tools)[number];
export function isStructureTool(name: string): name is StructureTool { return tools.some(tool => tool === name); }

function object(value: unknown, field: string) {
  if (!isWorkflowObject(value)) throw new TypeError(`Expected an object for ${field}.`);
  return value;
}

function list(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) throw new RangeError(`${field} accepts at most ${max} entries.`);
  return value;
}

function text(value: unknown, field: string, max: number, allowBlank = false) {
  if (typeof value !== "string" || value.length > max || !allowBlank && !value.trim()) throw new TypeError(`Invalid ${field}.`);
  return value;
}

export function readStructureBox(value: unknown, plot: BuildVolume, field = "box"): BuildVolume {
  const input = object(value, field);
  const min = readPosition(input.from, `${field}.from`);
  const max = readPosition(input.to, `${field}.to`);
  if (!containsBuildPosition(plot, min) || !containsBuildPosition(plot, max) || buildAxes.some(axis => min[axis] > max[axis])) {
    throw new RangeError(`${field} corners must be ordered and inside the project.`);
  }
  return { min, max };
}

function partId(value: unknown, field: string) {
  const id = text(value, field, 48);
  if (!/^[A-Za-z0-9][\w-]{0,47}$/u.test(id)) throw new TypeError(`Invalid ${field}.`);
  return id;
}

function filterBlock(value: unknown) {
  const input = text(value, "component block", 512);
  const id = input.split("[", 1)[0];
  const parsed = parseBlockState(id.includes(":") ? input : "minecraft:" + input);
  if (!parsed) throw new TypeError("Invalid component block ID.");
  return parsed.id;
}

export function readManualComponents(input: unknown, plot: BuildVolume, previous: readonly ScenePart[]) {
  const parts = new Map<string, ScenePart>();
  const reserved = new Set(previous.filter(part => !part.manual).map(part => part.id));
  let cellTotal = 0;
  for (const value of list(input, "components", 256)) {
    const row = object(value, "component");
    const id = partId(row.id, "component ID");
    if (parts.has(id) || reserved.has(id)) throw new Error(`Component ID ${id} is already in use.`);
    const name = text(row.name, "component name", 80).trim();
    const parent = row.parent === undefined ? undefined : partId(row.parent, "component parent");
    const group = row.group === undefined ? undefined : text(row.group, "component group", 48).trim();
    const note = row.note === undefined ? undefined : text(row.note, "component note", 300, true);
    const boxes = list(row.boxes ?? [], "component boxes", 64).map(box => readStructureBox(box, plot));
    const distinct = new Map<string, BuildPosition>();
    for (const item of list(row.cells ?? [], "component cells", 200_000)) {
      if (++cellTotal > 200_000) throw new RangeError("Components may contain at most 200,000 explicit cells in total.");
      const cell = readPosition(item, "component cell");
      if (!containsBuildPosition(plot, cell)) throw new RangeError("Component cell is outside the project.");
      distinct.set(buildPositionKey(cell), cell);
    }
    const cells = [...distinct.values()];
    const first = boxes[0]?.min ?? cells[0];
    if (!first) throw new TypeError("Each component requires a box or a cell.");
    const bounds = buildVolume(first, first);
    function cover(min: BuildPosition, max: BuildPosition) {
      for (const axis of buildAxes) {
        bounds.min[axis] = Math.min(bounds.min[axis], min[axis]);
        bounds.max[axis] = Math.max(bounds.max[axis], max[axis]);
      }
    }
    for (const box of boxes) cover(box.min, box.max);
    for (const cell of cells) cover(cell, cell);
    const blocks = row.blocks === undefined ? undefined : [...new Set(list(row.blocks, "component block filter", 64).map(filterBlock))];
    if (blocks && !blocks.length) throw new TypeError("The component block filter cannot be empty.");
    parts.set(id, { id, name, ...bounds, manual: true, boxes, cells,
      ...(parent ? { parent } : {}), ...(group ? { group } : {}), ...(note !== undefined ? { note } : {}), ...(blocks ? { blocks } : {}) });
  }
  for (const part of parts.values()) {
    const visited = new Set([part.id]);
    let parent = part.parent;
    while (parent) {
      if (visited.has(parent)) throw new Error("The component hierarchy contains a cycle.");
      visited.add(parent);
      const ancestor = parts.get(parent);
      if (!ancestor) throw new Error(`Unknown component parent ${parent}.`);
      parent = ancestor.parent;
    }
  }
  const replaced: PartChange[] = previous.filter(part => part.manual && !parts.has(part.id)).map(({ id }) => ({ id, removed: true }));
  return { count: parts.size, changes: [...replaced, ...parts.values()] };
}

export function readStructureSelection(args: Record<string, unknown>, plot: BuildVolume) {
  const clear = args.clear === true;
  if (clear === (args.box !== undefined)) throw new TypeError("Supply a box or clear=true.");
  return clear ? null : readStructureBox(args.box, plot);
}

export type StructureCamera = "perspective" | "front" | "back" | "left" | "right" | "top" | "bottom";
export type StructureLighting = "studio" | "sunset" | "night";
export type StructureMarkTool = "orbit" | "block" | "select" | "mask" | "unmask" | "surface" | "unsurface" | "smart" | "unsmart";
export type AgentViewCommand = {
  id: string; camera?: StructureCamera; fov?: number; focus?: BuildVolume | null;
  pose?: { position: BuildPosition; target: BuildPosition } | null; lighting?: StructureLighting; fit?: boolean;
  marking?: StructureMarkTool; brushSize?: number; brushSpace?: boolean; grid?: boolean;
};

export type AgentStructureView = Omit<AgentViewCommand, "id" | "fit"> & {
  maxLayer?: number; blocksOpen?: boolean; buildOpen?: boolean; showPreview?: boolean;
};

export function structureViewData({ focus, marking: _marking, ...view }: AgentStructureView) {
  return { ...view, ...(focus === undefined ? {} : { focus: focus ? { from: focus.min, to: focus.max } : null }) };
}

export function structurePartVisibility(keys: unknown, parts: readonly ScenePart[]) {
  const hidden: string[] = [];
  const isolated: string[] = [];
  for (const value of list(keys, "hidden parts", 128)) {
    const key = text(value, "part visibility key", 200);
    const colon = key.indexOf(":");
    const type = key.slice(0, colon);
    const id = key.slice(colon + 1);
    const matches = type === "part" || type === "onlypart" ? parts.filter(part =>
      part.id === "voxel-part:" + id || part.id === id)
      : type === "component" || type === "only" ? parts.filter(part => part.id === id) : [];
    if (matches.length !== 1) throw new RangeError(`Unknown or ambiguous part visibility key ${key}.`);
    const target = type === "onlypart" || type === "only" ? isolated : hidden;
    if (!target.includes(matches[0].id)) target.push(matches[0].id);
  }
  return { hidden, isolated };
}

function vector(value: unknown, label: string) {
  const { x, y, z } = object(value, label);
  if ([x, y, z].some(n => !finiteInRange(n, -9999, 9999))) {
    throw new RangeError(`Invalid ${label}.`);
  }
  return { x: x as number, y: y as number, z: z as number };
}

export function readStructureCamera(args: Record<string, unknown>, plot: BuildVolume): Omit<AgentViewCommand, "id"> {
  const focus = args.clearFocus === true ? null : args.focus === undefined ? undefined : readStructureBox(args.focus, plot, "focus");
  let pose: AgentViewCommand["pose"];
  if (args.pose !== undefined) {
    const input = object(args.pose, "pose");
    const position = vector(input.position, "camera position");
    const target = vector(input.target, "camera target");
    if (buildAxes.every(axis => position[axis] === target[axis])) throw new RangeError("Camera position and target must differ.");
    pose = { position, target };
  } else if (args.clearFocus === true) pose = null;
  return { focus, pose, camera: args.camera as StructureCamera | undefined, lighting: args.lighting as StructureLighting | undefined,
    fov: args.fov as number | undefined, fit: args.fit as boolean | undefined };
}
