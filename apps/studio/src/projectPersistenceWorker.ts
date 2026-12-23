import {
  createProjectRecordBatchEncoder, prepareProjectRecordWrite, type ProjectRecordCommitPlan,
  type ProjectRecordPreparationOptions, type ProjectRecordPreparationSession,
} from "./projectStore/commit.ts";

/** Isolated v3 preparation. The caller owns submission and confirmation. */
export async function preparePersistenceRecordWrite(options: Omit<ProjectRecordPreparationOptions, "encodeBatch">,
  plan: (session: ProjectRecordPreparationSession) => Promise<ProjectRecordCommitPlan>) {
  options.signal?.throwIfAborted();
  const port = new Worker(new URL("./projectPersistence.worker.ts", import.meta.url), { type: "module" });
  const encoder = createProjectRecordBatchEncoder(port);
  try { return await prepareProjectRecordWrite({ ...options, encodeBatch: encoder.encode }, plan); }
  finally { encoder.close(); }
}
