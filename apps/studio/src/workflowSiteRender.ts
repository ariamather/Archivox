import type { WorkflowView } from "../../../packages/core/src/workflow.ts";
import type { XYZ } from "../../../packages/masterplan/src/manifest.ts";
import { orthographicFraming } from "@voxel/workflow-kernel/workflowViews";
import type { exactSiteCrop } from "@voxel/agent-tools/site-tools";
import { renderWorkflowView, type WorkflowRenderScene } from "./workflowRender.ts";

const directions = {
  isometric: { x: 1, y: 0.8, z: 1 },
  front: { x: 0, y: 0, z: 1 },
  back: { x: 0, y: 0, z: -1 },
  left: { x: -1, y: 0, z: 0 },
  right: { x: 1, y: 0, z: 0 },
  top: { x: 0, y: 1, z: 0 },
};
export type SiteCamera = keyof typeof directions | { eye: XYZ; target: XYZ };

function localPoint([x, y, z]: XYZ, origin: XYZ) {
  return { x: x - origin[0], y: y - origin[1], z: z - origin[2] };
}

function siteRenderPose(view: SiteCamera, crop: ReturnType<typeof exactSiteCrop>, index: number): WorkflowView {
  const { origin, size: { width, height, length } } = crop;
  const viewId = "site-view-" + (index + 1);
  if (typeof view === "string") {
    const bounds = { min: { x: 0, y: 0, z: 0 }, max: { x: width - 1, y: height - 1, z: length - 1 } };
    return { viewId, kind: "elevation", label: view, ...orthographicFraming(bounds, directions[view]) };
  }
  const eye = localPoint(view.eye, origin), target = localPoint(view.target, origin);
  if (Math.hypot(eye.x - target.x, eye.y - target.y, eye.z - target.z) < 0.001) {
    throw new Error("Site render eye and target must be distinct.");
  }
  return { viewId, kind: "interior", label: viewId, projection: "perspective", eye, target, scale: 1, fov: 75 };
}

export async function renderSiteViews(crop: ReturnType<typeof exactSiteCrop>, views: SiteCamera[],
  previews: WorkflowRenderScene["previews"], signal?: AbortSignal) {
  const poses = views.map((view, index) => siteRenderPose(view, crop, index));
  const images = [];
  for (const pose of poses) {
    images.push(await renderWorkflowView(pose, crop.blocks, { size: crop.size, previews }, signal,
      { showGround: false, strictEvidence: true }));
  }
  return images;
}
