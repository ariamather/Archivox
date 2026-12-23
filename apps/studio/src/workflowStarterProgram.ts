import { containsPoint } from "../../../packages/core/src/workflowGeometry.ts";
import type { NodeConfigMap } from "../../../packages/core/src/workflowModules/types.ts";
import type { Position } from "../../../packages/core/src/parts.ts";
import type { RolePaletteBinding, WorkflowPreset, WorkflowSceneState } from "../../../packages/core/src/workflow.ts";
import { blockState, stateParts } from "../../../packages/schematic/src/exchange-common.ts";

/** Volumes the exterior must leave open, including two cells at each exterior portal. */
export function plannedOpenings(plan: NonNullable<WorkflowSceneState["interiorPlan"]>) {
  return [...plan.guides.filter(guide => guide.kind === "opening").flatMap(guide => guide.boxes),
    ...plan.clearances.flatMap(clearance => clearance.boxes),
    ...plan.portals.filter(p => p.from === "outside" || p.to === "outside").map(({ position }) =>
      ({ min: position, max: { ...position, y: position.y + 1 } }))];
}

export interface StarterJob {
  partId: string;
  guideId: string;
  roles: Set<string>;
  cells: ({ position: Position; state: string } | { position: Position; apertureId: string })[];
}

/** The editable starter recipe uses the same candidate/ownership path as an agent-authored program. */
export function starterJobs(phase: NodeConfigMap["build"]["phase"], scene: WorkflowSceneState, palette: RolePaletteBinding, preset?: WorkflowPreset): StarterJob[] {
  const macro = scene.macro;
  const mass = macro?.guides.find(guide => guide.guideId === "house")?.boxes[0];
  if (!macro || !mass) throw new Error("自定义体量需要对应的建造程序。");
  const roles = new Map(palette.roles.map(binding => [binding.roleId, binding]));
  function role(id: string) {
    const binding = roles.get(id);
    if (!binding?.writable) throw new Error("建造前请绑定 " + id);
    return binding.state;
  }
  function fullState(state: string, properties: Record<string, string>) {
    const parsed = stateParts(state);
    return blockState(parsed.name, { ...parsed.properties, ...properties });
  }
  const jobs = new Map<string, StarterJob>();
  function job(id: string) {
    let current = jobs.get(id);
    if (!current) {
      current = { partId: id, guideId: id, roles: new Set(), cells: [] };
      jobs.set(id, current);
    }
    return current;
  }
  const reserved = phase !== "interior" && scene.interiorPlan ? plannedOpenings(scene.interiorPlan) : [];
  function put(id: string, x: number, y: number, z: number, state: string, roleId?: string) {
    const position = { x, y, z };
    if (reserved.some(box => containsPoint(box, position))) return;
    const part = job(id);
    if (roleId) part.roles.add(roleId);
    part.cells.push({ position, state });
  }
  if (phase !== "interior") {
    const shell = preset === "replication" ? macro.guides.find(guide => guide.guideId === "shell") : undefined;
    if (preset === "replication" && shell?.boxes.length !== 1) throw new Error("自定义外墙需要对应的建造程序。");
    const { min, max } = shell?.boxes[0] ?? mass;
    const stride = macro.bays?.find(b => b.guideId === "shell" && b.axis === "x")?.stride ?? 4;
    const centerX = Math.floor((min.x + max.x) / 2);
    const floor = role("@floor"), roof = role("@roof"), wall = role("@wall"), window = role("@window");
    for (const id of ["ground-floor", "upper-floor", "roof"]) {
      const guide = macro.guides.find(guide => guide.guideId === id);
      if (!guide) throw new Error("预设缺少导引 " + id);
      for (const { min, max } of guide.boxes) for (let z = min.z; z <= max.z; z++) {
        for (let y = min.y; y <= max.y; y++) for (let x = min.x; x <= max.x; x++) {
          put(id, x, y, z, id === "roof" ? roof : floor, id === "roof" ? "@roof" : "@floor");
        }
      }
    }
    for (let z = min.z; z <= max.z; z++) for (let x = min.x; x <= max.x; x++) {
      const frontOrBack = z === min.z || z === max.z;
      if (!frontOrBack && x !== min.x && x !== max.x) continue;
      for (const storey of macro.storeys) {
        const firstRow = Math.ceil(storey.surfaceY);
        const minY = shell ? Math.max(firstRow, min.y) : firstRow;
        const endY = shell ? Math.min(storey.nextFloorBottomY, max.y + 1) : storey.nextFloorBottomY;
        const doorFits = !shell || minY === firstRow && endY >= firstRow + 2;
        for (let y = minY; y < endY; y++) {
          const offset = y - storey.surfaceY;
          const isDoor = doorFits && x === centerX && z === max.z && storey.storeyId === "ground" && offset < 2;
          if (isDoor) {
            put("shell", x, y, z, fullState("minecraft:oak_door", { facing: "south", half: offset === 0 ? "lower" : "upper",
              hinge: "left", open: "false", powered: "false" }));
          } else {
            const windowBay = frontOrBack ? Math.abs(x - centerX) % stride === Math.floor(stride / 2) : z === Math.floor((min.z + max.z) / 2);
            const corner = (x === min.x || x === max.x) && frontOrBack;
            const glazed = offset === 1 && windowBay && !corner;
            put("shell", x, y, z, glazed ? window : wall, glazed ? "@window" : "@wall");
          }
        }
      }
    }
  } else {
    const interior = scene.interior;
    if (!interior) throw new Error("请先批准室内分区。");
    const staircase = interior.guides.find(guide => guide.guideId === "stair")?.boxes[0];
    const permit = interior.permits.find(item => item.apertureId === "attic-stairwell");
    if (!staircase || !permit && !scene.interiorPlan) throw new Error("自定义室内分区需要对应的建造程序。");
    const stairs = job("stair");
    for (const { min, max } of permit?.boxes ?? []) for (let z = min.z; z <= max.z; z++) {
      for (let y = min.y; y <= max.y; y++) for (let x = min.x; x <= max.x; x++) {
        stairs.cells.push({ position: { x, y, z }, apertureId: permit!.apertureId });
      }
    }
    const wood = role("@floor");
    const stairBlock = roles.get("@floor")?.forms.stairs ?? "minecraft:oak_stairs";
    const stairState = fullState(stairBlock, { facing: "south", half: "bottom", shape: "straight", waterlogged: "false" });
    for (let z = staircase.min.z; z <= staircase.max.z; z++) {
      const y = staircase.min.y + z - staircase.min.z;
      for (let below = staircase.min.y; below < y; below++) put("stair", staircase.min.x, below, z, wood, "@floor");
      put("stair", staircase.min.x, y, z, stairState, "@floor");
    }
    for (const guide of interior.guides.filter(guide => guide.kind === "room")) {
      const { min, max } = guide.boxes[0];
      put(guide.guideId, min.x + 1, min.y, max.z - 2, role("@furniture"), "@furniture");
    }
    for (const axis of interior.mechanicalAxes) {
      const diff = (["x", "y", "z"] as const).find(key => axis.from[key] !== axis.to[key]);
      if (!diff) throw new Error("传动轴需两个不同的端点。");
      const shaft = fullState(role("@shaft"), { axis: diff });
      const low = Math.min(axis.from[diff], axis.to[diff]), high = Math.max(axis.from[diff], axis.to[diff]);
      for (let n = low; n <= high; n++) {
        const p = { ...axis.from, [diff]: n };
        // A mounting block keeps the starter mechanism supported.
        if (n === low) put("ground-room", p.x, p.y - 1, p.z, wood, "@floor");
        put(axis.guideId, p.x, p.y, p.z, shaft, "@shaft");
      }
    }
  }
  return [...jobs.values()];
}

// Generated preset coordinates are canonical world cells. V2 converts them to its guide-local frame.
export function starterJobSource(job: StarterJob, scene: WorkflowSceneState) {
  const guide = scene.guides.find(item => item.guideId === job.guideId);
  if (!guide?.boxes.length) throw new Error("缺少施工导引 " + job.guideId);
  const origin = {
    x: Math.min(...guide.boxes.map(box => box.min.x)), y: Math.min(...guide.boxes.map(box => box.min.y)),
    z: Math.min(...guide.boxes.map(box => box.min.z)),
  };
  const lines: string[] = [];
  for (const cell of job.cells) {
    const p = cell.position;
    const coordinates = [p.x - origin.x, p.y - origin.y, p.z - origin.z].join(",");
    if ("apertureId" in cell) {
      lines.push("voxel.carve(" + JSON.stringify(cell.apertureId) + "," + coordinates + ");");
    } else lines.push("voxel.block(" + coordinates + "," + JSON.stringify(cell.state) + ");");
  }
  const name = JSON.stringify(job.guideId);
  const wrapper = "voxel.scope(" + name + ", {}, () => {";
  return { code: [wrapper, ...lines, "});"].join("\n") };
}
