import assert from "node:assert/strict";
import { workflowShape } from "../../../packages/workflow-kernel/src/workflowGeometryShapes.ts";
import { columnKey, isIsland, key, point, toLocal, toWorld } from "./fixtures.mjs";

const cardinal = [[-1, 0], [1, 0], [0, -1], [0, 1]];
const directions = [...cardinal.map(([x, z]) => point(x, 0, z)), point(0, -1, 0), point(0, 1, 0)];
const quarter = [[-0.25, -0.25], [0.25, -0.25], [-0.25, 0.25], [0.25, 0.25]];
const epsilon = 1e-8;
const shapeCache = new Map();
export function shape(state) {
  if (!shapeCache.has(state)) shapeCache.set(state, workflowShape(state));
  return shapeCache.get(state);
}

export const containsXZ = ([x0, z0, x1, z1], x, z) => x >= x0 && x < x1 && z >= z0 && z < z1;
const inSurface = ([x0, z0, x1, z1], x, z) => x > x0 - 0.5 && x < x1 - 0.5 && z > z0 - 0.5 && z < z1 - 0.5;
export const holeAt = (fixture, x, z) => fixture.openings.find(({ xz }) => containsXZ(xz, x, z));

export function* domain([x0, z0, x1, z1]) {
  for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) yield { x, z };
}

// Independent interpretation of the public continuous source. No fieldShell code is imported.
function patchCoordinates(rect, axis, x, z) {
  const [x0, z0, x1, z1] = rect;
  const acrossX = axis === "z";
  const along = acrossX ? [z, z0, z1] : [x, x0, x1];
  const across = acrossX ? [x, x0, x1] : [z, z0, z1];
  const normalize = ([value, min, max]) => (value - min + 0.5) / (max - min);
  return { u: normalize(along), v: normalize(across), length: along[2] - along[1], width: across[2] - across[1] };
}

function roofPatch(surface, rect, x, z) {
  const { u, v, length, width } = patchCoordinates(rect, surface.ridgeAxis, x, z);
  if (surface.kind === "hip") {
    const run = Math.min(length, width) / 2;
    const alongEdge = (0.5 - Math.abs(u - 0.5)) * length;
    const crossEdge = (0.5 - Math.abs(v - 0.5)) * width;
    return { y: surface.eaveY + surface.rise * Math.min(alongEdge, crossEdge, run) / run
      + (surface.cornerLift ?? 0) * (4 * (u - 0.5) * (v - 0.5)) ** 2,
    ridge: Math.abs(v - 0.5) * width <= 0.5 && alongEdge >= run - 0.5 };
  }
  assert.equal(surface.kind, "profiledGable");
  const knots = surface.profile;
  const i = Math.max(1, knots.findIndex(([distance]) => v <= distance));
  const [[a, low], [b, high]] = knots.slice(i - 1, i + 1);
  const maximum = Math.max(...knots.map(([, h]) => h));
  return { y: surface.eaveY + low + (high - low) * (v - a) / (b - a) + (surface.depthRise ?? 0) * u,
    ridge: knots.some(([t, h]) => h === maximum && Math.abs(t - v) * width <= 0.5) };
}

export function roofAt(fixture, x, z) {
  let chosen = { ...roofPatch(fixture.surface, fixture.rect, x, z), patch: "main" };
  for (const [index, { xz, surface }] of (fixture.upperGables ?? []).entries()) {
    if (!inSurface(xz, x, z)) continue;
    const across = roofPatch(surface, xz, x, z);
    if (across.y > chosen.y) chosen = { ...across, patch: `gable-${index + 1}` };
  }
  return chosen;
}

function interpolateGrid(grid, rect, x, z) {
  // All fixture controls are integers and its sample coordinates lie on quarters.
  // Integer weights keep exact grid-face ties stable until the final division.
  const [x0, z0, x1, z1] = rect;
  const width = 4 * (x1 - x0), length = 4 * (z1 - z0);
  const u = (4 * (x - x0) + 2) * (grid[0].length - 1);
  const v = (4 * (z - z0) + 2) * (grid.length - 1);
  const i = Math.floor(u / width), j = Math.floor(v / length);
  const dx = u % width, dz = v % length;
  const a = grid[j][i] * (width - dx) + grid[j][i + 1] * dx;
  const b = grid[j + 1][i] * (width - dx) + grid[j + 1][i + 1] * dx;
  return (a * (length - dz) + b * dz) / (width * length);
}

export function roofDesign(fixture) {
  const cells = new Map();
  for (const { x, z } of domain(fixture.rect)) {
    if (holeAt(fixture, x, z)) continue;
    const { y, ridge, patch } = roofAt(fixture, x, z);
    cells.set(columnKey(x, z), { x, z, ridge, patch, skin: Math.ceil(y - epsilon) - 1 });
  }
  for (const cell of cells.values()) {
    const { x, z, skin, ridge, patch } = cell;
    const adjacent = cardinal.map(([dx, dz]) => cells.get(columnKey(x + dx, z + dz)));
    const surroundsPatchEdge = (fixture.upperGables ?? []).some(({ xz }) =>
      cardinal.some(([dx, dz]) => containsXZ(xz, x, z) !== containsXZ(xz, x + dx, z + dz)));
    cell.minimumBacking = Math.min(skin - 1, ...adjacent.flatMap(other => other ? [other.skin - 1] : []));
    // Main-slope eligibility uses the fixture alone, before either candidate exists.
    // It excludes gables, decorative ridges, outer edges, hole borders and exposed shoulder bands.
    cell.eligible = patch === "main" && !ridge && !surroundsPatchEdge
      && adjacent.every(other => other && other.skin <= skin + 1);
  }
  return cells;
}

function columns(blocks, frame, select = () => true) {
  const index = new Map();
  for (const block of blocks) {
    const local = toLocal(frame, block);
    if (!select(local)) continue;
    const id = columnKey(local.x, local.z);
    if (!index.has(id)) index.set(id, []);
    index.get(id).push(block);
  }
  return index;
}

export function surfaceAt(blocks, x, z) {
  let result = -Infinity;
  for (const block of blocks ?? []) for (const { min, max } of shape(block.state).boxes) {
    const u = x - block.x + 0.5, v = z - block.z + 0.5;
    if (u >= min.x && u <= max.x && v >= min.z && v <= max.z) result = Math.max(result, block.y + max.y);
  }
  assert.ok(Number.isFinite(result), `No final collision surface at world quarterpoint ${x},${z}`);
  return result;
}

export function roofMetrics(fixture, frame, full, forms) {
  const design = roofDesign(fixture);
  const before = columns(full, frame);
  const after = columns(forms, frame);
  const samples = [];
  const states = new Map();
  let changedSkinCells = 0;
  for (const [id, { x, z, skin, patch, eligible, ridge }] of design) {
    const world = toWorld(frame, point(x, skin, z));
    const prior = before.get(id)?.find(block => block.y === skin);
    const next = after.get(id)?.find(block => block.y === skin);
    assert.ok(prior && next, `Missing same-envelope roof skin at ${id},${skin}`);
    assert.ok(shape(prior.state).full, `Default roof skin is not full at ${id}`);
    if (prior.state !== next.state) {
      changedSkinCells++;
      states.set(next.state, (states.get(next.state) ?? 0) + 1);
    }
    for (const [dx, dz] of quarter) {
      const qx = world.x + dx, qz = world.z + dz;
      const local = toLocal(frame, point(qx, skin, qz));
      const target = roofAt(fixture, local.x, local.z).y;
      const fullY = surfaceAt(before.get(id), qx, qz);
      const formsY = surfaceAt(after.get(id), qx, qz);
      samples.push({ qx, qz, target, fullY, formsY, eligible, ridge, patch });
    }
  }
  const eligible = samples.filter(sample => sample.eligible);
  const summarize = group => {
    assert.ok(group.length);
    const error = key => group.reduce((sum, sample) => sum + Math.abs(sample[key] - sample.target), 0) / group.length;
    const fullMAE = error("fullY"), formsMAE = error("formsY");
    return { points: group.length, cells: group.length / 4, fullMAE, formsMAE, improved: 1 - formsMAE / fullMAE };
  };
  return {
    mainSlope: summarize(eligible),
    allSlopes: summarize(samples.filter(sample => !sample.ridge)),
    allRoof: summarize(samples),
    changedSkinCells,
    retainedFullSkinCells: design.size - changedSkinCells,
    selectedStates: Object.fromEntries([...states].sort()),
    samples,
  };
}

export function roofFeatures(fixture, frame, blocks) {
  assert.ok(fixture.surface.cornerLift > 0);
  const index = columns(blocks, frame);
  const sample = (x, z) => {
    const p = toWorld(frame, point(x, 0, z));
    return quarter.reduce((sum, [dx, dz]) => sum + surfaceAt(index.get(columnKey(x, z)), p.x + dx, p.z + dz), 0) / 4;
  };
  const [x0, z0, x1, z1] = fixture.rect;
  const corners = [];
  for (const x of [x0, x1 - 1]) for (const z of [z0, z1 - 1]) {
    const height = sample(x, z);
    const neighboringMidEaves = [sample((x0 + x1 - 1) / 2, z), sample(x, (z0 + z1 - 1) / 2)];
    assert.ok(neighboringMidEaves.every(mid => height > mid), `Eave corner at ${x},${z} did not lift`);
    corners.push({ x, z, height, neighboringMidEaves });
  }
  const design = [...roofDesign(fixture).values()];
  const gables = fixture.upperGables.map((_, i) => {
    const patch = `gable-${i + 1}`;
    const authored = design.filter(cell => cell.patch === patch);
    const part = authored.map(({ x, z }) => sample(x, z) - Math.ceil(roofPatch(fixture.surface, fixture.rect, x, z).y - epsilon));
    const raisedCells = part.filter(value => value > 0).length;
    assert.ok(raisedCells > 0, `${patch} did not produce visible geometry above the quantized main hip`);
    return { patch, authoredCells: authored.length, raisedCells, maximumRiseAboveFullHip: Math.max(...part) };
  });
  return { corners, gables };
}

function flood(initial, canEnter) {
  const seen = new Set([key(initial)]);
  const queue = [initial];
  for (let i = 0; i < queue.length; i++) {
    const { x, y, z } = queue[i];
    for (const d of directions) {
      const next = point(x + d.x, y + d.y, z + d.z), id = key(next);
      if (seen.has(id) || !canEnter(next, id)) continue;
      seen.add(id);
      queue.push(next);
    }
  }
  return seen;
}

export function roofPhysical(fixture, frame, blocks) {
  const designs = roofDesign(fixture);
  const local = new Map(blocks.map(block => [key(toLocal(frame, block)), block]));
  const backing = new Set();
  for (const cell of designs.values()) {
    const { x, z, skin, minimumBacking } = cell;
    for (let y = minimumBacking; y < skin; y++) {
      const id = key(point(x, y, z)), block = local.get(id);
      assert.ok(block, `Missing required backing at ${id}`);
      const model = shape(block.state);
      assert.ok(model.full && !model.passable && !model.glass && !model.approximation,
        `Backing at ${id} cannot be credited as opaque: ${block.state}`);
      backing.add(id);
    }
  }
  const first = designs.values().next().value;
  assert.equal(flood(point(first.x, first.skin - 1, first.z), (_, id) => backing.has(id)).size, backing.size);
  const [x0, z0, x1, z1] = fixture.rect;
  const floor = Math.min(...[...designs.values()].map(cell => cell.minimumBacking)) - 2;
  const ceiling = Math.max(...[...designs.values()].map(cell => cell.skin)) + 2;
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  // Virtual room floor, walls and named opening caps define the domain for closure.
  // Only final full shapes can seal it. Glass is allowed for geometric closure alone.
  const roomSeeds = [...designs.values()].map(({ x, z }) => point(x, floor + 1, z));
  const sealed = opaque => {
    const air = flood(point(x0 - 1, ceiling, z0 - 1), (p, id) => {
      const { x, y, z } = p;
      if (!containsXZ([x0 - 1, z0 - 1, x1 + 1, z1 + 1], x, z) || y < floor || y > ceiling) return false;
      if (y === floor) return false;
      const cx = clamp(x, x0, x1 - 1), cz = clamp(z, z0, z1 - 1);
      if ((x !== cx || z !== cz || holeAt(fixture, cx, cz))
          && y <= Math.ceil(roofAt(fixture, cx, cz).y - epsilon) - 2) return false;
      const actual = local.get(id);
      if (!actual) return true;
      const model = shape(actual.state);
      return !model.full || model.passable || (opaque && (model.glass || !!model.approximation));
    });
    assert.ok(roomSeeds.every(seed => !air.has(key(seed))), `${opaque ? "Opaque" : "Geometric"} backing leaks`);
    return air.size;
  };
  return { backing: backing.size, components: 1, roomSeeds: roomSeeds.length,
    geometricExteriorAir: sealed(false), opaqueExteriorAir: sealed(true) };
}

export function islandPhysical(fixture, frame, blocks, states) {
  assert.ok(isIsland(fixture));
  const island = blocks.filter(block => {
    const { x, z } = toLocal(frame, block);
    return containsXZ(fixture.rect, x, z);
  });
  const byColumn = columns(island, frame);
  const occupied = new Set(island.map(key));
  assert.equal(flood(island[0], (_, id) => occupied.has(id)).size, island.length);
  let underside = 0, exposedCliffs = 0, riftWalls = 0, samples = 0, topError = 0, bottomError = 0;
  let emptyInterior = 0, seamContacts = 0;
  const [x0, z0, x1, z1] = fixture.rect;
  const low = Math.floor(Math.min(...fixture.surface.bottom.flat()));
  const high = Math.ceil(Math.max(...fixture.surface.top.flat()));
  const air = flood(toWorld(frame, point(x0 - 1, low - 1, z0 - 1)), (p, id) => {
    const { x, y, z } = toLocal(frame, p);
    return y >= low - 1 && y <= high + 1
      && containsXZ([x0 - 1, z0 - 1, x1 + 1, z1 + 1], x, z) && !occupied.has(id);
  });
  const intervals = new Map();
  for (const { x, z } of domain(fixture.rect)) {
    if (holeAt(fixture, x, z)) continue;
    intervals.set(columnKey(x, z), {
      bottom: Math.floor(interpolateGrid(fixture.surface.bottom, fixture.rect, x, z)),
      top: Math.ceil(interpolateGrid(fixture.surface.top, fixture.rect, x, z)),
    });
  }
  for (const { x, z } of domain(fixture.rect)) {
    const column = (byColumn.get(columnKey(x, z)) ?? []).sort((a, b) => a.y - b.y);
    if (holeAt(fixture, x, z)) {
      assert.equal(column.length, 0, `Occupied rift at ${x},${z}`);
      assert.ok(air.has(key(toWorld(frame, point(x, low, z)))));
      continue;
    }
    assert.ok(column.length > 1, `Missing solid interval at ${x},${z}`);
    const { bottom, top } = intervals.get(columnKey(x, z));
    assert.equal(column[0].y, bottom, `Wrong quantized underside at ${x},${z}`);
    assert.equal(column.at(-1).y + 1, top, `Wrong quantized top at ${x},${z}`);
    assert.equal(column[0].state, states["@soffit"]);
    assert.equal(column.at(-1).state, states["@tile"]);
    assert.ok(air.has(key({ ...column[0], y: bottom - 1 })), `Hidden underside at ${x},${z}`);
    underside++;
    for (const [dx, dz] of quarter) {
      const t = Math.abs(top - interpolateGrid(fixture.surface.top, fixture.rect, x + dx, z + dz));
      const b = Math.abs(bottom - interpolateGrid(fixture.surface.bottom, fixture.rect, x + dx, z + dz));
      // One cell of quantization plus the measured within-cell continuous variation.
      assert.ok(t <= 1 + Math.abs(interpolateGrid(fixture.surface.top, fixture.rect, x, z) -
        interpolateGrid(fixture.surface.top, fixture.rect, x + dx, z + dz)) + epsilon);
      assert.ok(b <= 1 + Math.abs(interpolateGrid(fixture.surface.bottom, fixture.rect, x, z) -
        interpolateGrid(fixture.surface.bottom, fixture.rect, x + dx, z + dz)) + epsilon);
      topError += t;
      bottomError += b;
      samples++;
    }
    for (let y = bottom + 1; y < top - 1; y++) {
      const neighbors = cardinal.map(([dx, dz]) => {
        const neighbor = intervals.get(columnKey(x + dx, z + dz));
        return { x: x + dx, z: z + dz, neighbor };
      });
      const exposed = neighbors.filter(({ neighbor }) => !neighbor || y < neighbor.bottom || y >= neighbor.top);
      // A single occupied cell against the adjacent top or underside may join each cliff face.
      const contact = neighbors.some(({ neighbor }) => neighbor && y >= neighbor.bottom && y < neighbor.top
        && (top > neighbor.top && y === neighbor.top - 1 || bottom < neighbor.bottom && y === neighbor.bottom));
      const cell = column.find(block => block.y === y);
      if (!exposed.length && !contact) {
        assert.equal(cell, undefined, `Filled island interior at ${x},${y},${z}`);
        assert.ok(!air.has(key(toWorld(frame, point(x, y, z)))), `Island hull leaks at ${x},${y},${z}`);
        emptyInterior++;
        continue;
      }
      assert.equal(cell?.state, states["@side"], `Wrong cliff material at ${x},${y},${z}`);
      if (exposed.length) exposedCliffs++;
      else seamContacts++;
      if (exposed.some(p => holeAt(fixture, p.x, p.z))) riftWalls++;
    }
  }
  assert.ok(underside > 0 && exposedCliffs > 0 && riftWalls > 0 && emptyInterior > 0 && seamContacts > 0);
  return { components: 1, underside, exposedCliffs, riftWalls, emptyInterior, seamContacts, exteriorAir: air.size, samples,
    topMAE: topError / samples, bottomMAE: bottomError / samples };
}

export function worldBoxes(blocks, transform = value => value) {
  return blocks.flatMap(block => shape(block.state).boxes.map(({ min, max }) => {
    const world = p => point(block.x - 0.5 + p.x, block.y + p.y, block.z - 0.5 + p.z);
    const a = transform(world(min)), b = transform(world(max));
    return { min: point(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z)),
      max: point(Math.max(a.x, b.x), Math.max(a.y, b.y), Math.max(a.z, b.z)),
      state: block.state };
  }));
}

/** Independently sweep a 0.58 x 2.0 body through exact tread breakpoints, with lifts before each riser. */
export function stairSweep(fixture, frame, blocks) {
  const [start, startY, z] = fixture.stair.from;
  const [end, endY] = fixture.stair.exit;
  const radius = 0.29;
  const interiorBoxes = worldBoxes(blocks, p => toLocal(frame, p)).filter(({ min, max }) =>
    min.z < z + radius && max.z > z - radius && min.x < end + radius && max.x > start - radius);
  const treads = interiorBoxes.filter(({ max }) => max.y <= endY && max.y >= startY);
  const nearestCeiling = (x0, x1, footY) => {
    let lowest = Infinity;
    for (const { min, max } of interiorBoxes) {
      if (min.x >= x1 + radius - epsilon || max.x <= x0 - radius + epsilon || max.y <= footY + epsilon) continue;
      lowest = Math.min(lowest, min.y);
    }
    return lowest;
  };
  const events = [...new Set([start, end, ...treads.flatMap(({ min, max }) => [min.x - radius, max.x + radius])
    .filter(x => x > start && x < end)])].sort((a, b) => a - b);
  let y = startY;
  let minimumClearance = Infinity;
  let lifts = 0;
  for (let i = 0; i < events.length - 1; i++) {
    const a = events[i], b = events[i + 1], middle = (a + b) / 2;
    const heights = treads.filter(({ min, max }) => min.x < middle + radius && max.x > middle - radius);
    const next = Math.max(...heights.map(({ max }) => max.y));
    assert.ok(next >= y && next - y <= 0.6 + epsilon, `Unsupported or oversized stair rise at ${a}: ${y} to ${next}`);
    if (next > y) {
      lifts++;
      minimumClearance = Math.min(minimumClearance, nearestCeiling(a, a, y) - next);
    }
    y = next;
    minimumClearance = Math.min(minimumClearance, nearestCeiling(a, b, y) - y);
  }
  assert.equal(y, endY);
  assert.ok(lifts > 0 && Number.isFinite(minimumClearance));
  assert.ok(minimumClearance >= 2 - epsilon, `2.0 swept clearance blocked at ${minimumClearance} blocks`);
  return { lifts, horizontalSegments: events.length - 1, minimumClearance, bodyHeight: 2, radius };
}
