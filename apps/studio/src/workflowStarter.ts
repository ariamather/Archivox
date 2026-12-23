import type { SiteStyle } from "../../../packages/masterplan/src/manifest.ts";
import type { PartBox, Position } from "../../../packages/core/src/parts.ts";
import type { InteriorLayoutSpec, MacroSpatialSpec, SemanticPlan, WorkflowGuide, WorkflowPreset,
  WorkflowSceneState, WorkflowSize } from "../../../packages/core/src/workflow.ts";

const point = (x: number, y: number, z: number): Position => ({ x, y, z });
const box = (x: number, y: number, z: number, right: number, top: number, back: number): PartBox =>
  ({ min: point(x, y, z), max: point(right, top, back) });

export function starterSemanticPlan(preset: WorkflowPreset): SemanticPlan {
  const workshop = preset === "create_workshop";
  return {
    brief: workshop ? "在两层砖木工坊内安排传动轴、通行楼梯与检修空间。" : "建造一座两层砖木小屋，留出入口门厅与阁楼楼梯。",
    style: workshop ? "工业工坊" : "砖木建筑",
    components: ["地基", "砖墙", "楼板", "屋顶", ...(preset === "exterior" ? [] : ["门厅", "楼梯", "阁楼"]), ...(workshop ? ["传动轴"] : [])],
    roles: ["@wall", "@floor", "@roof", "@window", "@furniture", ...(workshop ? ["@shaft"] : [])],
  };
}

export const starterMaterials: Readonly<Record<string, string>> = {
  "@wall": "minecraft:stone_bricks", "@floor": "minecraft:oak_planks", "@roof": "minecraft:dark_oak_planks",
  "@window": "minecraft:glass", "@furniture": "minecraft:crafting_table", "@shaft": "create:shaft[axis=x]",
};

export function starterMacro(size: WorkflowSize, layout: Pick<SiteStyle, "grid" | "floorElevations"> = {}): MacroSpatialSpec {
  if (size.width < 11 || size.height < 10 || size.length < 12) throw new Error("两层预设需至少 11 × 10 × 12 格，请为此场地提交自定义体量规划。");
  const width = Math.min(13, Math.floor((size.width - 3) / 4) * 4 + 1);
  const depth = Math.min(size.length - 2, 11);
  const { grid, floorElevations } = layout;
  const { stride = 4, postWidth = 1 } = grid ?? {};
  const align = (origin: number) => ((origin % stride) + stride) % stride;
  const x = grid ? align(grid.originX) : Math.floor((size.width - width) / 2);
  const z = grid ? align(grid.originZ) : Math.floor((size.length - depth) / 2);
  const span = (available: number, minimum: number) =>
    Math.max(Math.ceil((minimum-postWidth)/stride), Math.min(3, Math.floor((available-postWidth)/stride))) * stride + postWidth;
  const right = x + (grid ? span(size.width-x, 9) : width) - 1;
  const back = z + (grid ? span(size.length-z, 10) : depth) - 1;
  const [ground = 0, upper = ground + 4, roof = upper + (upper-ground)] = floorElevations ?? [];
  if (ground < 0 || upper-ground < 3 || roof-upper < 3 || upper-ground > back-z-2) {
    throw new Error("共享楼层标高不适合两层预设，请调整标高或自定义体量。");
  }
  const level = (y: number) => box(x, y, z, right, y, back);
  const mass = box(x, ground, z, right, roof, back);
  const guides: WorkflowGuide[] = [
    { guideId: "house", name: "主体", kind: "mass", boxes: [mass], front: "+z" },
    { guideId: "shell", name: "外墙", kind: "shell", parentId: "house", boxes: [box(x, ground+1, z, right, roof-1, back)], front: "+z" },
    { guideId: "ground-floor", name: "首层楼板", kind: "floor", parentId: "house", storeyId: "ground", boxes: [level(ground)] },
    { guideId: "upper-floor", name: "阁楼楼板", kind: "floor", parentId: "house", storeyId: "upper", boxes: [level(upper)] },
    { guideId: "roof", name: "屋面", kind: "roof", parentId: "house", boxes: [level(roof)] },
  ];
  return { guides, front: "+z", eaveY: roof,
    storeys: [{ storeyId: "ground", floor: level(ground), surfaceY: ground+1, nextFloorBottomY: upper },
      { storeyId: "upper", floor: level(upper), surfaceY: upper+1, nextFloorBottomY: roof }],
    bays: [{ guideId: "shell", axis: "x", stride, postWidth }] };
}

/** The built-in layout is offered for the two-storey preset. Authored massings supply their own zoning plan. */
export function starterInterior(scene: WorkflowSceneState, preset: WorkflowPreset, macroMarker?: string): InteriorLayoutSpec {
  const mass = scene.macro?.guides.find(guide => guide.guideId === "house")?.boxes[0];
  const host = scene.ownership.find(record => record.guideId === "upper-floor" && scene.shellLock?.partIds.includes(record.partId));
  const baseMarker = macroMarker ?? scene.shellLock?.baseMarker;
  const high = scene.macro?.storeys.find(s => s.storeyId === "upper")?.surfaceY;
  if (!mass || high === undefined || !baseMarker || !macroMarker && !host) throw new Error("请根据已批准外壳的实际楼板与入口提交室内规划。");
  const { min, max } = mass;
  const centerX = Math.floor((min.x + max.x) / 2), stairX = max.x - 2, startZ = min.z + 2;
  const low = min.y + 1;
  const lastStep = startZ + high - low - 1;
  const entry = point(centerX, low, max.z);
  const ground = box(min.x + 1, low, min.z + 1, max.x - 1, high-2, max.z - 1);
  const upper = box(min.x + 1, high, min.z + 1, max.x - 1, max.y-1, max.z - 1);
  const foyer = box(centerX, low, max.z - 2, centerX, low+1, max.z - 1);
  const steps = box(stairX, low, startZ, stairX, max.y-1, lastStep);
  const guides: WorkflowGuide[] = [
    { guideId: "ground-room", parentId: "house", name: "一层工作间", kind: "room", storeyId: "ground", boxes: [ground] },
    { guideId: "upper-room", parentId: "house", name: "阁楼", kind: "room", storeyId: "upper", boxes: [upper] },
    { guideId: "foyer", parentId: "ground-room", name: "门厅通道", kind: "corridor", storeyId: "ground", boxes: [foyer] },
    { guideId: "stair", parentId: "house", name: "阁楼楼梯", kind: "stair", boxes: [steps] },
  ];
  const stairOpening = box(stairX, high-1, startZ, stairX, high-1, lastStep);
  if (macroMarker) guides.push({ guideId: "stair-opening", kind: "opening", name: "楼梯洞口", parentId: "house", boxes: [stairOpening] });
  const mechanicalAxes: InteriorLayoutSpec["mechanicalAxes"] = [];
  if (preset === "create_workshop") {
    const from = point(min.x + 2, low+1, min.z + 2), to = point(centerX, low+1, min.z + 2);
    guides.push({ guideId: "drive", parentId: "ground-room", name: "传动轴线", kind: "mechanical", boxes: [{ min: from, max: to }] });
    mechanicalAxes.push({ guideId: "drive", from, to });
  }
  return {
    baseMarker, guides, entry, mechanicalAxes,
    portals: [
      { portalId: "main-door", from: "foyer", to: "outside", position: entry, facing: "+z" },
      { portalId: "foyer-room", from: "ground-room", to: "foyer", position: foyer.min, facing: "+z" },
      { portalId: "stair-bottom", from: "ground-room", to: "stair", position: point(stairX, low, startZ), facing: "+z" },
      { portalId: "stair-top", from: "stair", to: "upper-room", position: point(stairX, high, lastStep), facing: "+z" },
    ],
    clearances: [{ guideId: "foyer", boxes: [foyer] }],
    permits: macroMarker || !host ? [] : [{ apertureId: "attic-stairwell", hostPartId: host.partId, baseMarker,
      purpose: "stairwell", boxes: [stairOpening] }],
  };
}
