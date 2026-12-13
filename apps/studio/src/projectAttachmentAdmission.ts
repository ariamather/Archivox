import type { PortableProject, ReferenceAsset } from "../../../packages/project-file/src/index.ts";
import { admitImportedProject, portableAssetVersions } from "./projectPersistenceAdmission.ts";
import { loadProjectBundle, type Asset } from "./storage.ts";
import type { ProjectHead } from "./projectPersistenceProtocol.ts";
import { ProjectConflictError } from "./projectWriteSet.ts";

/** The bundle is the detached snapshot for the generation used by the write CAS. */
async function admitAttachments(project: PortableProject) {
  await admitImportedProject({ ...project, sourceRevision: project.sourceRevision + 1 });
}

export async function admitAssetVersion(project: PortableProject, asset: Asset) {
  const start = project.assets.findIndex(entry => entry.lineageId === asset.id);
  project.assets.splice(start < 0 ? project.assets.length : start, asset.versions.length - 1, ...portableAssetVersions(asset));
  await admitAttachments(project);
}

/** A competing attachment may be the very operation whose receipt the caller can replay. */
export async function referenceBundleAt(head: ProjectHead) {
  try { return await loadProjectBundle(head.id, head.generation); }
  catch (error) {
    if (!(error instanceof ProjectConflictError)) throw error;
  }
}

export async function admitReferenceAppend(project: PortableProject, asset: ReferenceAsset) {
  const referenceAssets = [...(project.referenceAssets ?? []), asset];
  await admitAttachments({ ...project, referenceAssets });
  return referenceAssets;
}
