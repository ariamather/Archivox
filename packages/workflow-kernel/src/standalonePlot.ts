export const standalonePlot = {
  id: "standalone_plot", engine: "scoped_v2", name: "Plot cornerstone", seed: 42,
  design: ["Place a stone at the local origin of the writable plot."],
  code: 'voxel.scope("plot", () => voxel.block(0, 0, 0, "minecraft:stone"));',
} as const;
