import { integerInRange } from "../../../packages/core/src/workflowNumbers.ts";
import type { SceneHistory } from "../../../packages/core/src/index.ts";
import { buildPositionKey, containsBuildPosition, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";

function historyEntry(position: number, beforeName: string, meta: ReturnType<SceneHistory["entryMeta"]>) {
  return {
    id: meta?.id ?? "change-" + position, label: meta?.label ?? "Edit " + position,
    author: meta?.author ?? "user", time: meta?.time ?? null, beforeName, afterName: meta?.title?.after ?? beforeName,
  };
}

function readHistoryChange(history: SceneHistory, title: string, changeId: unknown, offset: number, limit: number) {
  for (let position = 1; position <= history.latestVersion; position++) {
    const meta = history.entryMeta(position);
    if ((meta?.id ?? "change-" + position) !== changeId) continue;
    const entry = historyEntry(position, history.titleAtVersion(title, position - 1), meta);
    const total = history.changeCounts(position).blocks;
    const deltas = [];
    for (const change of history.changes(position, offset, Math.max(0, Math.min(limit, total - offset)))) {
      if (change.kind === "block") deltas.push({ at: change.position, before: (change.before ?? "air").replace(/^minecraft:/, ""),
        after: (change.after ?? "air").replace(/^minecraft:/, "") });
    }
    return { ...entry, recipeChanged: Boolean(meta?.marker), total, deltas, nextOffset: offset + deltas.length < total ? offset + deltas.length : null };
  }
  throw new Error("Change is no longer retained.");
}

export function readAgentHistory(history: SceneHistory, currentTitle: string, args: Record<string, unknown>) {
  const offset = Number(args.offset ?? 0), limit = Number(args.limit ?? 256);
  if (!integerInRange(offset, 0) || !integerInRange(limit, 1, 1024)) throw new RangeError("Invalid history page.");
  if (args.changeId !== undefined) return readHistoryChange(history, currentTitle, args.changeId, offset, limit);
  const end = Math.min(history.latestVersion, offset + limit);
  const entries = [];
  if (offset < end) {
    let title = history.titleAtVersion(currentTitle, offset);
    for (let position = offset + 1; position <= end; position++) {
      const entry = historyEntry(position, title, history.entryMeta(position));
      title = entry.afterName;
      entries.push({ ...entry, position, blockChanges: history.changeCounts(position).blocks, applied: position <= history.version });
    }
  }
  return { cursor: history.version, entries, ...(end < history.latestVersion && { nextOffset: end }) };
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
