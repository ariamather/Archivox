import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { SceneHistory } from "../../core/src/index.ts";
import { validateWorkflowSceneState } from "../../core/src/workflowScene.ts";
import type { WorkflowGuide } from "../../core/src/workflow.ts";
import { box as workflowBox, point as workflowPoint, size as workflowSize, workflowFixture } from "../../core/test/workflow-fixture.ts";
import { createSchematic, encodeSchematic } from "../../schematic/src/index.ts";
import { decodeProjectFile, encodeProjectFile, type PortableProject } from "../src/index.ts";

const size = { width: 8, height: 4, length: 6 };
const stone = { x: 0, y: 0, z: 0, state: "minecraft:stone" };
const stairs = { x: 1, y: 2, z: 3, state: "minecraft:oak_stairs[facing=east,half=top,waterlogged=true]" };
const copycat = {
  ...stairs,
  state: "copycats:copycat_step[facing=west,half=bottom]",
  entity: Uint8Array.of(10, 0, 0, 2, 0, 1, 115, 0xff, 0x98, 4, 0, 1, 108, 0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0),
};

const tower = { id: "tower", name: "塔楼", min: { x: 0, y: 0, z: 0 }, max: { x: 2, y: 3, z: 4 } };

function fixture(): PortableProject {
  return {
    sourceProjectId: "original-project", sourceRevision: 21, title: "小屋和塔楼 · 副本", size,
    snapshot: new SceneHistory([stone]).exportSnapshot(), assets: [],
  };
}

test("round-trips a real ZIP with its source schematic, assets, and retained history", async () => {
  const scene = new SceneHistory([stone]);
  scene.apply([stairs]);
  scene.apply([], [tower]);
  scene.apply([copycat]);
  scene.undo();
  scene.undo();

  const source = await encodeSchematic(createSchematic(size), [stone]);
  const project: PortableProject = {
    ...fixture(), snapshot: scene.exportSnapshot(), source,
    assets: [
      { id: "step@1", title: "角落", lineageId: "step", version: 1, width: 2, length: 4, blocks: [stairs] },
      {
        id: "step@2", title: "角落", lineageId: "step", version: 2, width: 2, height: 3, length: 4, blocks: [copycat],
        sourceId: "original-step", sourceProjectId: "different-project", sourceVersion: 12, sourceProjectTitle: "另一幢屋", created: 1,
      },
    ],
  };
  const bytes = encodeProjectFile(project);
  assert.deepEqual(Object.keys(unzipSync(bytes)).sort(), ["assets.json", "history.json", "manifest.json", "source.schem"]);
  const decoded = decodeProjectFile(bytes);
  assert.deepEqual(decoded, project);
  assert.equal(decoded.sourceRevision, 21);
  assert.equal(decoded.snapshot.revision, 5);

  const reopened = SceneHistory.fromSnapshot(decoded.snapshot);
  assert.equal(reopened.version, 1);
  assert.equal(reopened.undo(), true);
  assert.deepEqual(reopened.blocks(), [stone]);
  assert.equal(reopened.redo(), true);
  assert.deepEqual(reopened.blocks(), [stone, stairs]);
  assert.equal(reopened.redo(), true);
  assert.deepEqual(reopened.parts(), [tower]);
  assert.equal(reopened.redo(), true);
  assert.deepEqual(reopened.blocks(), [stone, copycat]);

  decoded.source?.fill(0);
  decoded.assets[1].blocks[0].entity?.fill(1);
  assert.deepEqual(decodeProjectFile(bytes), project);
});

test("a minimal v5 package writes only project fields and retains history format 1", () => {
  const project = {
    ...fixture(), apiKey: "private-secret", chats: ["private-conversation"],
    snapshot: { ...fixture().snapshot, base: [{ ...stone, conversation: "private-field" }] },
    assets: [{ id: "asset-1", title: "石头", width: 1, length: 1, blocks: [{ ...stone, token: "private-token" }] }],
  };
  const bytes = encodeProjectFile(project);
  const entries = unzipSync(bytes);
  assert.equal(JSON.parse(strFromU8(entries["manifest.json"])).formatVersion, 5);
  assert.equal(JSON.parse(strFromU8(entries["history.json"])).formatVersion, 1);
  assert.deepEqual(SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot).workflowState(), { guides: [], ownership: [] });
  assert.ok(Object.values(entries).every((entry) => !strFromU8(entry).includes("private-")));
  assert.deepEqual(decodeProjectFile(bytes), {
    ...fixture(), assets: [{ id: "asset-1", title: "石头", width: 1, length: 1, blocks: [stone] }],
  });
  assert.deepEqual(bytes, encodeProjectFile(project));
});

test("preserves the full unsigned dimension range of existing Sponge blueprints", () => {
  const wide = { ...stone, x: 65534 };
  const project = {
    ...fixture(), size: { width: 65535, height: 1, length: 1 },
    snapshot: new SceneHistory([wide]).exportSnapshot(),
    assets: [{ id: "wide", title: "走道", width: 65535, length: 1, blocks: [wide] }],
  };
  assert.deepEqual(decodeProjectFile(encodeProjectFile(project)), project);
});

test("decodes an entry that spans multiple compressed input chunks", () => {
  const project = {
    ...fixture(), assets: Array.from({ length: 750 }, (_, index) => ({
      id: createHash("sha256").update(String(index)).digest("hex"), title: `素材 ${index}`, width: 1, length: 1, blocks: [stone],
    })),
  };
  const bytes = encodeProjectFile(project);
  assert.ok(bytes.length > 4096);
  assert.deepEqual(decodeProjectFile(bytes), project);
});

test("rejects unsupported manifest revisions or inconsistent source declarations", () => {
  const entries = unzipSync(encodeProjectFile(fixture()));
  const manifest = JSON.parse(strFromU8(entries["manifest.json"]));
  for (const formatVersion of [undefined, null, "5", 0, 1, 2, 3, 4, 5.1, 6]) {
    entries["manifest.json"] = strToU8(JSON.stringify({ ...manifest, formatVersion }));
    assert.throws(() => decodeProjectFile(zipSync(entries)), /清单版本/);
  }
  entries["manifest.json"] = strToU8(JSON.stringify({ ...manifest, hasSource: true }));
  assert.throws(() => decodeProjectFile(zipSync(entries)), /原始蓝图声明/);
  entries["manifest.json"] = strToU8(JSON.stringify({ ...manifest, hasSource: true, sourceFormat: "json" }));
  assert.throws(() => decodeProjectFile(zipSync({ ...entries, "source.schem": Uint8Array.of(1) })), /原始文件格式/);
  assert.throws(() => decodeProjectFile(zipSync({ ...entries, "source.json": strToU8("{}") })), /条目名称/);
  assert.throws(() => encodeProjectFile({ ...fixture(), source: strToU8("{}"), sourceFormat: "json" as never }), /原始文件格式/);
});

test("rejects corrupted bytes, unsafe ZIP paths, and entries outside the layout", () => {
  const entries = unzipSync(encodeProjectFile(fixture()));
  const bytes = zipSync(entries, { level: 0 });
  bytes[30 + "manifest.json".length] ^= 1;
  assert.throws(() => decodeProjectFile(bytes), /CRC/);

  for (const name of ["../assets.json", "C:/assets.json", "private-chat.txt"]) {
    assert.throws(() => decodeProjectFile(zipSync({ ...entries, [name]: new Uint8Array([1]) })), /条目名称/);
  }
  const mismatched = zipSync(entries);
  mismatched[30] = 0x2f;
  assert.throws(() => decodeProjectFile(mismatched), /ZIP/);
});

test("rejects lying ZIP size headers and stops inflation past the declared amount", () => {
  const entries = unzipSync(encodeProjectFile(fixture()));
  const tooLarge = zipSync(entries);
  patchManifestLength(tooLarge, 16 * 1024 + 1);
  assert.throws(() => decodeProjectFile(tooLarge), /大小超出限制/);

  const badExpansion = zipSync({ ...entries, "manifest.json": strToU8("x".repeat(256 * 1024)) });
  patchManifestLength(badExpansion, 16);
  assert.throws(() => decodeProjectFile(badExpansion), /超出声明/);

  function patchManifestLength(bytes: Uint8Array, length: number) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const directoryOffset = view.getUint32(bytes.byteLength - 6, true);
    view.setUint32(22, length, true);
    view.setUint32(directoryOffset + 24, length, true);
  }
});

test("rejects invalid history or assets instead of silently dropping content", () => {
  const entries = unzipSync(encodeProjectFile(fixture()));
  const snapshot = fixture().snapshot;
  for (const [badSnapshot, error] of [
    [{ ...snapshot, base: [stone, stone] }, /重复的方块/],
    [{ ...snapshot, base: [{ ...stone, entity: [256] }] }, /方块实体字节/],
    [{ ...snapshot, cursor: 1 }, /历史位置/],
    [{ ...snapshot, edits: [[]], revision: 2, partEdits: [{ at: 0, changes: [{ ...tower, max: { x: 8, y: 0, z: 0 } }] }] }, /坐标/],
  ] as const) {
    const badHistory = zipSync({ ...entries, "history.json": strToU8(JSON.stringify(badSnapshot)) });
    assert.throws(() => decodeProjectFile(badHistory), error);
  }

  const asset = { id: "id", title: "素材", width: 2, length: 2, blocks: [stone], version: 1, lineageId: "group" };
  const badAssets = zipSync({ ...entries, "assets.json": strToU8(JSON.stringify([asset, { ...asset, id: "id2" }])) });
  assert.throws(() => decodeProjectFile(badAssets), /重复的素材版本/);
  const inconsistentTitles = [asset, { ...asset, id: "id2", title: "其他名称", version: 2 }];
  assert.throws(() => encodeProjectFile({ ...fixture(), assets: inconsistentTitles }), /不一致的素材名称/);

  const nested = "[".repeat(20) + "0" + "]".repeat(20);
  assert.throws(() => decodeProjectFile(zipSync({ ...entries, "history.json": strToU8(nested) })), /JSON/);
});

test("extended projects preserve source format, initial parts, camera and supplies across undo", () => {
  const original = fixture();
  const part = {id:"roof",name:"屋顶",min:{x:0,y:1,z:0},max:{x:3,y:2,z:3}};
  const history = new SceneHistory([stone],[part]);
  history.apply([], [{id:"roof",removed:true}]); history.undo();
  const settings = {waypoints:[{id:"1",name:"屋顶",eye:{x:0,y:5,z:0},target:{x:3,y:1,z:1},projection:"perspective" as const,scale:6}],supplies:{"minecraft:stone":2},blocksPerMinute:30};
  const file=encodeProjectFile({...original,snapshot:history.exportSnapshot(),source:new Uint8Array([1,2,3]),sourceFormat:"litematic",inspection:settings});
  const copy=decodeProjectFile(file);
  assert.deepEqual(copy.inspection,settings);assert.deepEqual(copy.source,new Uint8Array([1,2,3]));assert.equal(copy.sourceFormat,"litematic");
  const active=SceneHistory.fromSnapshot(copy.snapshot);assert.deepEqual(active.parts(),[part]);active.redo();assert.deepEqual(active.parts(),[]);
  const entries=unzipSync(file); entries["source.nbt"]=entries["source.litematic"];delete entries["source.litematic"];
  assert.equal(JSON.parse(strFromU8(entries["manifest.json"])).formatVersion, 5);
  assert.deepEqual(active.workflowState(), { guides: [], ownership: [] });
  assert.throws(()=>decodeProjectFile(zipSync(entries)),/原始蓝图/);
});

test("v5 exports base workflow and retained edits with recipes, source and inspection", () => {
  const { accepted, planned, built } = workflowFixture();
  const bricks = [3, 4, 5, 6].map(x => ({ ...workflowPoint(x, 4, 4), state: "minecraft:oak_planks" }));
  const cut = bricks.slice(0, 2).map(cell => ({ ...cell, state: "minecraft:air" }));
  const bounds = workflowBox(0, 0, 0, 0, 0, 0);
  const manual = { id: "stairs", name: "Manual guide", manual: true as const, ...bounds, boxes: [bounds] };
  const history = new SceneHistory(bricks, [manual], accepted);
  const marker = "program-" + "b".repeat(64);
  history.applyWorkflow([], planned, { label: "Plan interior", marker });
  history.applyWorkflow(cut, built, { label: "Build interior", marker: "interior-built" });
  history.undo();
  const project: PortableProject = { ...fixture(), size: workflowSize, snapshot: history.exportSnapshot(),
    source: Uint8Array.of(1, 2), sourceFormat: "litematic", inspection: { waypoints: [], supplies: {}, blocksPerMinute: 24 },
    recipes: [{ marker, recipe: { code: "voxel.set(0, 0, 0, 'minecraft:stone');", seed: 3, parts: [] } }] };
  const bytes = encodeProjectFile(project);
  const entries = unzipSync(bytes);
  assert.equal(JSON.parse(strFromU8(entries["manifest.json"])).formatVersion, 5);
  assert.deepEqual(Object.keys(entries).sort(), ["assets.json", "history.json", "inspection.json", "manifest.json", "recipes.json", "source.litematic", "workflow.json"]);
  assert.equal(JSON.parse(strFromU8(entries["history.json"])).workflowEdits, undefined);
  const decoded = decodeProjectFile(bytes);
  assert.deepEqual(decoded, project);
  assert.deepEqual(encodeProjectFile(decoded), bytes);
  const copy = SceneHistory.fromSnapshot(decoded.snapshot);
  assert.deepEqual(copy.parts(), [manual]);
  assert.deepEqual(copy.workflowState(), planned);
  copy.redo();
  assert.deepEqual(copy.workflowState(), built);
  assert.deepEqual(copy.blocks(), bricks.slice(2));
  copy.restoreVersion(0);
  assert.deepEqual(copy.workflowState(), accepted);
});

test("new scoped recipe inputs round trip while an unmarked recipe remains historical", () => {
  const history = new SceneHistory();
  const marker = (digit: string) => "program-" + digit.repeat(64);
  history.apply([stone], [], { marker: marker("1") });
  history.apply([stairs], [], { marker: marker("2") });
  const project: PortableProject = { ...fixture(), snapshot: history.exportSnapshot(), recipes: [
    { marker: marker("1"), recipe: { code: "voxel.set(0,0,0,'stone');", seed: 4, parts: [] } },
    { marker: marker("2"), recipe: { code: 'voxel.scope("site",()=>voxel.block(1,2,3,"@stone"));', seed: 7, parts: [],
      source: "program", engine: "scoped_v2", catalogHash: "a".repeat(64), options: {
        autoConnect: true, allowOverwriteUnowned: true, guideId: "site", materials: { "@stone": "minecraft:stone" },
        macro: { front: "+z", storeys: [], bays: [], guides: [{ guideId: "site", name: "Site", kind: "mass", boxes: [workflowBox(0, 0, 0, 7, 3, 5)] }] },
      } } },
  ] };
  const bytes = encodeProjectFile(project);
  assert.deepEqual(decodeProjectFile(bytes).recipes, project.recipes);
  const entries = unzipSync(bytes);
  const recipes = JSON.parse(strFromU8(entries["recipes.json"]));
  const raw = recipes[1].recipe;
  for (const bad of [{ engine: "legacy_v1" }, { catalogHash: "unverified" }, { options: { ...raw.options, shellBaseline: {} } },
    { options: { ...raw.options, guideId: "missing" } }]) {
    assert.throws(() => encodeProjectFile({ ...project, recipes: [project.recipes![0], { ...recipes[1], recipe: { ...raw, ...bad } }] }));
  }
});

test("v5 reopens profile-only history and rejects disagreeing registry and macro copies", () => {
  const bounds = { width: 32, height: 24, length: 32 };
  const box = workflowBox(4, 0, 4, 24, 23, 24);
  const guide: WorkflowGuide = { guideId: "tower", name: "Tower", kind: "mass", boxes: [box] };
  const state = (guide: WorkflowGuide) => validateWorkflowSceneState({
    guides: [guide], ownership: [], macro: { front: "-z", storeys: [], guides: [guide] },
  }, bounds);
  const profile = (waist: number, yaw: number) => state({ ...guide, loftProfile: { kind: "ellipse",
    slices: [{ y: 0, rx: 8, rz: 5 }, { y: 12, rx: waist, rz: 3, yaw }, { y: 24, rx: 8, rz: 5, yaw: 2 * yaw }] } });
  const original = state(guide), first = profile(4, 90), second = profile(6, 25);
  const history = new SceneHistory([stone], [], original);
  const project = () => ({ ...fixture(), size: bounds, snapshot: history.exportSnapshot() });
  assert.deepEqual(decodeProjectFile(encodeProjectFile(project())).snapshot.baseWorkflow, original);
  assert.equal(history.applyWorkflow([], first, { marker: "first-profile" }), true);
  assert.equal(history.applyWorkflow([], second, { marker: "second-profile" }), true);
  assert.equal(history.undo(), true);
  const saved = encodeProjectFile(project());
  const decoded = decodeProjectFile(saved);
  const reopened = SceneHistory.fromSnapshot(decoded.snapshot);
  assert.deepEqual(encodeProjectFile(decoded), saved);
  assert.deepEqual(reopened.workflowState(), first);
  assert.equal(reopened.undo(), true);
  assert.deepEqual(reopened.workflowState(), original);
  assert.equal(reopened.redo(), true);
  assert.deepEqual(reopened.workflowState(), first);
  assert.equal(reopened.redo(), true);
  assert.deepEqual(reopened.workflowState(), second);
  assert.deepEqual(reopened.blocks(), [stone]);
  assert.deepEqual(decoded.snapshot.edits, [[], []]);

  const entries = unzipSync(saved);
  const broken = JSON.parse(strFromU8(entries["workflow.json"]));
  broken.workflowEdits[1].state.macro.guides[0].loftProfile.slices[1].yaw = 0;
  entries["workflow.json"] = strToU8(JSON.stringify(broken));
  assert.throws(() => decodeProjectFile(zipSync(entries)), /registry disagrees with planned guide tower/);
});

test("v5 and in-memory replay enforce a cumulative loft history budget", () => {
  const bounds = { width: 32, height: 64, length: 32 };
  const guides = Array.from({ length: 128 }, (_, index): WorkflowGuide => ({
    guideId: `tower-${index}`, name: "Tower", kind: "shell", boxes: [workflowBox(0, 0, 0, 31, 63, 31)],
    loftProfile: { kind: "ellipse", slices: Array.from({ length: 64 }, (_, y) => ({ y, rx: 9, rz: 3 })) },
  }));
  const state = { guides, ownership: [], macro: { front: "-z" as const, storeys: [], guides } };
  // Repeated references simulate untrusted in-memory snapshots without allocating all normalized copies in the test.
  const snapshot = { ...fixture().snapshot, edits: Array.from({ length: 17 }, () => []), revision: 18,
    workflowEdits: Array.from({ length: 17 }, (_, at) => ({ at, state })) };
  assert.throws(() => SceneHistory.fromSnapshot(snapshot), /workflow history: loft profile budget exceeded/);
  assert.throws(() => encodeProjectFile({ ...fixture(), size: bounds, snapshot }), /workflow history: loft profile budget exceeded/);
});

test("v5 validates optional workflow entries and rejects unsafe fields and out-of-plot ownership", () => {
  const { accepted, planned } = workflowFixture();
  const history = new SceneHistory([], [], accepted);
  history.applyWorkflow([], planned, { marker: "plan" });
  const project = { ...fixture(), size: workflowSize, snapshot: history.exportSnapshot() };
  const file = encodeProjectFile(project);
  const entries = unzipSync(file);
  const workflow = JSON.parse(strFromU8(entries["workflow.json"]));
  const noWorkflow = { ...entries };
  delete noWorkflow["workflow.json"];
  const { baseWorkflow, workflowEdits, ...scene } = project.snapshot;
  assert.deepEqual(decodeProjectFile(zipSync(noWorkflow)).snapshot, scene);
  function badWorkflow(value: unknown) {
    return zipSync({ ...entries, "workflow.json": strToU8(JSON.stringify(value)) });
  }
  assert.throws(() => decodeProjectFile(badWorkflow({})), /工作流历史/);
  assert.throws(() => decodeProjectFile(badWorkflow({ ...workflow, run: { apiKey: "secret" } })), /工作流历史/);
  assert.throws(() => decodeProjectFile(badWorkflow({ ...workflow, workflowEdits: [...workflow.workflowEdits, ...workflow.workflowEdits] })), /工作流编辑/);
  const extraField = structuredClone(workflow);
  extraField.baseWorkflow.ownership[0].spans[0].under[0].secret = "private";
  assert.throws(() => decodeProjectFile(badWorkflow(extraField)), /unknown field/);
  const outOfBounds = structuredClone(workflow);
  outOfBounds.baseWorkflow.ownership[0].spans[0].length = workflowSize.width;
  assert.throws(() => decodeProjectFile(badWorkflow(outOfBounds)), /length/);
  assert.throws(() => encodeProjectFile({ ...project, snapshot: { ...project.snapshot, baseWorkflow: outOfBounds.baseWorkflow } }), /length/);
  const oversized = zipSync({ ...entries, "workflow.json": new Uint8Array(32 * 1024 * 1024 + 1) }, { level: 1 });
  assert.throws(() => decodeProjectFile(oversized), /workflow\.json.*大小超出限制/);
});
