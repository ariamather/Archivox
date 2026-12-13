import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { buildPositionKey, containsBuildPosition, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";

export function readAgentHistory(history: SceneHistory, currentTitle: string, args: Record<string, unknown>) {
  let title = history.titleAtVersion(currentTitle, 0);
  const entries = [];
  for (let position = 1; position <= history.latestVersion; position++) {
    const meta = history.entryMeta(position);
    const beforeName = title;
    title = meta?.title?.after ?? title;
    const entry = {
      id: meta?.id ?? "change-" + position, label: meta?.label ?? "Edit " + position,
      author: meta?.author ?? "user", time: meta?.time ?? null, beforeName, afterName: title,
    };
    if (args.changeId === undefined) {
      entries.push({ ...entry, position, blockChanges: history.changeCounts(position).blocks, applied: position <= history.version });
    } else if (entry.id === args.changeId) {
      const total = history.changeCounts(position).blocks;
      const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 256);
      if (!integerInRange(offset, 0) || !integerInRange(limit, 1, 1024)) throw new RangeError("Invalid history page.");
      const deltas = history.changesAtVersion(position, offset, Math.max(0, Math.min(limit, total - offset))).flatMap(change =>
        change.kind === "block" ? [{ at: change.position, before: (change.before ?? "air").replace(/^minecraft:/, ""),
          after: (change.after ?? "air").replace(/^minecraft:/, "") }] : []);
      return { ...entry, recipeChanged: Boolean(meta?.marker), total, deltas, nextOffset: offset + deltas.length < total ? offset + deltas.length : null };
    }
  }
  if (args.changeId !== undefined) throw new Error("Change is no longer retained.");
  return { cursor: history.version, entries };
}

export function checkHistoryMove(history: SceneHistory, target: number, range: BuildVolume | null, mask?: ReadonlySet<string>) {
  if (!integerInRange(target, 0, history.latestVersion)) throw new RangeError("Unknown history position.");
  if (!range) return;
  const first = Math.min(history.version, target), last = Math.max(history.version, target);
  for (let position = first + 1; position <= last; position++) {
    for (const cell of history.changedPositions(position)) {
      if (!containsBuildPosition(range, cell) || (mask && !mask.has(buildPositionKey(cell)))) {
        throw new Error("This history change crosses the user’s locked area.");
      }
    }
  }
}
