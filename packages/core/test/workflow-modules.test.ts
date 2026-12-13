import assert from "node:assert/strict";
import { workflowHumanApproval } from "../src/workflow.ts";
import { moduleApproval, type WorkflowContractContext } from "../src/workflowModules/index.ts";
import test from "node:test";
import { createWorkflowPlot, inspectionRules, workflowModuleRegistry,
  type NodeConfigMap, type NodeInstance, type WorkflowTypeId } from "../src/index.ts";
import { bindWorkflowPalette, workflowCatalogFingerprint } from "../../workflow-kernel/src/workflowPalette.ts";

const registry = workflowModuleRegistry;
const size = { width: 4, height: 4, length: 4 };
const origin = { x: 0, y: 0, z: 0 };
const sha256 = "a".repeat(64);
const node = <K extends WorkflowTypeId>(typeId: K, id: string, config: NodeConfigMap[K]): NodeInstance<K> => ({ id, typeId, config });

test("the closed registry freezes and normalizes config without modifying its caller", () => {
  assert.deepEqual(Object.keys(registry), ["base", "reference", "brief", "palette", "layout", "build", "review"]);
  for (const [typeId, module] of Object.entries(registry)) {
    assert.equal(module.typeId, typeId);
    assert.ok(Object.isFrozen(module));
  }
  const buildRaw = { phase: "whole", materials: "catalog", guideSelector: ["plot"], partPrefix: "wing." };
  const build = registry.build.readConfig(buildRaw);
  buildRaw.guideSelector[0] = "roof";
  assert.deepEqual(build.guideSelector, ["plot"]);
  assert.ok(Object.isFrozen(build.guideSelector));
  const inspection = { rules: { stair_headroom: "warning" } };
  const review = registry.review.readConfig({ lock: "none", shellDiff: "off", inspection });
  inspection.rules.stair_headroom = "off";
  assert.equal(review.inspection.rules?.stair_headroom, "warning");
  assert.equal(review.inspection.rules?.floating_clusters, "error");
  assert.equal(review.inspection.doorSweep, "off");
  assert.ok(Object.isFrozen(review.inspection.rules));
});

test("configuration rejects unsupported fields, modes and malformed lists", () => {
  assert.throws(() => registry.base.readConfig({ source: "shell_lock" }), /source/);
  assert.throws(() => registry.reference.readConfig({ mode: "none" }), /mode/);
  assert.throws(() => registry.brief.readConfig({ optional: true }), /unknown field/);
  assert.throws(() => registry.palette.readConfig(new Date()), /plain object/);
  assert.throws(() => registry.palette.readConfig(Object.defineProperty({}, "extra", { value: 1 })), /unknown field/);
  assert.throws(() => registry.layout.readConfig({ scope: "exterior", guides: "authored", basis: "macro" }), /basis/);
  assert.throws(() => registry.layout.readConfig({ scope: "interior", guides: "plot" }), /guides/);
  const build = { phase: "whole", materials: "catalog" };
  assert.throws(() => registry.build.readConfig({ ...build, engine: "legacy_v1" }), /unknown field/);
  assert.throws(() => registry.build.readConfig({ ...build, guideSelector: ["plot", "plot"] }), /duplicate/);
  assert.throws(() => registry.build.readConfig({ ...build, guideSelector: Array(1) }), /dense array/);
  const review = { lock: "shell", shellDiff: "off" };
  assert.throws(() => registry.review.readConfig(review), /inspection/);
  assert.throws(() => registry.review.readConfig({ ...review, inspection: { rules: { unknown: "error" } } }), /rules/);
  assert.throws(() => registry.review.readConfig({ ...review, inspection: { doorSweep: true } }), /doorSweep/);
});

test("typed configuration rejects accessors while accepting detached null-prototype data", () => {
  const prototypeFree = Object.assign(Object.create(null), { phase: "whole", materials: "catalog", guideSelector: ["plot"] });
  assert.deepEqual(registry.build.readConfig(prototypeFree), { phase: "whole", materials: "catalog", guideSelector: ["plot"] });
  const selector = ["plot"];
  Object.defineProperty(selector, "0", { enumerable: true, get() { throw new Error("read array accessor"); } });
  assert.throws(() => registry.build.readConfig({ ...prototypeFree, guideSelector: selector }),
    { name: "TypeError", message: "build.config.guideSelector[0]: expected a data entry" });
  const inspection = { rules: { get door_clearance() { throw new Error("read config accessor"); } } };
  assert.throws(() => registry.review.readConfig({ lock: "none", shellDiff: "off", inspection }),
    { name: "TypeError", message: "review.config.inspection.rules: expected an enumerable data field" });
});

test("ports, writes, human commands and agent contracts reflect the instance configuration", () => {
  const { base, reference, brief, palette, layout, build, review } = registry;
  assert.deepEqual(base.ports({ source: "imported_shell" }), { inputs: [], outputs: ["SHELL_LOCK"] });
  assert.deepEqual(reference.ports({ mode: "style" }).outputs, ["STYLE_REFERENCE"]);
  assert.deepEqual(reference.commands({ mode: "style" }).humanCommands, []);
  assert.deepEqual(reference.ports({ mode: "strict" }).outputs, ["REFERENCE_PACK"]);
  assert.deepEqual(reference.commands({ mode: "strict" }).humanCommands, ["G0"]);
  assert.deepEqual(brief.ports({}).outputs, ["SEMANTIC_PLAN"]);
  assert.deepEqual(palette.ports({}).inputs, [{ type: "SEMANTIC_PLAN" }]);
  const plot = { scope: "exterior", guides: "plot", gate: "human" } as const;
  assert.deepEqual(layout.ports(plot), { inputs: [], outputs: ["MACRO_GUIDES"] });
  assert.deepEqual(layout.commands(plot).writes, ["guides"]);
  assert.equal(layout.contract({ instanceId: "plan.plot", config: plot }).approve?.requiresHuman, true);
  assert.equal(layout.label(plot), "全幅地块导引");
  const interior = { scope: "interior", guides: "authored" } as const;
  assert.deepEqual(layout.ports({ ...interior, basis: "macro" }).inputs[0], { type: "MACRO_GUIDES", required: true });
  assert.deepEqual(layout.ports({ ...interior, basis: "imported" }).inputs[0], { type: "SHELL_LOCK", required: true });
  const whole = { phase: "whole", materials: "catalog" } as const;
  assert.equal(build.ports(whole).inputs.some(port => port.type === "ROLE_PALETTE"), false);
  assert.deepEqual(build.ports({ phase: "interior", materials: "roles" }).inputs.filter(port => port.required).map(port => port.type),
    ["ROLE_PALETTE", "SHELL_LOCK"]);
  assert.deepEqual(build.ports(whole).inputs, [
    { type: "MACRO_GUIDES" }, { type: "INTERIOR_GUIDES" }, { type: "SHELL_LOCK" }, { type: "STYLE_REFERENCE" }, { type: "INSPECTION_REPORT" },
  ]);
  assert.deepEqual(build.commands(whole).writes, []);
  const contract = build.contract({ instanceId: "build.roof", config: { ...whole, guideSelector: ["roof"], partPrefix: "roof." },
    stalePartIds: ["roof.parapet"] });
  assert.deepEqual(contract.exampleInput, {
    jobs: [{ partId: "parapet", guideId: "roof", code: 'voxel.scope("roof", () => voxel.block(0,0,0,"minecraft:stone"))' }],
  });
  const shell = { lock: "shell", shellDiff: "off", inspection: {} } as const;
  const diff = { lock: "none", shellDiff: "review", inspection: {} } as const;
  assert.deepEqual(review.commands(shell).writes, ["voxels", "shell_lock"]);
  assert.deepEqual(review.ports(shell).outputs, ["INSPECTION_REPORT", "SHELL_LOCK"]);
  assert.deepEqual(review.ports(diff).outputs, ["INSPECTION_REPORT"]);
  for (const action of ["waive", "approveShellDiff", "rejectShellDiff"] as const) {
    assert.ok(review.commands(diff).humanCommands.includes(action));
  }
  assert.equal(review.contract({ instanceId: "review.g2", config: shell, strictReference: true }).approve?.requiresHuman, true);
});

test("modules check dynamic artifact bindings and project detached typed facets", () => {
  const base = { source: "imported_shell", projectId: "hall", baseMarker: "head", baseGeneration: 7, blockCount: 8,
    entityCount: 1, blockDigest: sha256, entityDigest: sha256 } as const;
  const baseNode = node("base", "base.shell", { source: "imported_shell" });
  const baseArtifact = registry.base.validateArtifact({ nodeId: baseNode.id, base }, baseNode.config, { instanceId: baseNode.id });
  assert.deepEqual(registry.base.projectArtifact(baseArtifact, baseNode), { base });
  assert.throws(() => registry.base.validateArtifact({ nodeId: baseNode.id, base: { ...base, blockCount: 0, entityCount: 0 } }, baseNode.config), /base\.blockCount/);
  assert.throws(() => registry.base.validateArtifact({ nodeId: baseNode.id, base: { ...base, entityCount: 9 } }, baseNode.config), /entityCount/);

  const refNode = node("reference", "ref.style", { mode: "style" });
  const ref = { nodeId: refNode.id, scopeId: "root", approved: false, reference: { mode: "style", references: [
    { refId: "front", source: "asset:front", sha256, width: 64, height: 64, facing: "+z" },
  ] } };
  const reference = registry.reference.validateArtifact(ref, refNode.config);
  assert.equal(registry.reference.projectArtifact(reference, refNode).reference?.mode, "style");
  assert.throws(() => registry.reference.validateArtifact(ref, { mode: "strict" }), /reference.mode/);

  const planNode = node("brief", "plan.intent", {});
  const plan = { brief: "Hall", style: "Brick", components: ["wall"], roles: ["@wall"] };
  const brief = registry.brief.validateArtifact({ nodeId: planNode.id, plan }, planNode.config, { instanceId: planNode.id });
  const facet = registry.brief.projectArtifact(brief, planNode);
  facet.plan?.components.push("roof");
  assert.deepEqual(plan.components, ["wall"]);
  assert.throws(() => registry.brief.validateArtifact(brief, planNode.config, { instanceId: "plan.other" }), /nodeId/);
  assert.throws(() => registry.brief.validateArtifact({ ...brief, nodeId: "N1" }, planNode.config), /instance ID/);

  const paletteNode = node("palette", "palette.roles", {});
  const palette = { catalogHash: "catalog", roles: [{ roleId: "@wall", state: "minecraft:stone", writable: true, forms: {} }] };
  const bound = registry.palette.validateArtifact({ nodeId: paletteNode.id, palette }, paletteNode.config);
  assert.deepEqual(registry.palette.projectArtifact(bound, paletteNode), { palette });

  const plotNode = node("layout", "plan.plot", { scope: "exterior", guides: "plot" });
  const macro = createWorkflowPlot(size);
  const plot = registry.layout.validateArtifact({ nodeId: plotNode.id, macro, delivery: { kind: "structure" } }, plotNode.config, { size });
  assert.deepEqual(registry.layout.projectArtifact(plot, plotNode), { macro, delivery: { kind: "structure" } });
  assert.throws(() => registry.layout.validateArtifact({ nodeId: plotNode.id, macro: { ...macro, guides: [] } }, plotNode.config), /macro.guides/);
  const roomNode = node("layout", "plan.rooms", { scope: "interior", guides: "authored", basis: "imported" });
  const interior = { baseMarker: "shell", guides: [], entry: origin, portals: [], clearances: [], mechanicalAxes: [], permits: [] };
  const room = registry.layout.validateArtifact({ nodeId: roomNode.id, interior }, roomNode.config);
  assert.deepEqual(registry.layout.projectArtifact(room, roomNode), { interior });

  const buildNode = node("build", "build.whole", { phase: "whole", materials: "catalog" });
  const candidate = { nodeId: buildNode.id, candidateId: "draft", projectId: "hall", baseMarker: "head", baseGeneration: 7,
    engine: "scoped_v2", changes: [{ ...origin, state: "minecraft:stone" }], ownership: [], affectedPartIds: ["wall"],
    summary: { added: 1, removed: 0, replaced: 0 } };
  const built = registry.build.validateArtifact({ nodeId: buildNode.id, candidate }, buildNode.config, { size });
  assert.deepEqual(registry.build.projectArtifact(built, buildNode), { candidate });
  assert.throws(() => registry.build.validateArtifact({ ...built, candidate: { ...candidate, engine: "legacy_v1" } }, buildNode.config), /engine/);
  const shellConflictDiff = { candidateId: "other", baseMarker: "head", baseGeneration: 7 };
  assert.throws(() => registry.build.validateArtifact({ ...built, candidate: { ...candidate, shellConflictDiff } },
    { phase: "interior", materials: "catalog" }), /candidate and base/);

  const reviewNode = node("review", "review.finish", { lock: "none", shellDiff: "off", inspection: {} });
  const report = { nodeId: reviewNode.id, candidateId: "draft", views: [], coverage: { complete: true, visited: 1 },
    counts: Object.fromEntries(inspectionRules.map(rule => [rule, 0])),
    issues: [{ rule: "floating_clusters", severity: "warning", message: "Floating cell", repairNode: buildNode.id, bounds: { min: origin, max: origin } }] };
  const reviewed = registry.review.validateArtifact({ nodeId: reviewNode.id, report }, reviewNode.config);
  assert.deepEqual(registry.review.projectArtifact(reviewed, reviewNode), { report });
  assert.throws(() => registry.review.validateArtifact({ ...reviewed, report: { ...report, nodeId: "review.other" } }, reviewNode.config), /report.nodeId/);
});

test("layout contracts describe configured guide sources and recommend materials for connected catalog builds", () => {
  const instanceId = "plan.custom";
  const plot = { scope: "exterior", guides: "plot" } as const;
  const authored = { scope: "exterior", guides: "authored" } as const;
  const plotContract = registry.layout.contract({ instanceId, config: plot, catalogBuild: true });
  assert.match(plotContract.hint!, /full current project.*size−1.*Build jobs can use the plot guide/);
  assert.match(plotContract.hint!, /materials\.gradient or materials\.family/);
  assert.deepEqual(plotContract.exampleInput, { macro: { front: "+z", storeys: [] } });

  const authoredContract = registry.layout.contract({ instanceId, config: authored, catalogBuild: false });
  assert.match(authoredContract.hint!, /guideId.*voxel\.scope\(guideId, callback\) for local coordinates within the job's selected guide/);
  assert.doesNotMatch(authoredContract.hint!, /materials\.|full current project/);
  assert.deepEqual(authoredContract.exampleInput, { macro: { front: "+z", guides: [
    { guideId: "hall", name: "Hall", kind: "mass", boxes: [{ min: origin, max: origin }] },
  ], storeys: [] } });

  for (const basis of ["macro", "shell", "imported"] as const) {
    const contract = registry.layout.contract({ instanceId, config: { scope: "interior", guides: "authored", basis }, shellMarker: "locked" });
    assert.match(contract.hint!, /Reuse approved room and circulation guide IDs/);
    if (basis === "imported") {
      assert.match(contract.hint!, /occupied bounds.*empty permits.*Omit baseMarker/);
      assert.deepEqual(contract.exampleInput, {});
    } else {
      assert.deepEqual(contract.exampleInput!.interior, {
        ...(basis === "shell" && { baseMarker: "locked" }),
        guides: [{ guideId: "entry", kind: "opening", name: "Entry", boxes: [{ min: origin, max: origin }] }], entry: origin,
        portals: [{ portalId: "door", from: "entry", to: "outside", position: origin, facing: "+z" }],
        clearances: [], mechanicalAxes: [], permits: [],
      });
      assert.match(contract.hint!, basis === "macro" ? /Leave permits empty/ : /apertureId, hostPartId, boxes, purpose and the matching baseMarker/);
    }
    if (basis !== "shell") assert.doesNotMatch(contract.hint!, /apertureId/);
  }
});

test("palette contracts discover writable states and available forms while binding one state per role", () => {
  const plan = { brief: "Hall", style: "Brick", components: ["wall"], roles: ["@wall", "@roof"] };
  const contract = registry.palette.contract({ instanceId: "palette.local", config: {}, plan, materials: { "@wall": "minecraft:bricks" } });
  assert.match(contract.hint!, /materials\.search.*measured OKLab.*materials\.gradient.*available stairs, slabs or walls.*materials\.family/);
  assert.match(contract.required[0], /exactly one local block-state string for each approved plan role/);
  assert.deepEqual(contract.exampleInput, { bindings: { "@wall": "minecraft:bricks", "@roof": "minecraft:stone" } });
  const standalone = registry.palette.contract({ instanceId: "palette.local", config: {} });
  assert.match(standalone.required[0], /1–64 @role keys and a writable local block-state string for each/);
  assert.deepEqual(standalone.exampleInput, { bindings: { "@wall": "minecraft:stone" } });
  assert.deepEqual(registry.palette.contract({ instanceId: "palette.local", config: {}, planConnected: true }).required, contract.required);
});

test("binding-only roles resolve writable states and exact coverage is mandatory with a brief", async () => {
  const bindings = { "@wall": "minecraft:stone_bricks", "@roof": "minecraft:oak_planks" };
  const standalone = await bindWorkflowPalette({ roles: Object.keys(bindings) }, bindings);
  assert.equal(standalone.catalogHash, await workflowCatalogFingerprint());
  assert.deepEqual(standalone.roles.map(({ roleId, state, writable }) => [roleId, state, writable]), [
    ["@wall", "minecraft:stone_bricks", true], ["@roof", "minecraft:oak_planks", true],
  ]);
  const build = registry.build.contract({ instanceId: "build.typed", config: { phase: "whole", materials: "roles" }, palette: standalone });
  assert.match(JSON.stringify(build.exampleInput), /@wall/);
  const plan = { brief: "Hall", style: "Stone", components: ["wall"], roles: ["@wall", "@roof"] };
  assert.deepEqual(await bindWorkflowPalette(plan, bindings), standalone);
  await assert.rejects(bindWorkflowPalette(plan, { "@wall": bindings["@wall"] }), /@roof/);
  await assert.rejects(bindWorkflowPalette(plan, { ...bindings, "@extra": "minecraft:stone" }), /未声明/);
  await assert.rejects(bindWorkflowPalette({ roles: [] }, {}), /1–64/);
  for (const invalid of ["wall", "@Wall", "@two words", "@" + "a".repeat(49)]) {
    await assert.rejects(bindWorkflowPalette({ roles: [invalid] }, { [invalid]: "minecraft:stone" }), /@role/);
  }
  await assert.rejects(bindWorkflowPalette({ roles: ["@wall"] }, { "@wall": "example:missing" }), /Unknown Minecraft block/);
});

test("review config validates and freezes a detached walkable delivery", () => {
  const shell = { lock: "shell", shellDiff: "off", inspection: {} };
  const delivery = { kind: "walkable", entry: [0, 1, 0], targets: [{ id: "hall", name: "Hall", feet: [2, 1, 0] }] };
  const config = registry.review.readConfig({ ...shell, delivery });
  assert.deepEqual(config.delivery, delivery);
  assert.equal(Object.hasOwn(registry.review.readConfig(shell), "delivery"), false);
  delivery.entry[0] = 3;
  delivery.targets[0].feet[0] = 3;
  assert.deepEqual(config.delivery, { kind: "walkable", entry: [0, 1, 0], targets: [{ id: "hall", name: "Hall", feet: [2, 1, 0] }] });
  assert.ok(config.delivery?.kind === "walkable" && Object.isFrozen(config.delivery.targets[0].feet));
  for (const invalid of [null, { kind: "unknown" }, { kind: "structure", entry: [0, 1, 0] }, { ...delivery, targets: [] }, delivery]) {
    assert.throws(() => registry.review.readConfig({ ...shell, delivery: invalid }), /delivery/);
  }
});

test("a resolved plot permits the short whole-build job example", () => {
  const context = { instanceId: "build.whole", config: { phase: "whole", materials: "catalog" },
    guides: createWorkflowPlot(size).guides, stalePartIds: ["roof", "floor"] } as const;
  const plot = registry.build.contract({ ...context, usesPlot: true });
  assert.deepEqual(plot.optional, ['jobs[].guideId: "plot" (default)']);
  assert.deepEqual(plot.exampleInput, { jobs: ["roof", "floor"].map(partId => ({ partId,
    code: 'voxel.block(0,0,0,"minecraft:stone")' })) });

  const authored = registry.build.contract({ ...context, usesPlot: false });
  assert.equal(authored.optional, undefined);
  assert.ok(authored.required.includes("jobs[].guideId: approved guide ID"));
  assert.deepEqual(authored.exampleInput, { jobs: ["roof", "floor"].map(partId => ({ partId, guideId: "plot",
    code: 'voxel.scope("plot", () => voxel.block(0,0,0,"minecraft:stone"))' })) });
  assert.deepEqual(registry.build.contract(context).exampleInput, authored.exampleInput);
  assert.match(authored.hint!, /workflow\.get\(\{layout:\{nodeId,collection:"guides"\}\}\).*nextOffset as offset/);
  for (const contract of [plot, authored]) {
    assert.match(contract.hint!, /materials\.search.*materials\.gradient.*materials\.family/);
    assert.match(contract.hint!, /program\.capabilities\(\{topic\}\).*curves, shells, surface or circulation.*program\.example\(\{id\}\)/);
    assert.match(contract.hint!, /distinct jobs\[\]\.partId.*lowest to highest priority using voxel\.scope\(target, \{priority\}, callback\).*stalePartIds on their original guides/);
  }
});

test("roles builds reuse the original guide and keep effective and local repair IDs distinct", () => {
  const interior = registry.build.contract({ instanceId: "build.interior", config: { phase: "interior", materials: "roles" },
    stalePartIds: ["stairs"],
    ownership: [{ partId: "stairs", guideId: "hall", engineVersion: "scoped_v2", seed: 0,
      inputHash: sha256, historyMarker: "base", spans: [] }], guides: [
      { guideId: "room", name: "Room", kind: "room", boxes: [{ min: origin, max: origin }] },
      { guideId: "hall", name: "Hall", kind: "room", boxes: [
        { min: { x: 5, y: 2, z: 4 }, max: { x: 5, y: 2, z: 4 } }, { min: origin, max: origin },
      ] },
    ] });
  assert.ok(interior.required.includes("jobs[].guideId: approved guide ID"));
  assert.deepEqual(interior.exampleInput, { jobs: [{ partId: "stairs", guideId: "hall",
    code: 'voxel.scope("hall", () => voxel.block(5,2,4,"minecraft:stone"))' }] });
  assert.match(interior.hint!, /approved @role bindings.*program\.capabilities.*selected room and circulation guides.*clearances/);
  assert.doesNotMatch(interior.hint!, /materials\.(?:search|gradient|family)/);
  const prefixed = registry.build.contract({ instanceId: "build.wing", config: { phase: "interior", materials: "roles", guideSelector: ["room"],
    partPrefix: "wing." }, plan: { brief: "Hall", style: "Brick", components: ["wall"], roles: ["@wall"] }, stalePartIds: ["wing.stairs"] });
  assert.deepEqual(prefixed.stalePartIds, ["wing.stairs"]);
  assert.match(prefixed.hint!, /guideSelector.*prepends "wing\.".*using their prefixed IDs.*local IDs/);
  assert.deepEqual(prefixed.exampleInput, { jobs: [{ partId: "stairs", guideId: "room",
    code: 'voxel.scope("room", () => voxel.block(0,0,0,"@wall"))' }] });
});

test("interior shell guidance follows live review and owned permit authorization", () => {
  type Context = WorkflowContractContext<NodeConfigMap["build"]>;
  const context = { instanceId: "build.interior", config: { phase: "interior", materials: "catalog" } } as const;
  const check = (overrides: Partial<Context>) => registry.build.contract({ ...context, ...overrides }).hint!;
  assert.doesNotMatch(check({ shellMarker: "locked" }), /voxel\.carve|approve the shell difference/);
  assert.match(check({ shellSource: "imported_shell" }), /Preserve the imported shell/);
  assert.doesNotMatch(check({ shellSource: "imported_shell", permittedApertures: true }), /voxel\.carve|approve the shell difference/);
  assert.match(check({ shellSource: "shell_lock", permittedApertures: false }), /Preserve the locked shell/);
  assert.doesNotMatch(check({ shellSource: "shell_lock", permittedApertures: false }), /voxel\.carve/);
  const permitted = check({ shellSource: "shell_lock", permittedApertures: true });
  assert.match(permitted, /voxel\.carve\(apertureId,x,y,z\).*approved permit's boxes on its locked host/);
  assert.doesNotMatch(permitted, /voxel\.carve\(x,y,z\)|approve the shell difference/);
  for (const shellSource of [undefined, "shell_lock", "imported_shell"] as const) {
    assert.match(check({ shellSource, shellReviewId: "review.interior" }),
      /voxel\.carve\(x,y,z\).*review\.interior requires a Studio user to approve the shell difference/);
  }
  assert.doesNotMatch(check({ config: { phase: "exterior", materials: "catalog" }, shellReviewId: "review.interior" }), /voxel\.carve/);
});

test("typed artifacts enforce own envelope fields and exact candidate bindings", () => {
  const candidate = { nodeId: "build.whole", candidateId: "draft", projectId: "hall", baseMarker: "head", baseGeneration: 7,
    engine: "scoped_v2", changes: [], ownership: [], affectedPartIds: [], summary: { added: 0, removed: 0, replaced: 0 } };
  const config = { phase: "whole", materials: "catalog" } as const;
  const envelope = { nodeId: "build.whole", candidate };
  const inherited = Object.assign(Object.create({ nodeId: "build.whole" }), { candidate });
  assert.doesNotThrow(() => registry.build.validateArtifact(envelope, config));
  assert.throws(() => registry.build.validateArtifact({ ...envelope, candidate: { ...candidate, nodeId: "build.other" } }, config),
    { name: "TypeError", message: "candidate.nodeId: does not match the workflow stage" });
  assert.throws(() => registry.build.validateArtifact(inherited, config),
    { name: "TypeError", message: "candidate: expected a plain object" });
  assert.throws(() => registry.build.validateArtifact({ nodeId: "build.whole", get candidate() { throw new Error("read artifact accessor"); } }, config),
    { name: "TypeError", message: "candidate: expected an enumerable data field" });
});
test("automatic approval keeps named gates and consumes only checked layout drafts", () => {
  assert.equal(workflowHumanApproval({}), true);
  assert.equal(workflowHumanApproval({ humanApproval: false }), false);
  assert.throws(() => workflowHumanApproval({ humanApproval: null } as never), /Corrupt workflow run/);
  const config = { scope: "exterior", guides: "plot", gate: "human" } as const;
  const gate = registry.layout.gate!(config);
  assert.equal(moduleApproval(gate, {}), "approve");
  assert.equal(moduleApproval(gate, { humanApproval: false, breakpoint: true }), null);
  assert.equal(moduleApproval(gate, { humanApproval: false, checked: true }), "approve");

  const reference = registry.reference.contract({ instanceId: "ref.photo", config: { mode: "strict" }, humanApproval: false });
  const layout = registry.layout.contract({ instanceId: "plan.macro", config: { scope: "exterior", guides: "authored" },
    strictReference: true, humanApproval: false });
  const reviewConfig = registry.review.readConfig({ lock: "shell", shellDiff: "off", inspection: {} });
  const review = registry.review.contract({ instanceId: "review.g2", config: reviewConfig, strictReference: true, humanApproval: false });
  for (const [contract, operation] of [[reference, "G0"], [layout, "G1"], [review, "G2"]] as const) {
    assert.deepEqual(contract.approve, { required: ["operation=" + operation], requiresHuman: false, exampleInput: { operation } });
  }
  const ordinary = registry.review.contract({ instanceId: "review.finish", config: reviewConfig,
    humanApproval: false, candidateId: "candidate", allowedVerdicts: ["pass", "fail"] });
  assert.deepEqual(ordinary.approve?.exampleInput, { candidateId: "candidate" });
});

test("ordinary review guides the candidate verdict and limits candidate tool advice to capable callers", () => {
  const config = registry.review.readConfig({ lock: "none", shellDiff: "review", inspection: {} });
  const context = { instanceId: "review.finish", config, candidateId: "candidate" };
  const verdicts = ["pass", "fail"] as const;
  const manual = registry.review.contract({ ...context, allowedVerdicts: verdicts });
  const structural = registry.review.contract({ ...context, allowedVerdicts: verdicts, humanApproval: false, candidateSceneTools: true });
  for (const contract of [manual, structural]) {
    assert.deepEqual(contract.exampleInput, {});
    assert.deepEqual(contract.approve?.allowedVerdicts, verdicts);
    assert.match(contract.hint!, /workflow\.view\(\{runId,candidateId,viewId\}\).*current report.*visual verdict/);
    assert.match(contract.hint!, /walkable delivery.*candidate inspection's route assessment/);
  }
  assert.match(manual.hint!, /Only the Studio user can waive findings/);
  assert.doesNotMatch(manual.hint!, /structural acceptance|scene_inspect|materials\.support|scene_render/);
  assert.deepEqual(manual.approve?.exampleInput, { candidateId: "candidate", verdict: "pass" });
  assert.match(structural.hint!, /candidateId alone requests structural acceptance when pass is available/);
  assert.match(structural.hint!, /run\.candidateId.*scene_inspect\(\{candidateId,routes\}\).*scene_render\(\{source:"scene",candidateId,view\}\)/);
  assert.deepEqual(structural.approve?.required, ["candidateId"]);
  assert.deepEqual(structural.approve?.exampleInput, { candidateId: "candidate" });
  assert.deepEqual(structural.approve?.optional, ["verdict: pass|fail for explicit visual approval"]);

  const blocked = registry.review.contract({ ...context, humanApproval: false, allowedVerdicts: ["fail"] });
  assert.deepEqual(blocked.approve?.exampleInput, { candidateId: "candidate", verdict: "fail" });
  assert.equal(registry.review.contract(context).approve, undefined);

  const shellConflictDiff = { candidateId: "candidate", baseMarker: "shell", baseGeneration: 1, diffDigest: sha256,
    shellSource: "imported_shell" as const, cells: [], clusters: [] };
  const pending = registry.review.contract({ ...context, shellConflictDiff });
  assert.deepEqual(pending.shellReview?.operations, ["approveShellDiff", "rejectShellDiff"]);
  assert.equal(pending.shellReview?.requiresHuman, true);
  assert.equal(pending.approve, undefined);
});

test("strict G2 prioritizes current evidence and the published repair route", () => {
  const config = registry.review.readConfig({ lock: "shell", shellDiff: "off", inspection: {} });
  const context = { instanceId: "review.custom", config, strictReference: true, candidateId: "candidate", candidateSceneTools: true,
    allowedVerdicts: ["pass", "fail"] } as const;
  const manual = registry.review.contract(context);
  assert.match(manual.hint!, /workflow\.get\(\{review:\{scopeId:"root"\}\}\).*Check-2 pairs or crops.*operation=evidence.*four current hashes.*independent critic/);
  assert.equal(manual.approve?.requiresHuman, true);
  assert.ok(manual.approve?.required.includes("receipt.hashes"));

  const automatic = registry.review.contract({ ...context, humanApproval: false });
  assert.match(automatic.hint!, /published G2 operation.*structural acceptance.*inspectionRepairs/);
  assert.deepEqual(automatic.approve?.exampleInput, { operation: "G2" });
  for (const contract of [manual, automatic]) {
    assert.doesNotMatch(contract.hint!, /scene_inspect|scene_render|materials\.support|visual verdict|route assessment/);
    assert.equal(contract.approve?.allowedVerdicts, undefined);
    assert.match(contract.rerun?.source ?? "", /ready repair route.*stalePartIds at the paired build/);
  }
});
