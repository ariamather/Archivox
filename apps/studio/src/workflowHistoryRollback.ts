import { applyStepPages, exportWorkflowState, sameWorkflowRef } from "../../../packages/core/src/historySteps.ts";
import type { Position, SceneBlock, SceneHistory } from "../../../packages/core/src/index.ts";
import { AIR, coordinateKey, sameBlock } from "../../../packages/core/src/sceneValues.ts";
import type { ProjectPathRecord } from "./projectStore/records.ts";
import { matchesConfirmedHistory } from "./project/confirmedRead.ts";
import { captureToolScene, sceneToolBudget, SceneToolMeter } from "./sceneToolRead.ts";
import { openWorkflowHistory, type WorkflowHistoryRead } from "./workflowHistoryRead.ts";

type JournalEntry = Readonly<{ position: number; marker: string }>;

function crossedBranch(): never {
  throw new Error("Workflow rollback would cross a user edit or another history branch.");
}

function checkPosition(record: ProjectPathRecord | null, expected: JournalEntry) {
  if (!record || record.node.position !== expected.position) crossedBranch();
  return record;
}

/** Read only the journal suffix. Reverse its touched pages in legacy first-encounter order. */
export function readWorkflowRollback(read: WorkflowHistoryRead, history: SceneHistory, journal: readonly JournalEntry[]) {
  return read(async (reader, signal) => {
    if (!matchesConfirmedHistory(history, reader.head)) crossedBranch();
    const pinned = await openWorkflowHistory(reader, signal);
    const current = captureToolScene(history, reader.head.id, reader.head.generation);
    const meter = new SceneToolMeter(sceneToolBudget("workflow rollback", { signal }));
    const positions = new Map<string, Position>();
    let record = pinned.endpoints.cursor.record;
    let target = current, workflow = history.workflowRef();
    for (let index = journal.length - 1; index >= 0; index--) {
      const expected = journal[index];
      const edge = checkPosition(record, expected);
      record = await pinned.parent(edge);
      const step = await pinned.readStep(edge, record);
      if (step.metadata.entry?.marker !== expected.marker) crossedBranch();
      const change = step.metadata.workflow;
      if (change) {
        if (!sameWorkflowRef(workflow, change.after)) crossedBranch();
        workflow = change.before;
      }
      for (let cell = 0; cell < step.blockCount; cell++) {
        meter.visit(1);
        const position = step.positionAt(cell);
        const key = coordinateKey(position);
        if (positions.has(key)) continue;
        meter.buffer(64);
        meter.point(current, position);
        positions.set(key, position);
      }
      target = applyStepPages(target, step, false, target.token, signal);
    }
    const differences: SceneBlock[] = [];
    for (const position of positions.values()) {
      meter.point(target, position);
      const { x, y, z } = position;
      const after = target.blockAt(x, y, z);
      if (sameBlock(current.blockAt(x, y, z), after)) continue;
      differences.push(after ?? { ...position, state: AIR });
    }
    return { workflow: exportWorkflowState(workflow), differences };
  });
}
