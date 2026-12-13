import assert from "node:assert/strict";
import test from "node:test";
import { fixtures, frames, point, toLocal, toWorld } from "./wave2-wonders/fixtures.mjs";
import { roofDesign, roofMetrics, roofPhysical, stairSweep } from "./wave2-wonders/oracles.mjs";

const roof = {
  rect: [-3, -3, 4, 4],
  surface: { kind: "profiledGable", ridgeAxis: "x", eaveY: 8.25, profile: [[0, 0], [1, 0]] },
  openings: [],
};
const solid = "minecraft:stone";
const slab = "minecraft:stone_slab[type=bottom,waterlogged=false]";

test("roof quarterpoints use world-oriented final collision geometry and fixture-only eligibility", () => {
  for (const frame of frames) {
    const cells = [...roofDesign(roof).values()];
    const full = cells.flatMap(({ x, z, skin }) => [skin - 1, skin].map(y => ({
      ...toWorld(frame, point(x, y, z)), state: solid,
    })));
    const forms = full.map(block => ({ ...block, state: block.y === 8 ? slab : solid }));
    const result = roofMetrics(roof, frame, full, forms);
    const unchanged = roofMetrics(roof, frame, full, full);
    assert.equal(result.mainSlope.points, 100);
    assert.equal(result.mainSlope.fullMAE, 0.75);
    assert.equal(result.mainSlope.formsMAE, 0.25);
    assert.equal(result.mainSlope.points, unchanged.mainSlope.points);
    assert.equal(result.changedSkinCells, 49);
    assert.equal(unchanged.changedSkinCells, 0);
    assert.equal(roofPhysical(roof, frame, forms).backing, 49);
    const glassBacking = forms.map(block => {
      const { x, y, z } = toLocal(frame, block);
      return x === 0 && y === 7 && z === 0 ? { ...block, state: "minecraft:glass" } : block;
    });
    assert.throws(() => roofPhysical(roof, frame, glassBacking), /cannot be credited as opaque/u);
    assert.throws(() => roofPhysical(roof, frame, forms.filter(block => block !== forms[0])), /Missing required backing/u);
  }
});

test("eligibility and inverse transforms are fixed for both non-square authored roofs", () => {
  for (const fixture of fixtures.slice(0, 2)) {
    const cells = [...roofDesign(fixture).values()];
    assert.ok(cells.some(({ eligible }) => eligible));
    assert.ok(cells.some(({ ridge }) => ridge));
    for (const frame of frames) {
      for (const { x, z, skin } of cells) {
        const local = point(x + 0.25, skin, z - 0.25);
        assert.deepEqual(toLocal(frame, toWorld(frame, local)), local);
      }
    }
  }
});

test("2.0 swept route accepts an exact two-block ceiling and catches a top slab between supports", () => {
  const flight = { stair: { from: [0, 1, 0], exit: [2, 2, 0] } };
  const p = (x, y, state) => ({ ...toWorld(frames[0], point(x, y, 0)), state });
  const stones = [p(0, 0, solid), p(1, 0, solid), p(2, 0, solid), p(2, 1, solid), p(2, 4, solid),
    p(1, 1, "minecraft:stone_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]")];
  assert.equal(stairSweep(flight, frames[0], stones).minimumClearance, 2);
  assert.throws(() => stairSweep(flight, frames[0], [...stones, p(2, 3, "minecraft:stone_slab[type=top,waterlogged=false]")]),
    /2\.0 swept clearance blocked at 1\.5 blocks/u);
});
