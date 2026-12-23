import { buildWorkflowLowModel, type WorkflowLowModelLayout } from "./workflowLowModel.ts";
import { prepareWorkflowReferenceView, type WorkflowReferenceCamera } from "./workflowReferenceCamera.ts";
import { renderWorkflowModel, renderWorkflowView, type WorkflowRenderScene } from "./workflowRender.ts";
import type { WorkflowImageSize } from "./workflowSavedViews.ts";
import { composeWorkflowPair, type WorkflowImageBox, type WorkflowImagePoint, type WorkflowImageSource } from "./workflowViewImages.ts";
import { isolateWorkflowSubtree, type WorkflowIsolationCandidate, type WorkflowIsolationScene } from "./workflowViewIsolation.ts";

export type WorkflowReviewRequest = {
  reference: WorkflowImageSource;
  referenceCrop?: WorkflowImageBox;
  camera: WorkflowReferenceCamera;
  /** Defaults to the reference crop dimensions, bounded by the render limit. */
  dimensions?: WorkflowImageSize;
  stage: { kind: "G1"; layout: WorkflowLowModelLayout; measuredGuideIds?: ReadonlySet<string> } |
    { kind: "G2"; scene: WorkflowIsolationScene; candidate?: WorkflowIsolationCandidate;
      subtreeGuideId?: string; resources: WorkflowRenderScene };
};

function projectPanelPoint({ x, y }: WorkflowImagePoint, placement: WorkflowImageBox, panel: WorkflowImageSize) {
  return { x: (placement.x + placement.width * x) / panel.width, y: (placement.y + placement.height * y) / panel.height };
}

export function referencePanelPlacement(placement: WorkflowImageBox, contentTop: number) {
  return { ...placement, y: contentTop + placement.y };
}

export function projectPanelBox(box: WorkflowImageBox, placement: WorkflowImageBox, panel: WorkflowImageSize): WorkflowImageBox {
  const { x, y } = projectPanelPoint(box, placement, panel);
  return { x, y, width: Math.min(placement.width * box.width / panel.width, 1 - x),
    height: Math.min(placement.height * box.height / panel.height, 1 - y) };
}

/** Render the approved reference camera on a dedicated canvas, then produce a comparison from the current inputs. */
export async function renderWorkflowReview(request: WorkflowReviewRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { stage } = request;
  const reference = { ...request.reference };
  const referenceCrop = request.referenceCrop && { ...request.referenceCrop };
  const { view, frame, crop, placement, perspectiveZoom, anchors, ground } =
    prepareWorkflowReferenceView(request.camera, reference, referenceCrop, request.dimensions);
  const options = { dimensions: frame, perspectiveZoom, showGround: false, strictEvidence: true };
  const { image: candidate, measuredBounds } = stage.kind === "G1"
    ? await renderWorkflowModel(view, options, () => buildWorkflowLowModel(stage.layout, stage.measuredGuideIds), signal)
    : { image: await renderWorkflowView(view, isolateWorkflowSubtree(stage.scene, stage.subtreeGuideId, stage.candidate),
      stage.resources, signal, options), measuredBounds: undefined };
  const pair = await composeWorkflowPair({ reference, candidate, referenceCrop,
    ...(ground?.candidate && { ground: { reference: ground.reference.y, candidate: ground.candidate.y } }) }, signal);

  const referencePlacement = referencePanelPlacement(placement, pair.contentTop.reference);
  const candidatePlacement = { x: 0, y: pair.contentTop.candidate, ...frame };
  const panelAnchors = anchors.map(({ label, reference, candidate }) => ({
    label,
    reference: projectPanelPoint(reference, referencePlacement, pair.panel),
    candidate: candidate && { x: candidate.x, y: projectPanelPoint(candidate, candidatePlacement, pair.panel).y },
  }));
  const measuredBox = measuredBounds && projectPanelBox(measuredBounds,
    { x: 0, y: pair.contentTop.candidate, width: 1, height: 1 }, pair.panel);
  return { view, frame, crop, placement, candidate, pair, anchors: panelAnchors, measuredBox };
}
