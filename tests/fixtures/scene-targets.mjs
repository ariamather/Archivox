// All eight combinations of revision, previewId and candidateId, followed by ID boundaries.
const explicitTargets = [
  [{ previewId: "draft" }, false],
  [{ revision: 0 }, true], [{ revision: 0, previewId: "draft" }, true],
  [{ candidateId: "c" }, true], [{ candidateId: "c", previewId: "draft" }, false],
  [{ candidateId: "c", revision: 0 }, false], [{ candidateId: "c", revision: 0, previewId: "draft" }, false],
  [{ candidateId: "c".repeat(256) }, true], [{ candidateId: "c".repeat(257) }, false],
  [{ candidateId: "" }, false], [{ candidateId: 1 }, false],
  [{ revision: 0, previewId: "p".repeat(80) }, true],
  [{ revision: 0, previewId: "p".repeat(81) }, false],
  [{ revision: 0, previewId: "" }, false],
];

export const sceneTargets = {
  scene_inspect: [[{}, true], ...explicitTargets],
  scene_render: [[{}, false], ...explicitTargets],
};
