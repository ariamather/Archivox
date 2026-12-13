import { agentDatabase, agentInboxStore, agentRequestMediaStore, agentRequestProjectRange, agentRequestScopeStore, agentRequestStore } from "./agentNotes.ts";
import { activeBuildRequestLimit, emptyInbox, pendingBuildRequestIndex, writeInbox, type InboxState } from "./agentInboxStorage.ts";
import type { InboxPhoto } from "./agentInboxMedia.ts";
import { buildSelectionBounds, countBuildSelection, displayedBuildRequests, snapshotBuildSelection } from "./buildContext.ts";
import { buildPositionKey, containsBuildPosition, type BuildPosition, type BuildSelection, type BuildVolume } from "@voxel/workflow-kernel/buildInspection";

export const maxBuildRequestText = 4000;

export interface BuildRequestSummary {
  id: string;
  projectId: string;
  created: number;
  text: string;
  referenceBounds: BuildVolume | null;
  referenceCells: number;
  referenceBox: boolean;
  markedBlocks?: number;
  revision?: number;
  pending: 0 | 1;
  readAt?: number;
  completedAt?: number;
  cancelledAt?: number;
  photoCount?: number;
}

export interface BuildRequest extends BuildRequestSummary {
  reference: BuildSelection | null;
}

export type BuildRequestCursor = Pick<BuildRequestSummary, "id" | "created">;
export type BuildRequestPage = {
  requests: BuildRequestSummary[]; total: number; hasOlder: boolean;
  pending: BuildRequestSummary[]; pendingTotal: number; inbox: InboxState;
};

function countMarkedBlocks(reference: BuildSelection, blocks: readonly BuildPosition[]) {
  if (reference.kind === "box") return blocks.reduce((count, block) => count + Number(containsBuildPosition(reference, block)), 0);
  const mask = new Set(reference.positions.map(buildPositionKey));
  return blocks.reduce((count, block) => count + Number(mask.has(buildPositionKey(block))), 0);
}

export function captureBuildRequest(projectId: string, text: string, selection: BuildSelection | null,
  scene?: { revision: number; blocks: readonly BuildPosition[] }): BuildRequest {
  const normalized = text.trim();
  if (!normalized || normalized.length > maxBuildRequestText) {
    throw new RangeError(`协作请求需要 1–${maxBuildRequestText} 个字符。`);
  }
  const reference = selection && snapshotBuildSelection(selection);
  return {
    id: crypto.randomUUID(), projectId, text: normalized, created: Date.now(), reference, pending: 1,
    referenceBounds: buildSelectionBounds(reference), referenceCells: countBuildSelection(reference),
    referenceBox: reference?.kind === "box",
    ...(scene ? { revision: scene.revision, markedBlocks: reference ? countMarkedBlocks(reference, scene.blocks) : 0 } : {}),
  };
}

export function addBuildRequest({ reference, ...summary }: BuildRequest, photos: readonly InboxPhoto[] = []) {
  return writeInbox<{ summary: BuildRequestSummary; inbox: InboxState }>(summary.projectId, [agentRequestScopeStore, agentRequestMediaStore], ({ tx, state, finish, reject }) => {
    const { index, range } = pendingBuildRequestIndex(tx, summary.projectId);
    const count = index.count(range);
    count.onsuccess = () => {
      if (count.result >= activeBuildRequestLimit) return reject("待处理的协作请求已达 16 条，请先完成已提交的请求。");
      const row = { ...summary, ...(photos.length ? { photoCount: photos.length } : {}) };
      tx.objectStore(agentRequestStore).add(row);
      tx.objectStore(agentRequestScopeStore).add({ id: summary.id, reference });
      if (photos.length) tx.objectStore(agentRequestMediaStore).add({ id: summary.id, photos });
      const inbox = { ...state, live: true, finished: false, version: state.version + 1 };
      tx.objectStore(agentInboxStore).put(inbox);
      finish({ summary: row, inbox });
    };
  });
}

export async function readBuildRequests(projectId: string, before?: BuildRequestCursor): Promise<BuildRequestPage> {
  const db = await agentDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([agentInboxStore, agentRequestStore]);
    const index = tx.objectStore(agentRequestStore).index("project-created");
    const count = index.count(agentRequestProjectRange(projectId));
    const read = index.openCursor(agentRequestProjectRange(projectId, before), "prev");
    const pendingIndex = pendingBuildRequestIndex(tx, projectId);
    const pending = pendingIndex.index.getAll(pendingIndex.range, activeBuildRequestLimit);
    const pendingCount = pendingIndex.index.count(pendingIndex.range);
    const inbox = tx.objectStore(agentInboxStore).get(projectId);
    const requests: BuildRequestSummary[] = [];
    let hasOlder = false;
    read.onsuccess = () => {
      const cursor = read.result;
      if (!cursor) return;
      if (requests.length === displayedBuildRequests) {
        hasOlder = true;
        return;
      }
      requests.push(cursor.value as BuildRequestSummary);
      cursor.continue();
    };
    tx.oncomplete = () => resolve({
      requests: requests.reverse(), total: count.result, hasOlder, pending: pending.result as BuildRequestSummary[],
      pendingTotal: pendingCount.result, inbox: inbox.result as InboxState | undefined ?? emptyInbox(projectId, pendingCount.result > 0),
    });
    tx.onabort = () => reject(tx.error ?? new Error("无法读取协作请求。"));
  });
}

export async function readBuildRequestPhotos(projectId: string, id: string) {
  const db = await agentDatabase();
  return new Promise<{ request: BuildRequestSummary; photos: InboxPhoto[] } | undefined>((resolve, reject) => {
    const tx = db.transaction([agentRequestStore, agentRequestMediaStore]);
    const read = tx.objectStore(agentRequestStore).get(id);
    let result: { request: BuildRequestSummary; photos: InboxPhoto[] } | undefined;
    read.onsuccess = () => {
      const request = read.result as BuildRequestSummary | undefined;
      if (!request || request.projectId !== projectId) return;
      const media = tx.objectStore(agentRequestMediaStore).get(id);
      media.onsuccess = () => { result = { request, photos: media.result?.photos ?? [] }; };
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error ?? new Error("无法读取协作请求的参考图片。"));
  });
}

export async function readBuildRequest(projectId: string, id: string): Promise<BuildRequest | undefined> {
  const db = await agentDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([agentRequestStore, agentRequestScopeStore]);
    const read = tx.objectStore(agentRequestStore).get(id);
    let request: BuildRequest | undefined;
    read.onsuccess = () => {
      const summary = read.result as BuildRequestSummary | undefined;
      if (!summary || summary.projectId !== projectId) return;
      const readScope = tx.objectStore(agentRequestScopeStore).get(id);
      readScope.onsuccess = () => {
        const scope = readScope.result as { id: string; reference: BuildSelection | null } | undefined;
        if (scope) request = { ...summary, reference: scope.reference };
      };
    };
    tx.oncomplete = () => resolve(request);
    tx.onabort = () => reject(tx.error ?? new Error("无法读取协作请求的参考范围。"));
  });
}
