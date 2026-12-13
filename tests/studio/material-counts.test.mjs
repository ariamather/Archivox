import assert from "node:assert/strict";
import { test } from "node:test";
import { materialCounts } from "../../apps/studio/src/materialCounts.ts";

test("survival materials count double slabs, door and bed halves, and a stack of snow layers", () => {
  const states = ["oak_slab[type=double]","oak_door[half=upper]","oak_door[half=lower]","white_bed[part=head]","white_bed[part=foot]","snow[layers=6]"];
  const rows=materialCounts(states.map((s,x)=>({x,y:0,z:0,state:"minecraft:"+s})));
  assert.deepEqual(Object.fromEntries(rows.map(r=>[r.id.slice(10),[r.cells,r.items]])),
    {oak_slab:[1,2],oak_door:[2,1],white_bed:[2,1],snow:[1,6]});
});
