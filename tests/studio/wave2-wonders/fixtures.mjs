export const point = (x, y, z) => ({ x, y, z });
export const key = ({ x, y, z }) => `${x},${y},${z}`;
export const columnKey = (x, z) => `${x},${z}`;
export const box = (min, max) => ({ min, max });
export const size = { width: 49, height: 24, length: 49 };
export const bounds = box(point(0, 0, 0), point(size.width - 1, size.height - 1, size.length - 1));
export const origin = point(24, 0, 24);
export const overlay = point(2, 0, 2);
export const catalog = {
  "create:copycat_panel": { states: { facing: ["north", "east", "south", "west"] }, defaults: { facing: "north" } },
};
const faces = { outer: "@tile", soffit: "@soffit", side: "@side", ridge: "@ridge" };
const rectangle = ([x0, z0, x1, z1]) => [[x0, z0], [x1, z0], [x1, z1], [x0, z1]];
const gable = (ridgeAxis, eaveY, profile) => ({ kind: "profiledGable", ridgeAxis, eaveY, profile });

export const fixtures = [
  {
    id: "himeji", title: "Himeji", rect: [-8, -6, 9, 7], section: { axis: "z", cut: -4 },
    surface: { kind: "hip", ridgeAxis: "x", eaveY: 9.5, rise: 3.35, cornerLift: 1.6 },
    upperGables: [
      { xz: [-7, -6, -2, -1], surface: { ...gable("z", 10.4, [[0, 0], [0.5, 2.5], [1, 0]]), depthRise: 0.4 } },
      { xz: [2, 2, 7, 7], surface: { ...gable("z", 10.1, [[0, 0], [0.25, 1.4], [0.5, 1.85], [0.75, 1.2], [1, 0]]),
        depthRise: -0.6 } },
    ],
    openings: [{ kind: "rect", xz: [-5, 2, -2, 5] }, { kind: "upper", xz: [3, -4, 6, -1] }],
    materials: { "@tile": "deepslate_tiles", "@soffit": "white_concrete", "@side": "smooth_quartz", "@ridge": "polished_blackstone" },
    pillars: [[-8, 0], [8, 0]],
    stair: { from: [-7, 1, 0], to: [4, 5, 0], exit: [7, 5, 0], risers: [-4, -2, 0, 2], name: "Himeji inner flight" },
  },
  {
    id: "aburaya", title: "Aburaya", rect: [-12, -8, 13, 9], section: { axis: "z", cut: 5 },
    surface: { kind: "hip", ridgeAxis: "x", eaveY: 10.2, rise: 4.2, cornerLift: 1.6 },
    openings: [{ kind: "rect", xz: [4, -5, 7, -2] }, { kind: "upper", xz: [-5, 1, 0, 4] }],
    materials: { "@tile": "waxed_oxidized_cut_copper", "@soffit": "dark_oak_planks", "@side": "red_terracotta", "@ridge": "waxed_cut_copper" },
    pillars: [[-12, 0], [12, 0]],
  },
  {
    id: "onigashima", title: "Onigashima", rect: [-9, -7, 10, 8], section: { axis: "z", cut: 0 },
    surface: {
      kind: "heightPair",
      top: [[11, 12, 13, 12, 11], [12, 15, 17, 16, 12], [12, 16, 18, 16, 12], [10, 12, 13, 13, 10]],
      bottom: [[8, 8, 8, 8, 8], [8, 5, 4, 5, 8], [8, 5, 3, 5, 8], [7, 7, 7, 7, 7]],
    },
    openings: [{ kind: "rect", xz: [-1, -7, 3, 1] }],
    materials: { "@tile": "grass_block", "@soffit": "deepslate", "@side": "tuff", "@ridge": "stone" },
  },
];

export const frames = [
  { id: "0", yaw: 0, mirrorX: false },
  { id: "90", yaw: 90, mirrorX: false },
  { id: "0-mirror", yaw: 0, mirrorX: true },
  { id: "90-mirror", yaw: 90, mirrorX: true },
];

export function toWorld(frame, { x, y, z }) {
  const u = frame.mirrorX ? -x : x;
  return frame.yaw === 90 ? point(origin.x - z, y, origin.z + u) : point(origin.x + u, y, origin.z + z);
}

export function toLocal(frame, { x, y, z }) {
  x -= origin.x;
  z -= origin.z;
  const u = frame.yaw === 90 ? z : x;
  return point(frame.mirrorX ? -u : u, y, frame.yaw === 90 ? -x : z);
}

export function source(fixture) {
  const { rect, surface, openings, upperGables } = fixture;
  return { footprint: rectangle(rect), surface, openings, ...(upperGables && { upperGables }) };
}

export const isIsland = ({ surface }) => surface.kind === "heightPair";

export function stairClearance({ from, exit, risers, name }) {
  const points = [];
  let y = from[1];
  for (let x = from[0]; x <= exit[0]; x++) {
    if (risers.includes(x)) {
      // The lower waypoint leaves just over a 0.29-block radius before the second riser.
      points.push([x - 0.3125, y + 0.5, from[2]], [x + 0.25, ++y, from[2]]);
    } else points.push([x, y, from[2]]);
  }
  return { name, points };
}

export function recipe(fixture, frame, mode) {
  const { yaw, mirrorX } = frame;
  const field = `voxel.fieldShell(${JSON.stringify(source(fixture))}, ${JSON.stringify({
    faces, ...(mode === "forms" && { finish: { mode } }),
    ...(fixture.stair && { clearance: [stairClearance(fixture.stair)] }),
  })});`;
  const stairs = fixture.stair ? `voxel.stairRun(${JSON.stringify({ from: fixture.stair.from, to: fixture.stair.to })},
    { width: 1, tread: "stone_stairs", headroom: 2, exit: { depth: 3 } });` : "";
  const template = {
    state: "create:copycat_panel",
    cells: { material: { material: "minecraft:stone" } },
  };
  return `voxel.transformed(${JSON.stringify(origin)}, ${JSON.stringify({ yaw, mirrorX })}, () => {
    ${stairs}
    ${field}
  });
  voxel.scope(${JSON.stringify(box(overlay, overlay))}, {priority: 2}, () => {
    voxel.template(0, 0, 0, ${JSON.stringify(template)});
  });`;
}

export function withLowCeiling(request, frame, stair) {
  const [x, y, z] = stair.exit;
  const { yaw, mirrorX } = frame;
  return { ...request, code: request.code + `
    voxel.transformed(${JSON.stringify(origin)}, ${JSON.stringify({ yaw, mirrorX })}, () => {
      voxel.block(${x - 1}, ${y + 1}, ${z}, "stone_slab[type=top,waterlogged=false]");
    });` };
}
