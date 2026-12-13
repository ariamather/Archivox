import { isPlainWorkflowRecord } from "../../core/src/workflowGeometry.ts";
import { programLimits } from "./agentProgramsModel.ts";
import { standalonePlot } from "./standalonePlot.ts";
import { guideQueryLimits } from "./workflowGuideLimits.ts";
import { maxSnapshotRows, maxOwnershipSpans, maxFloodCells } from "./workflowInspection.ts";

// Discovery text is checked against the codec by the capacity contract test. The headless
// execution kernel has no project-file dependency; Studio performs numerical admission.
const portable = "1,500,000 rows, 96 MiB history.json, 128 MiB ZIP, 160 MiB inflated. Per-entry and JSON structure budgets also apply.";
export const capacityLimits = {
  construction: { maxLiveBlocks: programLimits.maxBlocks, maxPlotAxis: programLimits.maxPlotAxis, maxPlotCells: programLimits.maxPlotCells },
  inspection: { maxSnapshotRows, maxOwnershipSpans, maxFloodCells },
  portableFull: "Base and retained edits including air and redo, up to 32,768 steps. " + portable,
  portableCurrent: "Current live blocks. " + portable,
  stamp: { maxLiveBlocks: 1_000_000, maxOccupiedVolume: 1_000_000, maxBlockEntities: 0 },
} as const;

const runtime = "Synchronous JavaScript inside a memory- and time-limited QuickJS WebAssembly worker. No DOM, network, imports or project credentials.";
const coordinates = "X east, Y up, Z south. Coordinates round to integer cells and boxes include their opposite corners. New expandable plots grow within 768 cells per axis; imported plots keep their bounds.";
const core = {
  engine: "scoped_v2",
  summary: "Local frames, material states, scoped reads/writes, and clearing a part's own layers with voxel.clearOwn (do not write minecraft:air to clear blocks).",
  api: {
    "voxel.scope(guideIdOrBox,options?,callback)": "Enter a guide or inclusive {min,max} box in local coordinates. The callback is synchronous. rotate is 0–3 quarter turns, priority defaults to the parent priority, and carve inherits the parent's aperture ID.",
    "voxel.transformed(origin,transform,callback)": "Enter a local origin {x,y,z}. Apply mirrorX and mirrorZ, then roll around Z, pitch around X and yaw around Y in degrees. Child writes round to the nearest world cells. The callback is synchronous.",
    "voxel.block(x,y,z,state)": "Place one block at local coordinates. Use an active block state or writable @role.",
    "voxel.set(x,y,z,state)": "Alias for voxel.block.",
    "voxel.box(x1,y1,z1,x2,y2,z2,state)": "Fill an inclusive local cuboid.",
    "voxel.get(x,y,z)": "Read the current draft as a block state string in the local orientation. Returns minecraft:air outside active scopes.",
    "voxel.clearOwn(...coordinates)": "Remove only this part's ownership layers from one cell (three coordinates), a cuboid (six), or the active scope (zero); use this instead of writing minecraft:air to clear a part's own blocks. Lower layers can reappear; shell openings use voxel.carve.",
    "voxel.carve(apertureId?,...coordinates)": "Use a named, authorized aperture for one cell, a cuboid or the active scope. The active frame can supply the aperture ID.",
    "voxel.state(id,props)": "Return a validated block state string with the supplied properties.",
    "voxel.door(x,y,z,state,facing?)": "Place both cells of a door with an optional horizontal facing; accepts a door state or matching planks.",
    "voxel.bed(x,y,z,state,facing?)": "Place both cells of a bed with an optional horizontal facing.",
    "voxel.template(x,y,z,{state,cells})": "Place one owned sub-voxel component within a Java 1.20.1 block. Use Create (create:copycat_panel or create:copycat_step) or Copycats+ (copycats:copycat_byte). Panel/step cells use {material:{material:'minecraft:oak_log[axis=x]'}}; byte cells use slots such as {bottom_northwest:{enabled:true,material:'minecraft:stone'}}. Use at least one occupied byte slot. Upright quarter turns and mirrors map slots and supported copied states.",
    "voxel.noise(x,y?,z?)": "Sample smooth scalar noise from the program seed.",
    "voxel.random()": "Return a seeded random number in [0,1). Math.random uses the same sequence.",
    "voxel.size": "Read the current frame dimensions as {x,y,z}.",
    "voxel.palette": "Read the current job's writable role-to-state bindings.",
    "voxel.guide(id)": "Open a frozen world-space ellipse guide {id,kind,sample,pointAt}, including inside transformed. Its envelope must fit the job guide, project, exact selection and every scope.",
  },
  guide: {
    coordinates: "Guide reads always use world X/Z cell centers and Y face heights. Any finite sample height clamps to the end slices. Positive yaw and angles turn +X toward +Z.",
    "sample(y)": "Returns a frozen {y,cx,cz,rx,rz,yaw}. Its y is the clamped face height.",
    "pointAt(y,angleDeg)": "Returns a frozen {x,y,z,nx,nz} on the ellipse, with a horizontal unit normal. Zero follows the rotated +X axis. Reusing a method checks the current scope.",
    limits: guideQueryLimits,
  },
  recipes: ["mirrored_arcade_ring"],
} as const;

const curves = {
  engine: "scoped_v2",
  summary: "Rasterize straight segments and sampled curves along 3D paths.",
  points: "Use [x,y,z] or {x,y,z} for points.",
  options: "Choose radius (default 0) or thickness (diameter). Set hollow or supply wallThickness (default 1 for hollow). Curves choose steps from the path unless supplied (1–16384). Straight spans use their own rasterization.",
  returns: "undefined",
  api: {
    "voxel.line(x1,y1,z1,x2,y2,z2,state,options?)": "Rasterize a straight segment. A zero radius traces the rounded centerline.",
    "voxel.bezier(points,state,options?)": "Sweep a Bézier path with 2–32 ordered controls.",
    "voxel.catenary(from,to,sag,state,options?)": "Sweep a suspended span. Positive sag drops below the chord, negative sag rises above it. Nonzero sag requires horizontal separation.",
    "voxel.arch(from,to,rise,state,options?)": "Sweep an arch with nonnegative rise. style is parabolic (default), circular, pointed, or elliptical.",
    "voxel.helix(center,radius,height,turns,state,options?)": "Wind around the vertical axis. Signed turns choose handedness and signed height can descend.",
  },
} as const;

const shells = {
  engine: "scoped_v2",
  summary: 'Build elliptical volumes, polygon profiles, roofs and island shells. On roofs, voxel.fieldShell with finish:{mode:"forms"} automatically smooths slopes and curved height-field transitions with available stairs and slabs.',
  points: "Use [x,y,z] or {x,y,z} for spatial points and [x,z] or {x,z} for polygon vertices.",
  options: "Shapes are solid by default. hollow:true defaults wallThickness to 1. Supplying wallThickness also selects a shell unless hollow is false.",
  returns: "undefined",
  api: {
    "voxel.cylinder(center,radiusX,height,state,options?)": "Extrude from rounded center.y through height layers. radiusZ defaults to radiusX.",
    "voxel.ellipsoid(center,rx,ry,rz,state,options?)": "Fill an ellipsoid. hemisphere accepts upper or lower; the default includes the entire shape.",
    "voxel.polygon(pointsXZ,y,height,state,options?)": "Extrude a simple ordered outline through height layers. Concave outlines and either winding are supported. Use 3–128 vertices; the closing point is optional.",
    "voxel.loft(source,state,options?)": "Polygon slices interpolate in local Y. Ellipses use {guideId} in world space or {kind:'ellipse',center?,slices:[{y,cx?,cz?,rx,rz,yaw?}]}. Inline profiles are local to the innermost transformed and world-space outside transformed, even in scope. Supply center or cx and cz per slice.",
    "voxel.fieldShell(source,options)": "Seal a roof or paired height field in an upright cardinal frame with integer origin, including mirrors.",
  },
  loft: "Polygon lofts take 2–32 slices and linear (default) or smooth interpolation (style alias). Unequal vertex counts use matching winding and align perimeters from vertex zero. Ellipses take 2–64 linear Y slices sampled at y + 0.5. Ordinary hollow sections may lack shared faces.",
  faceLoft: {
    options: "Set shell:{join:'face',caps?,minCavityWidth?,cavities?,openings?,bands?}. Wall thickness defaults to 1. Use known full collision blocks, 3+ layers and ≤131072 raster cells with halo. Placed outlines need upright yaw or reflection with integral Y displacement.",
    caps: "Use {bottom:'open'|'closed',top:'open'|'closed'}. Both default closed and use the base material. Open caps need permitted air outside the mouth.",
    cavity: "Explicit minCavityWidth (1–8) applies to every layer and interface, measured on both horizontal axes through one cell. Omission allows solid closed tips with a continuous width-one cavity. Up to 16 {id,at:[x,y,z]} seeds require world-space air.",
    openings: "Up to 16 {id,y:[start,end],angle:[start,end],phase?,minWidth?}. Use half-open integer world Y strictly between the caps. Angle is 0–360, wrapping through zero when the end precedes the start. phase shifts degrees per layer from start. Each layer needs 1–8 disjoint four-face throat paths (minWidth defaults to 1). Mouth cells require permitted air. Design omissions do not remove blocks.",
    bands: "Up to 16 {state,angle?,phase?,y?,depth?}. The first matching band wins after the openings. Omitted ranges cover the entire side. Half-open depth is measured inward in cells, radially for ellipses and to the nearest edge for polygons. Ellipse phase is the rotated parameter angle; polygon 0–360 follows cumulative perimeter from the first vertex toward the second.",
    recipe: "staggered_tower_windows",
  },
  fieldShell: {
    source: "Use {footprint,surface,openings?,upperGables?,axis?:'y'}. List the four corners of a half-open rectangular XZ cell domain in cyclic order. Heights are continuous local Y face elevations.",
    hip: "Use {kind:'hip',eaveY,ridgeAxis:'x'|'z',rise,cornerLift?}. The ridge follows the long side. A square gives a pyramid. cornerLift raises the corners.",
    profiledGable: "Use {kind:'profiledGable',eaveY,ridgeAxis,profile:[[offset,lift],...],depthRise?}. Supply 2–32 ordered cross-ridge knots spanning offsets 0 to 1. A signed depthRise runs from the minimum edge toward the maximum edge along ridgeAxis. Up to eight upperGables {xz,surface} add profiled gables by maximum height.",
    heightPair: "Use {kind:'heightPair',top,bottom} with 2–32 bilinear rows and columns in Z/X order. Top must stay above bottom. The shell covers the top, exposed sides and underside. Forms can fit exposed tops with independent full backing.",
    openings: "Use up to eight disjoint {kind:'rect'|'upper',xz:[minX,minZ,maxX,maxZ]} holes through the shell. Rect holes require air. An upper hole preserves preexisting upper-level geometry.",
    options: "Use {faces:{outer,side?,soffit?,ridge?},finish?:{mode:'full'|'forms',strict?},clearance?}. Seals use catalog-proven full blocks including glass, stained glass and tinted glass, or writable roles for those blocks. Full is the default. Forms fit backed stairs and slabs. Strict requires both catalog forms. Routes {name,points:[[x,y,z],...]} check swept 2-block clearance along supported feet.",
    budget: "At most 131072 raster cells including a halo and 32768 proposed writes per call.",
    recipe: "hip_roof_skylight",
  },
} as const;

const surface = {
  engine: "scoped_v2",
  summary: "Refine materials and place details on top of support blocks.",
  targets: "Use a local {min,max} box, a guide ID, or 'scope' for the active scope or root write range.",
  options: "Both methods use the job seed by default. chance defaults to 1 and clusterSize defaults to 1. Optional yMin/yMax ramp the selection probability in world Y.",
  returns: "undefined",
  api: {
    "voxel.replaceWhere(target,paletteOrRules,options?)": "Replace non-air cells using states or weighted {from?,to,weight?} rules. from accepts one state or an array of states, matched by block ID. Keeps compatible block properties.",
    "voxel.scatterOnSurfaces(target,candidates,options?)": "Place in air above support with states or {state,weight?}. onBlocks filters support IDs. minSpacing is Euclidean spacing in cells and defaults to 1.",
  },
  recipes: ["masonry_glyph"],
} as const;

const circulation = {
  engine: "scoped_v2",
  summary: "Build supported stair runs, switchbacks, and square-coil spirals with landings and optional rails.",
  api: {
    "voxel.stairRun(path,options)": "Place treads, landings, and a one-cell support stringer. Use a grounded approach or connect an elevated start to supported scene geometry.",
  },
  paths: {
    straight: "Use {from,to} with local integer [x,y,z] or {x,y,z} feet positions. Descend with {from:[12,5,6],to:[3,1,6]}.",
    switchback: "Use 2–33 ordered points on cardinal legs. Allow length for elevation change and landings. Conflicting retraces report a world cell. Separate lanes with a lateral landing.",
    spiral: "Use {kind:'spiral',center:{x,z},baseY,rise,innerRadius,turns,startAngle?,landings?}. The square coil starts at the east midpoint at 0° and positive turns follow +Z. Use signed nonzero quarter-turn increments up to eight turns, a start angle in 90° increments, rise 2–256 and innerRadius 0–128. Up to 32 outward {y,depth} exits need distinct exact flat-row heights and a fully flat entrance. Eligible midpoints take priority. Depth is 1–32.",
  },
  options: {
    tread: "Required block state or writable @role. Catalog family forms supply stairs or slabs where needed.",
    width: "Required integer 1–32. The run uses upright cardinal cell frames, including quarter turns and mirrors.",
    mode: "auto uses slab_ramp for a slab tread and stairs otherwise. Set stairs for bottom stairs or slab_ramp for half-block rises.",
    landingState: "A full block or double slab. The default uses the full tread material or its double slab.",
    support: "A full block or double slab for the stringer. Defaults to the landing state.",
    rail: "A block state for both sides, or {left?,right?,height?} for individual sides and height 1–3. The default height is one cell.",
    landingDepth: "Integer 2–32, default max(2,width). Turn footprints may require additional flat rows.",
    exit: "Optional {depth,facing?}. Depth is 1–32. Facing is cardinal and defaults to the final leg direction.",
    headroom: "Integer 2–8, default 3. Clearance accounts for the lifted body before a rise. Overlapping treads, landings, and supports can reject the plan. Each call has a 131,072-cell planning cap.",
    carve: "Use 'none' (default), 'own', or {apertureId}. Set the mode explicitly on stairRun to clear an obstruction.",
  },
  permissions: "Every write respects the active scope and exact write mask, target guide, ownership, circulation reservations, entities, user edits, and locked or imported shell protections. 'none' rejects blocked headroom. 'own' releases only the job's ownership and rechecks the exposed cell. {apertureId} clears occupied headroom only on the permit's visible locked host and inside its exact boxes, with matching plan and shell markers in the interior phase. Stair runs keep their carve policy inside nested scopes and reject unauthorized or remaining obstructions atomically.",
  verification: "Declare a walkable delivery with an entry and named landings or top exits, then inspect the built candidate. See program.example with id 'switchback_stair'.",
  returns: "undefined",
} as const;

const capabilityTopics = { core, curves, shells, surface, circulation };
type Topic = keyof typeof capabilityTopics;
const topicIndex = Object.fromEntries(Object.entries(capabilityTopics).map(([topic, { summary, api }]) =>
  [topic, { summary, methods: Object.keys(api).map(signature => signature.split("(")[0]) }]));

function readTopic(value: unknown): Topic {
  if (typeof value !== "string" || !Object.hasOwn(capabilityTopics, value)) {
    throw new TypeError("Unknown program capability topic. Choose " + Object.keys(capabilityTopics).join(", ") + ".");
  }
  return value as Topic;
}

function requestedTopics(args: unknown): Topic[] {
  if (!isPlainWorkflowRecord(args) || Reflect.ownKeys(args).some(key => key !== "topic" && key !== "topics")) {
    throw new TypeError("Program capabilities expects an object with optional topic or topics.");
  }
  const hasTopic = Object.hasOwn(args, "topic");
  const hasTopics = Object.hasOwn(args, "topics");
  if (hasTopic && hasTopics) throw new TypeError("Choose topic or topics.");
  if (hasTopic) return [readTopic(args.topic)];
  if (!hasTopics) return [];
  if (!Array.isArray(args.topics) || args.topics.length < 1 || args.topics.length > 4) {
    throw new RangeError("Supply one to four program capability topics.");
  }
  return [...new Set(Array.from(args.topics, readTopic))].sort();
}

export function readProgramCapabilities(args: unknown = {}, status: { capacityStatus?: object } = {}) {
  const selected = requestedTopics(args);
  const shared = { version: 7, engine: "scoped_v2", runtime, coordinates, limits: programLimits, capacity: capacityLimits, ...status };
  if (selected.length) {
    const topics = Object.fromEntries(selected.map(topic => [topic, capabilityTopics[topic]]));
    return { ...shared, topics, topicIndex: Object.fromEntries(Object.entries(topicIndex).filter(([topic]) => !Object.hasOwn(topics, topic))) };
  }
  return {
    ...shared,
    topicIndex,
    context: "Free previews use the plot guide by default. Named guides and material roles come from the supplied macro and materials or the active workflow job. Writes respect the guide, project bounds, exact selection and ownership.",
    discovery: "Pass topic or up to four topics to program.capabilities for signatures and options.",
    example: standalonePlot,
  };
}
