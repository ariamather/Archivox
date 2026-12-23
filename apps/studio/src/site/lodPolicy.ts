import type { LodLevel } from "../../../../packages/masterplan/src/lodTile.ts";
import type { XYZ } from "../../../../packages/masterplan/src/manifest.ts";

export const SITE_EXACT_CELL_LIMIT = 3_000_000;
export type SiteLodPressure = "memory" | "triangles";
export type SiteLodDetail = { budget: number; level?: LodLevel };

export function siteExactBudget(budget = SITE_EXACT_CELL_LIMIT) {
  return Math.min(budget, SITE_EXACT_CELL_LIMIT);
}

export function siteExactRadius(budget: number) {
  return 128 * Math.cbrt(budget / SITE_EXACT_CELL_LIMIT);
}

export function siteLodLevel(indexPages: number): LodLevel {
  if (indexPages > 8192) return 4;
  if (indexPages > 2048) return 3;
  return indexPages > 256 ? 2 : 1;
}

export function reduceSiteLod(detail: SiteLodDetail, level: LodLevel, pressure: SiteLodPressure): SiteLodDetail | undefined {
  if (pressure === "memory" && detail.budget > 4096) return { ...detail, budget: Math.floor(detail.budget * 0.7) };
  if (level < 4) return { budget: detail.budget, level: (level + 1) as LodLevel };
}

/** Coalesce camera updates around the last projected target. */
export function trackSiteLodTarget(center: XYZ, project: (target: XYZ) => void) {
  let target = center;
  let latest = center;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    move(point: XYZ) {
      latest = point;
      if (timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (Math.hypot(latest[0] - target[0], latest[1] - target[1], latest[2] - target[2]) < 16) return;
        project(target = latest);
      }, 100);
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
