import { isAir, visitGeometry, walkOccupancy, type ReadGeometry } from "./sceneReadGeometry.ts";
import { AgentSceneFloating } from "./agentSceneFloating.ts";
import type { ProjectCapacity } from "./project/capacity.ts";
import { insideBuildGrid } from "@voxel/workflow-kernel/buildInspection";
import { readPosition } from "../../../packages/agent-tools/src/index.ts";
import type { Position, ScenePart } from "../../../packages/core/src/index.ts";
import { programLimits, programPartId, type ProgramRegion } from "@voxel/workflow-kernel/agentProgramsModel";
import type { Size } from "./scene.ts";

type ReportScene = { projectId: string; title: string; size: Size; revision: number; capacity?: ProjectCapacity } & ReadGeometry;
const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
const axisNames = ["x", "y", "z"] as const;
const searchLimit = 250_000;
const materialLimit = 8 * 1024;
const partLimit = 24 * 1024;
function walkingMap(scene: ReportScene) {
  const { width, length, height } = scene.size;
  const key = (x: number, y: number, z: number) => x + width * (z + length * y);
  const inside = (x: number, y: number, z: number) => insideBuildGrid(scene.size, x, y, z);
  const occupied = walkOccupancy(scene, key, inside);
  const fits = (x: number, y: number, z: number) => inside(x, y, z) && y > 0 && y + 1 < height &&
    occupied(x, y - 1, z) === true && occupied(x, y, z) === undefined && occupied(x, y + 1, z) === undefined;

  return (from: Position, to: Position) => {
    if (!inside(from.x, from.y, from.z) || !inside(to.x, to.y, to.z)) throw new Error("路线端点超出工程范围。");
    if (!fits(from.x, from.y, from.z) || !fits(to.x, to.y, to.z)) {
      return { reachable: false, steps: null, visited: 0, reason: "An endpoint lacks two blocks of clear headroom or solid support." };
    }
    const frontier = [{ ...from, steps: 0 }];
    const seen = new Set([key(from.x, from.y, from.z)]);
    for (let index = 0; index < frontier.length && index < searchLimit; index++) {
      const { x, y, z, steps } = frontier[index];
      if (x === to.x && y === to.y && z === to.z) return { reachable: true, steps, visited: seen.size };
      for (const [dx, dz] of directions) for (const dy of [0, 1, -1]) {
        const nx = x + dx, ny = y + dy, nz = z + dz;
        if (!fits(nx, ny, nz) || dy === 1 && occupied(x, y + 2, z) !== undefined ||
            dy === -1 && occupied(nx, ny + 2, nz) !== undefined) continue;
        const next = key(nx, ny, nz);
        if (seen.has(next)) continue;
        seen.add(next);
        frontier.push({ x: nx, y: ny, z: nz, steps: steps + 1 });
      }
    }
    return { reachable: false, steps: null, visited: seen.size,
      reason: frontier.length >= searchLimit ? "Search budget exhausted." : "No walking route found." };
  };
}

function boundedReportRows<T>(rows: readonly T[], budget: number) {
  const encoder = new TextEncoder();
  const result: T[] = [];
  let bytes = 2;
  for (const row of rows) {
    bytes += encoder.encode(JSON.stringify(row)).byteLength + 1;
    if (bytes > budget) break;
    result.push(row);
  }
  return result;
}

export function inspectBuildScene(scene: ReportScene, parts: readonly ScenePart[], args: Record<string, unknown>,
  recipe: readonly ProgramRegion[] = [], materialName?: (id: string) => string | undefined) {
  if (args.expectedRevision !== scene.revision) throw new Error("工程修订已改变，请重新读取。");
  const routes = args.routes ?? [];
  if (!Array.isArray(routes) || routes.length > 16) throw new Error("最多可检查 16 条路线。");
  const check = routes.length ? walkingMap(scene) : undefined;
  const counts = new Map<string, number>();
  const floating = new AgentSceneFloating(scene);
  const from = { x: Infinity, y: Infinity, z: Infinity };
  const to = { x: -1, y: -1, z: -1 };
  let blockCount = 0;
  visitGeometry(scene, block => {
    if (isAir(block.state)) return;
    floating.add(block);
    blockCount++;
    counts.set(block.state, (counts.get(block.state) ?? 0) + 1);
    for (const axis of axisNames) {
      from[axis] = Math.min(from[axis], block[axis]);
      to[axis] = Math.max(to[axis], block[axis]);
    }
  });
  const materials = boundedReportRows([...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id, count]) => {
      const name = materialName?.(id);
      return { id, count, ...(name ? { name } : {}) };
    }), materialLimit);
  const named = new Map(recipe.map(part => [programPartId(part.name), part]));
  const regions = boundedReportRows(parts.map(part => named.get(part.id) ?? {
    id: part.id, name: part.name, bounds: { from: part.min, to: part.max },
  }), partLimit);
  const { width: x, height: y, length: z } = scene.size;
  const warnings = [];
  if (blockCount > programLimits.maxBlocks * 0.9) warnings.push("Less than 10% of the block budget remains. Reserve room for refinement.");
  if (blockCount && !parts.length) warnings.push("No named regions. Use scene_read_blocks with a box to inspect rooms and landmarks.");
  if (counts.size > materials.length) warnings.push(`Showing ${materials.length} of ${counts.size} block states. Use materials.bill for more.`);
  if (parts.length > regions.length) warnings.push(`Showing ${regions.length} of ${parts.length} named regions. Use scene_parts for more.`);
  return { projectId: scene.projectId, name: scene.title, revision: scene.revision, size: { x, y, z }, blockCount,
    ...(typeof args.previewId === "string" ? { previewId: args.previewId } : {}),
    bounds: blockCount ? { from, to } : null,
    dimensions: blockCount ? { x: to.x - from.x + 1, y: to.y - from.y + 1, z: to.z - from.z + 1 } : { x: 0, y: 0, z: 0 },
    capacity: scene.capacity, budget: { blocks: blockCount, maxBlocks: programLimits.maxBlocks }, materials, materialTypes: counts.size,
    parts: regions, partsTotal: parts.length, warnings, floating_clusters: floating.report(blockCount),
    routes: routes.map(route => {
      if (!route || typeof route.name !== "string" || !route.name.length || route.name.length > 80) throw new Error("路线需要名称和端点。");
      return { name: route.name, ...check!(readPosition(route.from, "from"), readPosition(route.to, "to")) };
    }),
    routeModel: "Two-block headroom, solid support, cardinal movement, one-block steps; no Minecraft physics simulation.",
  };
}
