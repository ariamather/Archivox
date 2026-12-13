import assert from "node:assert/strict";
import { test } from "node:test";
import { strToU8, zipSync } from "fflate";
import { compileWorkflowCandidate } from "../../../apps/studio/src/agentProgramsV2.ts";
import { workflowCatalogFingerprint } from "../../workflow-kernel/src/workflowPalette.ts";
import { readVerifiedBlockResources } from "../src/index.ts";

const keys = ["zircon", "amber", "onyx", "coral"];
const applications = [2, 0, 3, 1].map(index => ({
  when: { [keys[index]]: "true" },
  apply: { model: "joinery:block/corner_brace", ...(index && { y: 90 * index }), ...(index === 3 && { uvlock: false }) },
}));

async function importStates(states) {
  const archive = zipSync(Object.fromEntries(Object.entries(states).map(([id, blockstate]) => {
    const [namespace, name] = id.split(":");
    return [`assets/${namespace}/blockstates/${name}.json`, strToU8(JSON.stringify(blockstate))];
  })));
  const resources = await readVerifiedBlockResources(archive);
  return Object.fromEntries(resources.map(({ id, agent }) => [id, agent]));
}

async function rotatePlacement(state, blockCatalog) {
  const position = { x: 1, y: 1, z: 1 };
  const box = { min: position, max: position };
  const scope = { size: { width: 4, height: 4, length: 4 }, projectBounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 3, y: 3, z: 3 } },
    writeRange: null, blocks: [], blockCatalog };
  const code = `
    voxel.scope(${JSON.stringify(box)}, { rotate: 1 }, () => {
      const state = ${JSON.stringify(state)};
      voxel.block(0,0,0,state);
      if (voxel.get(0,0,0) !== state) throw Error("inverse did not recover the fixture state");
    });`;
  const guide = { guideId: "room-guide", name: "Room", kind: "room", boxes: [box] };
  return compileWorkflowCandidate({ scope, code, scene: { guides: [guide], ownership: [] }, seed: 1,
    engine: "scoped_v2", nodeId: "build.shell", phase: "exterior", projectId: "rotation", baseMarker: "base", baseGeneration: 0,
    partId: "room", guideId: "room-guide" });
}

test("raw multipart models infer a clockwise property cycle independently of key and declaration order", async () => {
  const id = "joinery:bracket";
  const [first, ...rest] = applications;
  const catalog = await importStates({ [id]: { multipart: [{ ...first, apply: [first.apply] }, ...rest] } });
  const entry = catalog[id];
  assert.equal(entry.status, "asset");
  assert.deepEqual(entry.rotationCycles, [keys]);
  assert.notEqual(await workflowCatalogFingerprint(catalog),
    await workflowCatalogFingerprint({ [id]: { ...entry, rotationCycles: undefined } }));
  const local = `${id}[amber=false,coral=false,onyx=false,zircon=true]`;
  const candidate = await rotatePlacement(local, catalog);
  assert.deepEqual(candidate.changes, [{ x: 1, y: 1, z: 1, state: `${id}[amber=true,coral=false,onyx=false,zircon=false]` }]);
});

test("multipart cycles require matching applications and activation values at every angle with consistent property uses", async () => {
  const group = (replace, index = 0) => applications.map((part, at) => at === index ? replace(part) : part);
  const cases = {
    "joinery:missing": applications.slice(1),
    "joinery:empty_angle": group(part => ({ ...part, apply: { ...part.apply, y: 0 } })),
    "joinery:other_model": group(part => ({ ...part, apply: { ...part.apply, model: "joinery:block/different" } })),
    "joinery:other_application": group(part => ({ ...part, apply: { ...part.apply, uvlock: true } })),
    "joinery:other_activation": group(part => ({ ...part, when: { onyx: "false" } })),
    "joinery:conflicting_use": [...applications, { when: { OR: [{ amber: "true" }, { onyx: "true" }] }, apply: { model: "joinery:block/end" } }],
    "joinery:conflicting_cycle": [...applications, ...applications.map(part => ({ ...part, apply: {
      model: "joinery:block/inverse_brace", y: (360 - (part.apply.y ?? 0)) % 360,
    } }))],
  };
  const catalog = await importStates(Object.fromEntries(Object.entries(cases).map(([id, multipart]) => [id, { multipart }])));
  for (const id of Object.keys(cases)) {
    assert.equal(catalog[id].status, "asset", id);
    assert.equal(catalog[id].rotationCycles, undefined, id);
  }
});

test("unsigned Create assets use observed rotation domains even at a curated Create block ID", async () => {
  const id = "create:track";
  const variants = Object.fromEntries(["north", "east", "south", "west"].map((side, index) => [
    `facing=${side},shape=cr_ndx`, { model: "create:block/fixture_track", y: index * 90 },
  ]));
  const catalog = await importStates({ [id]: { variants } });
  const entry = catalog[id];
  assert.equal(entry.status, "asset");
  const hash = await workflowCatalogFingerprint(catalog);
  assert.notEqual(hash, await workflowCatalogFingerprint({ [id]: { ...entry, status: "registry" } }));
  assert.equal(hash, await workflowCatalogFingerprint({ [id]: { ...entry, status: undefined } }));
  const candidate = await rotatePlacement(`${id}[facing=north,shape=cr_ndx]`, catalog);
  assert.deepEqual(candidate.changes, [{ x: 1, y: 1, z: 1, state: `${id}[facing=east,shape=cr_ndx]` }]);
});
