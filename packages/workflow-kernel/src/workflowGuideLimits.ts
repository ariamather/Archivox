/** Per-job limits for the analytic guide bridge, shared by execution and discovery. */
export const guideQueryLimits = {
  guides: 64,
  hostSnapshotBytes: 512 * 1024,
  calls: 4096,
  resultBytes: 512,
  totalResultBytes: 256 * 1024,
} as const;
