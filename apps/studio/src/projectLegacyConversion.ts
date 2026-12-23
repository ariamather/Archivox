import type { OpenedLegacyV5Project } from "../../../packages/project-file/src/legacyV5Read.ts";
import type { ByteSink, FileLimits } from "../../../packages/project-file/src/v6Container.ts";
import { pinPortableProject } from "../../../packages/project-file/src/v6Portable.ts";
import { writeProject } from "../../../packages/project-file/src/v6Project.ts";

export async function writeLegacyProjectConversion(opened: OpenedLegacyV5Project, limits: FileLimits, sink: ByteSink, signal?: AbortSignal) {
  if (opened.readonlyReason !== null) throw new Error(opened.readonlyReason);
  const pin = await pinPortableProject(opened.project, signal);
  try { return await writeProject({ ...pin, limits }, "full", sink, signal); }
  finally { await pin.release(); }
}
