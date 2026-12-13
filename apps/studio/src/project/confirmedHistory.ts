import type { SceneHistory, ScenePatch } from "../../../../packages/core/src/index.ts";
import type { WorkflowSummaryHistory } from "../workflowArtifacts.ts";

/** Marker pages follow the retained lineage. An append copies its last page and discards redo. */
type Markers = readonly (readonly (string | undefined)[])[];
const width = 128;
export function confirmedMarkers(history: SceneHistory, previous?: Markers, patch?: ScenePatch): Markers {
  if (previous && patch?.kind !== "append") return previous;
  const start = previous ? history.version - 1 : 0;
  const pages = previous?.slice(0, Math.floor(start / width)) ?? [];
  let page = previous?.[pages.length]?.slice(0, start % width) ?? [];
  for (let i = start; i < history.latestVersion; i++) {
    page.push(history.entryMeta(i + 1)?.marker);
    if (page.length === width) { pages.push(Object.freeze(page)); page = []; }
  }
  if (page.length) pages.push(Object.freeze(page));
  return Object.freeze(pages);
}
export function confirmedSummaryHistory(snapshot: { markers: Markers; cursor: number; historyRevision: number;
  workflowState: ReturnType<SceneHistory["workflowState"]> }): WorkflowSummaryHistory {
  return { version: snapshot.cursor, revision: snapshot.historyRevision, workflowState: () => snapshot.workflowState,
    entryMeta(index) {
      const marker = snapshot.markers[Math.floor((index - 1) / width)]?.[(index - 1) % width];
      return marker === undefined ? undefined : { marker };
    } };
}
