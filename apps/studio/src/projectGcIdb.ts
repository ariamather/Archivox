import type { IdBWork } from "./projectIdb.ts";
import { assertProjectHead, type ProjectPayload, type ProjectRefs } from "./projectPersistenceProtocol.ts";

export const historyStores = ["projects", "projectBases", "projectEdits"];
export const attachmentKinds = { sourceId: "source", assetsId: "assets", programStateId: "programState", inspectionId: "inspection", referenceAssetsId: "referenceAssets" } as const;
export const attachmentFields = Object.keys(attachmentKinds) as (keyof ProjectRefs)[];
export const projectCollectionStores = [...historyStores, "projectPayloads"];

/** Mark and sweep in the same transaction as any root changes that requested collection. */
export function collectProjectGarbageIdb(work: IdBWork, done: () => void) {
  const { transaction } = work;
  const bases = transaction.objectStore("projectBases");
  const edits = transaction.objectStore("projectEdits");
  const payloads = transaction.objectStore("projectPayloads");
  const liveBases = new Set<string>();
  const livePayloads = new Set<string>();
  const manifests = new Set<string>();
  const roots = transaction.objectStore("projects").openCursor();
  work.after([roots], function nextRoot() {
    const cursor = roots.result;
    if (!cursor) return sweep();
    const root: unknown = cursor.value;
    assertProjectHead(root);
    liveBases.add(root.baseId);
    for (const field of attachmentFields) {
      const id = root[field];
      if (id != null) livePayloads.add(id);
    }
    if (root.assetsId !== null) manifests.add(root.assetsId);
    cursor.continue();
    work.after([roots], nextRoot);
  });

  function sweep() {
    const baseKeys = bases.getAllKeys();
    const payloadKeys = payloads.getAllKeys();
    const reads: IDBRequest<ProjectPayload | undefined>[] = [...manifests].map(id => payloads.get(id));
    work.after([...reads, baseKeys, payloadKeys], () => {
      for (const { result } of reads) {
        if (result?.kind !== "assets" || !Array.isArray(result.value) || result.value.some(id => typeof id !== "string")) {
          throw new Error("工程素材清单丢失或损坏。");
        }
        for (const id of result.value) livePayloads.add(id);
      }
      for (const key of baseKeys.result as string[]) if (!liveBases.has(key)) bases.delete(key);
      for (const key of payloadKeys.result as string[]) {
        if (!livePayloads.has(key)) payloads.delete(key);
      }
      // Preserve sibling edits conservatively whenever any live head owns the base.
      const index = edits.index("baseId");
      const byBase = index.openKeyCursor(undefined, "nextunique");
      work.after([byBase], function nextBase() {
        const base = byBase.result;
        if (!base) return done();
        if (!liveBases.has(base.key as string)) {
          const keys = index.getAllKeys(base.key);
          work.after([keys], () => { for (const key of keys.result) edits.delete(key); });
        }
        base.continue();
        work.after([byBase], nextBase);
      });
    });
  }
}
