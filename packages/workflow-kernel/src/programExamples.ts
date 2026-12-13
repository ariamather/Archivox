import type { MacroSpatialSpec, WorkflowDelivery } from "../../core/src/workflow.ts";
import { standalonePlot } from "./standalonePlot.ts";

const pavilionBounds = { min: { x: 2, y: 0, z: 2 }, max: { x: 14, y: 11, z: 14 } };
const pavilionMacro = {
  front: "-z",
  storeys: [],
  guides: [{ guideId: "pavilion", name: "Lantern Pavilion", kind: "mass", boxes: [pavilionBounds] }],
} satisfies MacroSpatialSpec;

const towerMacro = {
  front: "-z",
  storeys: [],
  guides: [{
    guideId: "tower", name: "Canton Tower", kind: "shell",
    boxes: [{ min: { x: 5, y: 0, z: 5 }, max: { x: 35, y: 51, z: 35 } }],
    loftProfile: {
      kind: "ellipse",
      center: { x: 20, z: 20 },
      slices: [
        { y: 0, rx: 12, rz: 10, yaw: 0 },
        { y: 10, rx: 10, rz: 8, yaw: 13 },
        { y: 26, rx: 6, rz: 4.5, yaw: 38 },
        { y: 37, rx: 6.5, rz: 5, yaw: 55 },
        { y: 50, rx: 9, rz: 7, yaw: 78 },
      ],
    },
  }],
} satisfies MacroSpatialSpec;
const stairBounds = { min: { x: 1, y: 0, z: 4 }, max: { x: 20, y: 13, z: 17 } };
const stairMacro = {
  front: "-z",
  storeys: [],
  guides: [
    { guideId: "terrace", name: "Terrace Envelope", kind: "mass", boxes: [stairBounds] },
    { guideId: "terrace-stair", name: "Terrace Stair", kind: "stair", layoutFeature: "stair_edge", boxes: [stairBounds] },
  ],
} satisfies MacroSpatialSpec;
const stairDelivery = {
  kind: "walkable",
  entry: [4, 1, 14],
  targets: [
    { id: "first_turn", name: "First Turn", feet: [17, 5, 14] },
    { id: "return_landing", name: "Return Landing", feet: [17, 5, 8] },
    { id: "top_exit", name: "Top Exit", feet: [1, 9, 8] },
  ],
} satisfies WorkflowDelivery;

function recipeMacro(guideId: string, name: string, x: number, y: number, z: number): MacroSpatialSpec {
  return { front: "-z", storeys: [], guides: [{ guideId, name, kind: "mass",
    boxes: [{ min: { x: 1, y: 0, z: 1 }, max: { x, y, z } }] }] };
}

const examples = {
  standalone_plot: standalonePlot,
  lantern_pavilion: {
    id: "lantern_pavilion", engine: "scoped_v2", name: "Lantern Pavilion", seed: 42,
    design: ["Build a plinth and four post supports inside a named guide.",
      "Join the posts with curved ribs, loft the canopy and scatter lanterns on the plinth."],
    fixture: {
      size: { width: 17, height: 12, length: 17 },
      macro: pavilionMacro,
      materials: { "@stone": "minecraft:stone_bricks", "@roof": "minecraft:dark_oak_planks", "@lamp": "minecraft:lantern" },
      nodeId: "build.whole",
      partId: "pavilion",
      guideId: "pavilion",
    },
    code: `voxel.scope("pavilion", () => {
  voxel.box(0, 0, 0, 12, 0, 12, "@stone");
  for (const x of [2, 10]) {
    for (const z of [2, 10]) {
      voxel.cylinder([x, 1, z], 0.85, 6, "@stone");
    }
  }
  for (const z of [2, 10]) {
    voxel.arch([2, 2, z], [10, 2, z], 4, "@stone", { radius: 0.9 });
  }
  const profile = inset => [[inset,inset], [12-inset,inset], [12-inset,12-inset], [inset,12-inset]];
  voxel.loft([
    { y: 7, pointsXZ: profile(1) },
    { y: 8, pointsXZ: profile(2) },
    { y: 10, pointsXZ: profile(4) },
  ], "@roof", { interpolation: "smooth" });
  voxel.scatterOnSurfaces(
    { min: {x:1,y:1,z:1}, max: {x:11,y:1,z:11} },
    ["@lamp"],
    { onBlocks: "@stone", minSpacing: 4, chance: 0.2 },
  );
});`,
  },
  canton_tower_loft: {
    id: "canton_tower_loft", engine: "scoped_v2", name: "Canton Tower Loft", seed: 1609,
    design: ["Use a rotating elliptical guide with a narrow waist for the tower shell.",
      "Follow opposite diagonal paths around the shell with concrete ribs."],
    fixture: {
      size: { width: 41, height: 52, length: 41 },
      macro: towerMacro,
      materials: { "@base": "minecraft:polished_andesite", "@shell": "minecraft:light_blue_stained_glass", "@rib": "minecraft:white_concrete" },
      nodeId: "build.whole",
      partId: "canton-tower",
      guideId: "tower",
    },
    code: `const tower = voxel.guide("tower");
voxel.cylinder([20, 0, 20], 13, 2, "@base", { radiusZ: 11 });
voxel.loft({ guideId: tower.id }, "@shell", { hollow: true, wallThickness: 1.8 });

function ribPoint(y, angle) {
  const point = tower.pointAt(y + 0.5, angle);
  return [point.x + 0.4 * point.nx, y, point.z + 0.4 * point.nz];
}

for (const [pitch, offset] of [[1.7, 0], [-1.7, 30]]) {
  for (let start = offset; start < 360 + offset; start += 60) {
    let from = ribPoint(1, start);
    for (let y = 3; y <= 49; y += 2) {
      const to = ribPoint(y, start + pitch * (y - 1));
      voxel.line(...from, ...to, "@rib", { radius: 0.95 });
      from = to;
    }
  }
}`,
  },
  switchback_stair: {
    id: "switchback_stair", engine: "scoped_v2", name: "Terrace Switchback Stair", seed: 42,
    design: ["Climb a straight flight to a level cross-landing, then reverse along a second flight.",
      "Keep the approach and top exit open between the rails. Inspect the walkable route from ground level to the exit."],
    fixture: {
      size: { width: 22, height: 14, length: 18 },
      macro: stairMacro,
      materials: { "@tread": "minecraft:stone_bricks", "@rail": "minecraft:oak_fence" },
      nodeId: "build.whole",
      partId: "terrace-stair",
      guideId: "terrace-stair",
      delivery: stairDelivery,
    },
    code: `voxel.scope("terrace-stair", () => {
  voxel.stairRun([[3, 1, 10], [16, 5, 10], [16, 5, 4], [3, 9, 4]], {
    width: 3, tread: "@tread", rail: "@rail", exit: { depth: 3 },
  });
});`,
  },
  staggered_tower_windows: {
    id: "staggered_tower_windows", engine: "scoped_v2", name: "Staggered Tower Windows", seed: 42,
    design: ["Build a face-joined ellipse shell with a named interior cavity and capped ends.",
      "Phase the lower window across the seam and offset the upper window. A shallow material band follows both lifts."],
    fixture: {
      size: { width: 32, height: 18, length: 32 },
      macro: recipeMacro("window-tower", "Window Tower", 30, 17, 30),
      materials: { "@wall": "minecraft:stone_bricks", "@band": "minecraft:calcite" },
      nodeId: "build.whole", partId: "window-tower", guideId: "window-tower",
    },
    code: `const center = {x:16,z:16};
voxel.loft({kind:"ellipse",center,slices:[
  {y:1,rx:9,rz:7}, {y:12,rx:9,rz:7}, {y:16,rx:7,rz:6},
]}, "@wall", {wallThickness:2,shell:{
  join:"face", minCavityWidth:3,
  cavities:[{id:"bell_chamber",at:[16,7,16]}],
  openings:[
    {id:"lower",y:[3,7],angle:[322,40],phase:5,minWidth:2},
    {id:"upper",y:[8,12],angle:[130,212],phase:-7,minWidth:2},
  ],
  bands:[{state:"@band",y:[3,12],depth:[0,1],angle:[290,70],phase:2}],
}});`,
  },
  mirrored_arcade_ring: {
    id: "mirrored_arcade_ring", engine: "scoped_v2", name: "Mirrored Arcade Ring", seed: 42,
    design: ["Align each motif with the analytic ellipse tangent. Mirror the crest on the second half.",
      "Round the complete motif footprint before excluding cells beside either entrance."],
    fixture: {
      size: { width: 48, height: 10, length: 48 },
      macro: recipeMacro("arcade-ring", "Arcade Ring", 46, 9, 46),
      materials: { "@pier": "minecraft:stone_bricks", "@crest": "minecraft:chiseled_stone_bricks" },
      nodeId: "build.whole", partId: "arcade-ring", guideId: "arcade-ring",
    },
    code: `const count = 12, cx = 24, cz = 24, rx = 12, rz = 8;
const footprint = [-1,0,1];
for (let i = 0; i < count; i++) {
  const t = 2 * Math.PI * i / count;
  const x = cx + rx * Math.cos(t), z = cz + rz * Math.sin(t);
  const yaw = Math.atan2(rz * Math.cos(t), -rx * Math.sin(t));
  const mirrorX = i > count / 2;
  if (footprint.some(u => Math.abs(Math.round(z + u * Math.sin(yaw)) - cz) <= 2)) continue;
  voxel.transformed({x,y:2,z}, {yaw:yaw * 180 / Math.PI,mirrorX}, () => {
    voxel.box(-1,0,0,1,0,0,"@pier");
    voxel.box(-1,1,0,-1,2,0,"@pier");
    voxel.block(1,1,0,"@crest");
  });
}`,
  },
  masonry_glyph: {
    id: "masonry_glyph", engine: "scoped_v2", name: "Masonry and a Bounded Glyph", seed: 4,
    design: ["Refine a bounded stone region using seeded two-cell clusters.",
      "Map a five-by-seven bitmap onto the wall using planar UVs. Leave the doorway and occupied foreground clear."],
    fixture: {
      size: { width: 24, height: 13, length: 16 },
      macro: recipeMacro("masonry-front", "Masonry Front", 22, 12, 14),
      materials: { "@stone": "minecraft:stone", "@dark": "minecraft:andesite", "@brick": "minecraft:stone_bricks", "@ink": "minecraft:gold_block" },
      nodeId: "build.whole", partId: "masonry-front", guideId: "masonry-front",
    },
    code: `const wallZ = 7, faceZ = wallZ - 1;
const doorway = (x, y) => x >= 10 && x <= 12 && y <= 4;
for (let y = 1; y <= 9; y++) for (let x = 3; x <= 19; x++) {
  if (!doorway(x,y)) voxel.block(x,y,wallZ,"@stone");
}
voxel.replaceWhere({min:{x:3,y:1,z:wallZ},max:{x:19,y:9,z:wallZ}},
  [{from:"@stone",to:"@dark",weight:1},{from:"@stone",to:"@brick",weight:2}], {seed:4,clusterSize:2});
const glyph = ["01110","10001","10001","11111","10001","10001","10001"];
for (let v = 0; v < 7; v++) for (let u = 0; u < 5; u++) {
  const x = 8 + u, y = 8 - v;
  if (glyph[v][u] === "1" && !doorway(x,y) && voxel.get(x,y,faceZ) === "minecraft:air") {
    voxel.block(x,y,faceZ,"@ink");
  }
}`,
  },
  hip_roof_skylight: {
    id: "hip_roof_skylight", engine: "scoped_v2", name: "Hip Roof with a Skylight", seed: 42,
    design: ["Raise a face-joined hip roof with lifted eaves over the pavilion.",
      "Frame a through-opening in the roof and use stair and slab forms above the full stone-brick backing."],
    fixture: {
      size: { width: 20, height: 16, length: 18 },
      macro: recipeMacro("roof-pavilion", "Roof Pavilion", 18, 15, 16),
      materials: { "@tile": "minecraft:stone_bricks", "@soffit": "minecraft:calcite", "@ridge": "minecraft:chiseled_stone_bricks" },
      nodeId: "build.whole",
      partId: "roof-pavilion",
      guideId: "roof-pavilion",
    },
    code: `voxel.box(3,0,4,15,0,12,"@tile");
for (const x of [3,15]) for (const z of [4,12]) voxel.box(x,1,z,x,4,z,"@tile");
voxel.fieldShell({
  footprint:[[3,4],[16,4],[16,13],[3,13]],
  surface:{kind:"hip",eaveY:6,ridgeAxis:"x",rise:4,cornerLift:0.8},
  openings:[{kind:"rect",xz:[8,7,11,9]}],
}, {
  faces:{outer:"@tile",soffit:"@soffit",ridge:"@ridge"},
  finish:{mode:"forms"},
});`,
  },
} as const;

export function readProgramExample(id?: unknown) {
  if (id === undefined) {
    return { examples: Object.values(examples).map(({ code, ...metadata }) => ({ ...metadata, sourceCharacters: code.length })) };
  }
  if (typeof id !== "string" || !Object.hasOwn(examples, id)) {
    throw new TypeError("Choose an example ID from program.example.");
  }
  return examples[id as keyof typeof examples];
}
