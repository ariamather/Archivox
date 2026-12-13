import type { WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { frontFrame, invalid } from "../../../packages/core/src/workflowGeometry.ts";
import { replicationCameraForReference, validateReplicationCameras } from "../../../packages/core/src/workflowReplication.ts";
import type { ReplicationCamera, ReplicationReference, StrictReplicationPack } from "../../../packages/core/src/workflowReplicationTypes.ts";

export function startCamera({ refId, facing }: ReplicationReference, size: WorkflowSize): ReplicationCamera {
  const target = { x: (size.width - 1) / 2, y: (size.height - 1) / 2, z: (size.length - 1) / 2 };
  const { normal, sign } = frontFrame(facing);
  const distance = Math.max(size.width, size.height, size.length, 3) * 2 * sign;
  return { refId, target, eye: { ...target, [normal]: target[normal] + distance }, fov: 35, anchors: [], referenceBaseline: 0.9 };
}

type Cameras = { camera?: ReplicationCamera; additionalCameras?: readonly ReplicationCamera[] };

export function automaticReplicationCameras(pack: StrictReplicationPack, size: WorkflowSize, stored: Cameras) {
  const refIds = new Set(pack.checklist.map(item => item.refId));
  const references = pack.references.filter(ref => refIds.has(ref.refId));
  if (!references.length || references.length !== refIds.size) invalid("cameras", "missing checklist references");
  const fits = new Map(pack.calibrations?.map(fit => [fit.camera.refId, fit.camera]));
  const validStored = new Map(references.flatMap(ref => {
    const pose = replicationCameraForReference(stored, ref.refId);
    if (!pose) return [];
    try { return [[ref.refId, validateReplicationCameras(pose, undefined, pack).camera] as const]; }
    catch (error) {
      if (!(error instanceof TypeError)) throw error;
      return [];
    }
  }));
  const primary = references.find(ref => ref.refId === stored.camera?.refId && validStored.has(ref.refId)) ??
    references.find(ref => ref.facing === pack.datum.front) ?? references[0];
  const poseFor = (ref: ReplicationReference) => fits.get(ref.refId) ?? validStored.get(ref.refId) ?? startCamera(ref, size);
  return validateReplicationCameras(poseFor(primary), references.filter(ref => ref !== primary).map(poseFor), pack);
}
