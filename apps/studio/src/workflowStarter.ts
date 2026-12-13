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

export function starterMacro(size: WorkflowSize): MacroSpatialSpec {
  if (size.width < 11 || size.height < 10 || size.length < 12) throw new Error("两层预设需至少 11 × 10 × 12 格，请为此场地提交自定义体量规划。");
  const width = Math.min(13, Math.floor((size.width - 3) / 4) * 4 + 1);
  const depth = Math.min(size.length - 2, 11);
  const x = Math.floor((size.width - width) / 2), z = Math.floor((size.length - depth) / 2);
  const right = x + width - 1, back = z + depth - 1;
  const level = (y: number) => box(x, y, z, right, y, back);
  const mass = box(x, 0, z, right, 8, back);
  const guides: WorkflowGuide[] = [
    { guideId: "house", name: "主体", kind: "mass", boxes: [mass], front: "+z" },
    { guideId: "shell", name: "外墙", kind: "shell", parentId: "house", boxes: [box(x, 1, z, right, 7, back)], front: "+z" },
    { guideId: "ground-floor", name: "首层楼板", kind: "floor", parentId: "house", storeyId: "ground", boxes: [level(0)] },
    { guideId: "upper-floor", name: "阁楼楼板", kind: "floor", parentId: "house", storeyId: "upper", boxes: [level(4)] },
    { guideId: "roof", name: "屋面", kind: "roof", parentId: "house", boxes: [level(8)] },
  ];
  return { guides, front: "+z", eaveY: 8,
    storeys: [{ storeyId: "ground", floor: level(0), surfaceY: 1, nextFloorBottomY: 4 },
      { storeyId: "upper", floor: level(4), surfaceY: 5, nextFloorBottomY: 8 }],
    bays: [{ guideId: "shell", axis: "x", stride: 4, postWidth: 1 }] };
}

/** The built-in layout is offered for the two-storey preset. Authored massings supply their own zoning plan. */
export function starterInterior(scene: WorkflowSceneState, preset: WorkflowPreset, macroMarker?: string): InteriorLayoutSpec {
  const mass = scene.macro?.guides.find(guide => guide.guideId === "house")?.boxes[0];
  const host = scene.ownership.find(record => record.guideId === "upper-floor" && scene.shellLock?.partIds.includes(record.partId));
  const baseMarker = macroMarker ?? scene.shellLock?.baseMarker;
  if (!mass || !baseMarker || !macroMarker && !host) throw new Error("请根据已批准外壳的实际楼板与入口提交室内规划。");
  const { min, max } = mass;
  const centerX = Math.floor((min.x + max.x) / 2), stairX = max.x - 2, startZ = min.z + 2;
  const entry = point(centerX, 1, max.z);
  const ground = box(min.x + 1, 1, min.z + 1, max.x - 1, 3, max.z - 1);
  const upper = box(min.x + 1, 5, min.z + 1, max.x - 1, 7, max.z - 1);
  const foyer = box(centerX, 1, max.z - 2, centerX, 2, max.z - 1);
  const steps = box(stairX, 1, startZ, stairX, 7, startZ + 3);
  const guides: WorkflowGuide[] = [
    { guideId: "ground-room", parentId: "house", name: "一层工作间", kind: "room", storeyId: "ground", boxes: [ground] },
    { guideId: "upper-room", parentId: "house", name: "阁楼", kind: "room", storeyId: "upper", boxes: [upper] },
    { guideId: "foyer", parentId: "ground-room", name: "门厅通道", kind: "corridor", storeyId: "ground", boxes: [foyer] },
    { guideId: "stair", parentId: "house", name: "阁楼楼梯", kind: "stair", boxes: [steps] },
  ];
  const stairOpening = box(stairX, 4, startZ, stairX, 4, startZ + 3);
  if (macroMarker) guides.push({ guideId: "stair-opening", kind: "opening", name: "楼梯洞口", parentId: "house", boxes: [stairOpening] });
  const mechanicalAxes: InteriorLayoutSpec["mechanicalAxes"] = [];
  if (preset === "create_workshop") {
    const from = point(min.x + 2, 2, min.z + 2), to = point(centerX, 2, min.z + 2);
    guides.push({ guideId: "drive", parentId: "ground-room", name: "传动轴线", kind: "mechanical", boxes: [{ min: from, max: to }] });
    mechanicalAxes.push({ guideId: "drive", from, to });
  }
  return {
    baseMarker, guides, entry, mechanicalAxes,
    portals: [
      { portalId: "main-door", from: "foyer", to: "outside", position: entry, facing: "+z" },
      { portalId: "foyer-room", from: "ground-room", to: "foyer", position: foyer.min, facing: "+z" },
      { portalId: "stair-bottom", from: "ground-room", to: "stair", position: point(stairX, 1, startZ), facing: "+z" },
      { portalId: "stair-top", from: "stair", to: "upper-room", position: point(stairX, 5, startZ + 3), facing: "+z" },
    ],
    clearances: [{ guideId: "foyer", boxes: [foyer] }],
    permits: macroMarker || !host ? [] : [{ apertureId: "attic-stairwell", hostPartId: host.partId, baseMarker,
      purpose: "stairwell", boxes: [stairOpening] }],
  };
}
