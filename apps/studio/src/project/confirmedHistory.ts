import type { SceneHistory, SceneHistoryChange } from "../../../../packages/core/src/index.ts";
import { stepChanges } from "../../../../packages/core/src/historySteps.ts";
import type { ProjectLiveReader } from "../projectStore/session.ts";
import {
  ProjectRecordMetadataReader, decodeProjectPathNode, moveProjectPath, validateProjectPathStep, openProjectRecordHistory,
  type ProjectHead,
} from "../projectStore/records.ts";
import type { WorkflowSummaryHistory } from "../workflowArtifacts.ts";
import { previewColdHistoryLayer, previewHistoryLayer } from "../historyMove.ts";
import { matchesConfirmedProjectHead } from "./confirmedHead.ts";
import { matchesConfirmedHistory, type ConfirmedReadSnapshot } from "./confirmedRead.ts";

type HistoryReader = {
  openReader(head: ProjectHead, signal: AbortSignal): Promise<ProjectLiveReader>;
  verifyCurrent(head: ProjectHead): void;
};

export type HistoryChanges = {
  counts: ReturnType<SceneHistory["changeCounts"]>;
  changes: SceneHistoryChange[];
};

async function readColdChanges(reader: ProjectLiveReader, version: number, offset: number, limit: number,
  signal: AbortSignal): Promise<HistoryChanges> {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) throw new RangeError("Invalid edit page");
  if (version === 0) return { counts: { blocks: 0, added: 0, removed: 0, changed: 0, parts: 0 }, changes: [] };
  const { path, branch, readNode } = await openProjectRecordHistory(reader, signal);
  const { to } = await path(moveProjectPath(branch, version));
  const record = to.record!;
  const metadata = new ProjectRecordMetadataReader(reader.head.summary.size, ref => reader.readRecord(ref, signal),
    hash => reader.readRecordByHash(hash, signal), { signal });
  const { previous } = record.node;
  const [predecessor, decoded] = await Promise.all([
    previous && readNode(previous).then(raw => decodeProjectPathNode(previous, raw)),
    metadata.readStep(record.node.step),
  ]);
  validateProjectPathStep(branch.base, predecessor, record, decoded);
  const { step } = decoded;
  const { blockCount: blocks, added, removed } = step;
  return { counts: { blocks, added, removed, changed: blocks - added - removed, parts: step.metadata.parts.length },
    changes: Array.from(stepChanges(step, offset, limit)) };
}

/** Each panel request opens and releases its own exact pin without using the edit queue's retained pin. */
export function confirmedHistoryAccess(head: ProjectHead, history: SceneHistory, access: HistoryReader) {
  async function read<T>(signal: AbortSignal, request: (reader: ProjectLiveReader) => Promise<T>) {
    const verify = () => {
      signal.throwIfAborted();
      access.verifyCurrent(head);
      if (!matchesConfirmedHistory(history, head)) throw new Error("工程历史已改变，请重新查看。");
    };
    verify();
    const reader = await access.openReader(head, signal);
    let result: T;
    try {
      verify();
      if (!matchesConfirmedProjectHead(reader.head, head)) throw new Error("工程历史已改变，请重新查看。");
      result = await request(reader);
      await reader.renew(signal);
    } finally {
      await reader.release();
    }
    verify();
    return result;
  }

  return Object.freeze({
    layer(version: number, y: number, signal: AbortSignal) {
      return read(signal, reader => version === head.cursor ? previewHistoryLayer(history, version, y, signal)
        : previewColdHistoryLayer(history, version, y, reader, signal));
    },
    changes(version: number, offset: number, limit: number, signal: AbortSignal) {
      return read(signal, reader => readColdChanges(reader, version, offset, limit, signal));
    },
  });
}

export type ConfirmedHistoryAccess = ReturnType<typeof confirmedHistoryAccess>;

export async function readConfirmedHistoryLayer(history: SceneHistory, version: number, layer: number, signal: AbortSignal,
  access?: ConfirmedHistoryAccess) {
  if (access) return access.layer(version, layer, signal);
  if (history.isColdBacked) throw new Error("工程历史需要当前会话的读取凭据。");
  const revision = history.revision;
  const blocks = await previewHistoryLayer(history, version, layer, signal);
  signal.throwIfAborted();
  if (history.revision !== revision) throw new Error("工程历史已改变，请重新查看。");
  return blocks;
}

export function confirmedSummaryHistory(snapshot: Pick<ConfirmedReadSnapshot, "entry" | "cursor" | "historyRevision" | "workflowState">):
  WorkflowSummaryHistory {
  return { version: snapshot.cursor, revision: snapshot.historyRevision, workflowState: () => snapshot.workflowState,
    entryMeta(index) {
      if (index !== snapshot.cursor) throw new RangeError("Historical markers require an exact history pin.");
      return snapshot.entry;
    } };
}
