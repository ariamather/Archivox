export const ellipse = (profiles, center = { x: 16, z: 16 }) => ({ kind: "ellipse", center, slices: profiles.map(([y, rx, rz = rx, offset = 0, yaw = 0]) =>
  ({ y, rx, rz, cx: center.x + offset, yaw })) });

export const faceLoftRecipe = (source, shell = {}, wallThickness = 1, state = "stone") =>
  `voxel.loft(${JSON.stringify(source)},${JSON.stringify(state)},${JSON.stringify({ wallThickness, shell: { join: "face", ...shell } })})`;

export const fontaineSource = ellipse([[1, 5], [2.5, 5], [3.5, 2], [5, 2]]);
export const fontaineShell = { minCavityWidth: 3, cavities: [{ id: "wide", at: [16, 2, 16] }, { id: "neck", at: [16, 3, 16] }] };

export const laputaSource = ellipse([[2, 3, 3], [3.5, 4, 4], [5.5, 7, 6, 1], [7.5, 10, 8, 2], [10, 10, 8, 2]]);
export const laputaShell = { minCavityWidth: 3, cavities: [{ id: "lower_hall", at: [16, 4, 16] }, { id: "upper_hall", at: [18, 8, 16] }] };
