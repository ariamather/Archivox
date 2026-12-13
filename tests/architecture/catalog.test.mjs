import { sceneTargets } from "../fixtures/scene-targets.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeDomain, providerTools, resolveInvocation, wireCall } from "../../apps/relay/catalog.mjs";
import runtime from "../../apps/relay/generated/catalog.runtime.json" with { type: "json" };
import retired from "../fixtures/retired-mcp-tools.json" with { type: "json" };
import { compile } from "../../apps/relay/catalog/compile.mjs";
import { compileSchema } from "../../apps/relay/catalog/schema.mjs";
import { tools, validArguments, validValue } from "../../apps/relay/tools.mjs";

const source = readFileSync(new URL("../../apps/relay/catalog.json", import.meta.url), "utf8");
const publicToolCeiling = 13_893;

test("catalog projections match their deterministic generated files", () => {
  for (const [name, value] of Object.entries(compile(source))) {
    const actual = readFileSync(new URL(`../../apps/relay/generated/${name}`, import.meta.url));
    assert.deepEqual(actual, Buffer.from(JSON.stringify(value, null, 2) + "\n"));
    if (name === "workflow-host.json") {
      assert.equal(createHash("sha256").update(actual).digest("hex"), "ecc7c07b99f9e45f9f1af2ae59f0de7e33a14fa0faac2c77d998167ff7508da1");
    }
  }
});

test("a clean catalog compiler invocation reproduces all three release files", t => {
  const relay = new URL("../../apps/relay/", import.meta.url);
  const dir = mkdtempSync(join(tmpdir(), "catalog-build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const input of ["catalog", "catalog.json", "schema.mjs"]) {
    cpSync(new URL(input, relay), join(dir, input), { recursive: true });
  }
  const compiler = join(dir, "catalog", "compile.mjs");
  execFileSync(process.execPath, [compiler]);
  const files = ["catalog.runtime.json", "workflow-host.json", "workflow-limits.json"];
  assert.deepEqual(readdirSync(join(dir, "generated")).sort(), files);
  for (const file of files) {
    assert.deepEqual(readFileSync(join(dir, "generated", file)), readFileSync(new URL("generated/" + file, relay)));
  }
  execFileSync(process.execPath, [compiler, "--check"]);
});

test("the public projection is compact and retired names do not exist in the catalog", () => {
  assert.equal(retired.length, 64);
  assert.doesNotMatch(JSON.stringify(runtime), /\b(?:operationId|windowSessionId|expectedProjectId|expectedRevision|expectedContextRevision)\b/);
  assert.equal(tools.length, 13);
  const serialized = JSON.stringify({ tools });
  const publicBytes = Buffer.byteLength(serialized, "utf8");
  assert.ok(publicBytes <= publicToolCeiling);
  assert.equal(publicBytes, 13_734);
  assert.equal(createHash("sha256").update(serialized).digest("hex"), "18a4175a8354e9e864fba615f10a6621328cbb68516e5ae5cc62fc388e2ffd25");
  assert.equal(Object.keys(runtime.domains).length, 9);
  for (const old of retired) {
    assert.equal(resolveInvocation(old, {}).error.errors[0].fieldPath, "$.name");
    assert.doesNotMatch(JSON.stringify(runtime), new RegExp("\\b" + old + "\\b"));
  }
});

test("scene_render uses an aggregate description and preserves its leaf routes", () => {
  const catalog = JSON.parse(source);
  delete catalog.coreDescriptions;
  const fallback = compile(JSON.stringify(catalog))["catalog.runtime.json"];
  assert.equal(Buffer.byteLength(JSON.stringify({ tools: fallback.tools }), "utf8"), 13_684);
  const description = "direction(direction) | viewport(revision) | scene(revision + previewId? or candidateId). view.camera/pose/lighting. view.section {axis,value} keeps <= value. download:true + opId";
  assert.deepEqual(tools, fallback.tools.map(tool => tool.name === "scene_render" ? { ...tool, description } : tool));
  for (const profile of ["general", "reviewOnly"]) {
    assert.equal(providerTools(profile, { allowImages: true }).get("scene_render").tool.function.description, description);
  }
  assert.deepEqual(runtime.leaves, fallback.leaves);
  const sources = { direction: "scene_direction", scene: "scene_custom", viewport: "scene_viewport" };
  assert.deepEqual(runtime.wireGroups.scene_render, Object.values(sources));
  for (const [source, id] of Object.entries(sources)) {
    const leaf = runtime.leaves[id];
    assert.equal(leaf.wire.description, catalog.entries.find(entry => entry.id === id).description);
    assert.equal(leaf.example.source, source);
    assert.equal(resolveInvocation("scene_render", leaf.example).leaf.id, id);
  }
  assert.equal(tools.find(tool => tool.name === "scene_state").description, runtime.leaves.scene_state.wire.description);
  const setView = describeDomain({ domain: "construction", action: "set_view" });
  const setViewFit = setView.inputSchema.properties.fit;
  assert.equal(setViewFit.type, "boolean");
  assert.match(setViewFit.description, /true.*focus box.*pose.*false or omitted/i);
  const setViewArgs = setView.example.arguments.args;
  assert.ok(validArguments("domain_call", { domain: "construction", action: "set_view", args: { ...setViewArgs, fit: true } }));
  assert.ok(validArguments("domain_call", { domain: "construction", action: "set_view", args: { ...setViewArgs, fit: false } }));
  assert.ok(!validArguments("domain_call", { domain: "construction", action: "set_view", args: { ...setViewArgs, fit: 1 } }));
});

test("scene_render selects each leaf and keeps its effect and profile rules", () => {
  const general = { profile: "general", context: { allowImages: true } };
  const review = { ...general, profile: "reviewOnly" };
  const projected = profile => providerTools(profile, general.context).get("scene_render").tool.function.parameters;
  const generalSchema = projected("general");
  const reviewSchema = projected("reviewOnly");
  for (const [args, leafId, effect, parallel] of [
    [{ source: "direction", direction: "isometric" }, "scene_direction", "read", true],
    [{ source: "scene", revision: 12 }, "scene_custom", "read", true],
    [{ source: "scene", revision: 12, previewId: "candidate", view: { camera: "isometric", section: { axis: "y", value: 7 } } },
      "scene_custom", "read", true],
    [{ source: "viewport", revision: 12 }, "scene_viewport", "read", false],
    [{ source: "scene", revision: 12, download: true, opId: "scene-download" }, "scene_custom", "external", false],
    [{ source: "viewport", revision: 12, download: true, opId: "viewport-download" }, "scene_viewport", "external", false],
  ]) {
    for (const options of [{}, general]) {
      const result = resolveInvocation("scene_render", args, options);
      assert.equal(result.error, undefined);
      assert.deepEqual(result.args, args);
      assert.deepEqual([result.leaf.id, result.leaf.effect, result.leaf.parallel], [leafId, effect, parallel]);
    }
    assert.equal(Boolean(resolveInvocation("scene_render", args, review).error), effect === "external");
    assert.ok(validValue(args, generalSchema));
    assert.equal(validValue(args, reviewSchema), effect === "read");
    for (const options of [{ profile: "general" }, { profile: "workflow", context: general.context },
      { ...general, context: { ...general.context, usedView: true } }]) {
      assert.equal(resolveInvocation("scene_render", args, options).error.errors[0].fieldPath, "$.name");
    }
  }
});

test("scene sections accept closed axis cuts and boxes, and focus accepts only boxes", () => {
  const scene = { source: "scene", revision: 12 };
  const from = { x: 0, y: 0, z: 0 };
  const to = { x: 9, y: 7, z: 9 };
  const box = { from, to };
  const name = "scene_render";
  const schemas = ["general", "reviewOnly"].map(profile =>
    providerTools(profile, { allowImages: true }).get(name).tool.function.parameters);

  for (const section of [...["x", "y", "z"].flatMap(axis => [0, 7].map(value => ({ axis, value }))), box]) {
    const args = { ...scene, view: { camera: "isometric", section, focus: box } };
    const result = resolveInvocation(name, args);
    assert.equal(result.error, undefined);
    assert.equal(result.leaf.id, "scene_custom");
    assert.equal(result.leaf.effect, "read");
    assert.deepEqual(result.args, args);
    for (const schema of schemas) assert.ok(validValue(args, schema));
  }

  const invalidBoxes = [
    { from }, { to }, { ...box, to: [9, 7, 9] }, { ...box, from: [0, 0, 0] },
    { ...box, extra: true }, { ...box, from: { x: 0, y: 0 } }, { ...box, to: { ...to, extra: 1 } },
    { ...box, from: { ...from, x: -1 } }, { ...box, to: { ...to, z: 1.5 } },
  ];
  const cut = { axis: "x", value: 0 };
  for (const section of [
    ...invalidBoxes, null, [from, to], {}, { axis: "w", value: 0 }, { axis: "x" }, { value: 0 },
    { ...cut, value: 1.5 }, { ...cut, value: -1 }, { ...cut, value: Number.MAX_SAFE_INTEGER + 1 },
    { ...cut, extra: true }, { ...cut, ...box },
  ]) {
    const args = { ...scene, view: { section } };
    const result = resolveInvocation(name, args);
    assert.equal(result.leaf.id, "scene_custom");
    assert.deepEqual(result.error.errors.map(({ fieldPath, keyword }) => [fieldPath, keyword]), [["$.view.section", "oneOf"]]);
    assert.deepEqual(result.error.example.view.section, cut);
    assert.ok(validArguments(name, result.error.example));
    for (const schema of schemas) assert.ok(!validValue(args, schema));
  }
  for (const focus of [...invalidBoxes, cut]) {
    const args = { ...scene, view: { focus } };
    assert.ok(!validArguments(name, args));
    for (const schema of schemas) assert.ok(!validValue(args, schema));
  }
});

test("scene_render retains shape guards and edit_preview retains its existing branch selection", () => {
  for (const raw of [
    '{"source":"scene","view":{"constructor":{}}}',
    '{"source":"preview","view":{"constructor":{}}}',
  ]) {
    assert.deepEqual(resolveInvocation("scene_render", JSON.parse(raw)).error.errors, [
      { fieldPath: "$.view.constructor", keyword: "additionalProperties", message: "Remove this property.", expected: false },
    ]);
  }
  const unsafeSection = JSON.parse('{"source":"scene","view":{"section":{"axis":"x","value":0,"__proto__":{}}}}');
  assert.deepEqual(resolveInvocation("scene_render", unsafeSection).error.errors, [
    { fieldPath: "$.view.section.__proto__", keyword: "additionalProperties", message: "Remove this property.", expected: false },
  ]);
  const { edit_material: material, edit_cells: cells } = runtime.leaves;
  for (const leaf of [material, cells]) {
    const result = resolveInvocation("edit_preview", leaf.example);
    assert.equal(result.error, undefined);
    assert.equal(result.leaf.id, leaf.id);
  }
  const { guards, edit } = cells.example;
  const incomplete = resolveInvocation("edit_preview", { guards, edit });
  assert.equal(incomplete.leaf.id, material.id);
  assert.deepEqual(incomplete.error.missingRequired, ["$.opId", "$.edit.fromBlockId", "$.edit.toBlockId"]);
  assert.deepEqual(incomplete.error.example, material.example);
});

test("scene_render reports unavailability before diagnosing a missing or unknown source", () => {
  const unavailable = [{
    fieldPath: "$.name", keyword: "enum", message: "Use an available tool.", expected: "domain_describe",
  }];
  for (const options of [
    { profile: "general" },
    { profile: "general", context: { allowImages: true, usedView: true } },
    { profile: "workflow", context: { allowImages: true } },
  ]) {
    for (const args of [{}, { source: "unknown" }, { source: "preview", previewId: "candidate" }, { source: 1 }, null]) {
      const { error } = resolveInvocation("scene_render", args, options);
      assert.deepEqual(error.errors, unavailable);
      assert.deepEqual(error.missingRequired, []);
      assert.deepEqual(error.unexpectedProperties, []);
    }
  }
});

test("scene_render keeps the review-only restriction alongside download recovery", () => {
  const { error } = resolveInvocation("scene_render", { source: "scene", revision: 12, download: true },
    { profile: "reviewOnly", context: { allowImages: true } });
  assert.deepEqual(error.errors.map(({ fieldPath, keyword }) => [fieldPath, keyword]),
    [["$.opId", "required"], ["$", "not"]]);
  assert.deepEqual(error.missingRequired, ["$.opId"]);
});

test("domain summaries describe actions shared by the profiles that expose them", () => {
  const summaries = options => Object.fromEntries(describeDomain({}, options).items.map(({ domain, description }) => [domain, description]));
  const publicDomains = summaries();
  assert.match(publicDomains.materials, /writable block states.*OKLab gradients.*family forms/);
  assert.match(publicDomains.program, /scoped voxel APIs.*examples.*curves, shells, surface detail and stairs/);
  assert.match(publicDomains.template, /material slots and rotation.*Java 1\.20\.1 Create panels, Create steps and Copycats\+ bytes/);
  for (const domain of ["materials", "program", "template"]) {
    assert.ok(!JSON.stringify(tools).includes(publicDomains[domain]));
  }

  const workflow = { profile: "workflow", context: { allowImages: true } };
  const workflowDomains = summaries(workflow);
  for (const [domain, actions] of [["materials", ["search", "gradient", "family"]], ["program", ["capabilities", "example"]]]) {
    assert.equal(workflowDomains[domain], publicDomains[domain]);
    assert.deepEqual(describeDomain({ domain }, workflow).items.map(({ action }) => action), actions);
    assert.doesNotMatch(workflowDomains[domain], /preview|support|costs/);
  }
  assert.equal(workflowDomains.template, undefined);
  const review = { profile: "reviewOnly", context: { selection: true } };
  assert.equal(summaries(review).template, publicDomains.template);
  assert.deepEqual(describeDomain({ domain: "template" }, review).items.map(({ action }) => action), ["read"]);
  assert.doesNotMatch(publicDomains.template, /edit|stage/);
});

test("project size and compact workflow responses are opt-in leaf arguments", () => {
  const valid = (domain, action, args) => validArguments("domain_call", { domain, action, args });
  const create = describeDomain({ domain: "project", action: "create" }).example.arguments.args;
  const size = { width: 44, height: 24, length: 36 };
  assert.ok(valid("project", "create", { ...create, size }));
  assert.ok(!valid("project", "create", { name: create.name, guards: create.guards, size }));
  for (const invalid of [null, [], { width: 1 }, { ...size, x: 2 }, { ...size, width: 769 },
    { ...size, height: 0 }, { ...size, length: 1.5 }, { ...size, width: "44" }]) {
    assert.ok(!valid("project", "create", { ...create, size: invalid }));
  }
  for (const action of ["get", "step"]) {
    const args = describeDomain({ domain: "workflow", action }).example.arguments.args;
    for (const compact of [true, false]) assert.ok(valid("workflow", action, { ...args, compact }));
    assert.ok(!valid("workflow", action, { ...args, compact: 1 }));
  }
  for (const compact of [true, false]) assert.ok(!valid("workflow", "get", { compact, projectionNodeId: "plan.shell" }));
});

test("resize shares the create size definition and exposes a closed guarded workspace action", () => {
  const catalog = JSON.parse(source);
  const create = catalog.entries.find(entry => entry.id === "project.create");
  const resize = catalog.entries.find(entry => entry.id === "project.resize");
  const size = catalog.definitions.projectSize;
  assert.deepEqual(create.argsSchema.properties.size, { $ref: "#/definitions/projectSize" });
  assert.deepEqual(resize.argsSchema, { type: "object", additionalProperties: false, required: ["size", "opId", "guards"],
    properties: { size: create.argsSchema.properties.size, opId: { $ref: "#/definitions/opId" }, guards: { $ref: "#/definitions/guards" } } });
  assert.deepEqual(size.required, ["width", "height", "length"]);
  assert.equal(size.additionalProperties, false);
  assert.deepEqual(size.properties, Object.fromEntries(size.required.map(axis => [axis, { type: "integer", minimum: 1, maximum: 768 }])));
  assert.equal(create.argsSchema.required.includes("size"), false);
  assert.deepEqual(resize.model, { general: 55, dispatch: "workspace", confirm: true, correctRequired: true, includeProjectId: true });
  assert.deepEqual([resize.group, resize.effect, resize.parallel, resize.result.kind, resize.inputBudget, resize.resultBudget],
    ["project", "durable", false, "json", 131072, 3145728]);
  for (const flag of ["workflow", "projectSwitch", "afterFinish", "destructive"]) assert.equal(Object.hasOwn(resize, flag), false);
  const discovery = describeDomain({ domain: "project", action: "resize" });
  assert.deepEqual(discovery.inputSchema.properties.size, size);
  assert.deepEqual(discovery.inputSchema.properties.guards, catalog.definitions.guards);
  assert.deepEqual(discovery.inputSchema.properties.opId, catalog.definitions.opId);
  assert.match(discovery.description, /retained history.*Size is outside Undo/);
  assert.match(describeDomain({}).items.find(item => item.domain === "project").description, /resize/);
  for (const profile of ["reviewOnly", "materialOnly", "workflow"]) {
    assert.equal(describeDomain({ domain: "project", action: "resize" }, { profile }).error.code, "action_unavailable");
  }
  assert.ok(validArguments("domain_call", discovery.example.arguments));
});

test("every current leaf publishes a valid example on the unified MCP grant", () => {
  assert.equal(Object.hasOwn(runtime.promptTemplates, "relayWorkflow"), false);
  assert.match(runtime.promptTemplates.relay, /workflow\.step.*Human approval/);
  const routes = [
    /Resume any active run.*explicit user graph and strict project policy/,
    /Strict photo: ref\.photo → plan\.brief → palette\.roles → plan\.macro → build\.shell → review\.g2/,
    /Free photo match: explicitly select graph\.template=photo_replica \(ref\.photo in style mode → build\.shell ↔ review\.shell\)/,
    /existing shell: imported_fitout \(base\.shell → build\.interior ↔ review\.interior\)/,
    /walkable delivery or a large multi-zone build: whole_build \(build\.whole ↔ review\.finish\)/,
    /shell_then_interior only when the user requests.*build\.shell ↔ review\.shell → build\.interior ↔ review\.interior.*humanApproval:true/,
    /exterior-only landmark or open aesthetic commission.*standalone direct preview.*needs no workflow\.get/,
  ];
  const creation = describeDomain({ domain: "workflow", action: "create" }).description;
  for (const route of routes) {
    assert.match(runtime.promptTemplates.relay, route);
    assert.match(creation, route);
  }
  const provider = { profile: "workflow" };
  const providerDiscovery = [
    describeDomain({}, provider),
    describeDomain({ domain: "workflow" }, provider),
    describeDomain({ domain: "workflow", action: "step" }, provider),
    describeDomain({ domain: "workflow", action: "view" }, provider),
    providerTools("workflow").get("domain_call")?.tool,
    runtime.promptTemplates.workflow,
  ];
  for (const discovery of providerDiscovery) assert.doesNotMatch(JSON.stringify(discovery), /scene_inspect|scene_render/);
  assert.doesNotMatch(runtime.promptTemplates.studio, /workflow\.(?:create|step|get)|photo_replica|whole_build/);
  for (const leaf of Object.values(runtime.leaves)) {
    assert.equal(Object.hasOwn(leaf, "resource"), false, leaf.id);
    const example = wireCall(leaf, leaf.example);
    const response = resolveInvocation(example.name, example.arguments);
    assert.ok(!response.error, leaf.id + " " + JSON.stringify(response.error));
    if (leaf.id !== "domain_call") assert.equal(response.leaf.id, leaf.id);
    if (leaf.exposure.kind === "domain") {
      const { domain, action } = leaf.exposure;
      const entry = describeDomain({ domain, action });
      assert.deepEqual(entry.example, example);
      assert.deepEqual(entry.inputSchema, leaf.wire.inputSchema);
      assert.equal(validArguments(example.name, example.arguments), true);
    }
  }
  assert.deepEqual([...providerTools("materialOnly", { selection: true }).keys()], ["edit_preview"]);
  assert.equal(providerTools("materialOnly", { selection: false }).size, 0);
});

test("program discovery advertises scoped_v2 topics and examples only at L2", () => {
  const program = action => describeDomain({ domain: "program", action });
  const topics = program("capabilities").inputSchema.properties.topic.enum;
  const ids = program("example").inputSchema.properties.id.enum;
  assert.deepEqual(topics, ["core", "curves", "shells", "surface", "circulation"]);
  assert.deepEqual(ids, ["standalone_plot", "lantern_pavilion", "canton_tower_loft", "switchback_stair",
    "staggered_tower_windows", "mirrored_arcade_ring", "masonry_glyph", "hip_roof_skylight"]);
  const preview = program("preview");
  assert.match(preview.example.arguments.args.code, /^voxel\.scope\("plot",/);
  const { name, arguments: args } = preview.example;
  assert.ok(validArguments(name, { ...args, args: { ...args.args, workflowTarget: { partId: "exterior", guideId: "shell" } } }));
  const toolList = JSON.stringify(tools);
  for (const name of [...ids, "allowOverwriteUnowned", "autoConnect", "workflowTarget", "programGuideBox"]) assert.ok(!toolList.includes(name), name);
  assert.ok(describeDomain({ domain: "materials", action: "search" }).inputSchema.properties.tags.items.enum.includes("classical"));
});

test("catalog compiler rejects ambiguous or invalid metadata", () => {
  const rejects = (change, error) => {
    const catalog = JSON.parse(source);
    change(catalog, catalog.entries[0]);
    assert.throws(() => compile(JSON.stringify(catalog)), error);
  };
  assert.throws(() => compile(source.replace('"version": 2', '"version": 2, "\\u0076ersion": 3')), /Duplicate JSON key version/);
  rejects(c => c.entries.push(c.entries[0]), /Duplicate handler/);
  rejects((c, e) => { e.exposure.name = "missing"; }, /Unknown core tool/);
  rejects((c, e) => { e.handlerKey = "missing"; }, /Invalid handler/);
  rejects((c, e) => { e.resource = "project"; }, /Catalog resource is retired/);
  rejects((c, e) => { e.resultBudget = 0; }, /Invalid budget/);
  rejects((c, e) => { e.argsSchema.dependentRequired = {}; }, /Unknown schema keyword/);
  rejects((c, e) => { e.example = { extra: true }; }, /Unverifiable example/);
  rejects((c, e) => { e.effect = "session"; e.model.workflow = 0; }, /Invalid workflow model membership|Invalid execution policy/);

  rejects((c, e) => { e.variants = [{ when: { field: "bad", equals: true }, effect: "external", parallel: false }]; }, /Unreachable variant/);
  rejects(c => {
    const redstone = c.entries.find(entry => entry.id === "navigation.redstone");
    redstone.variants.push(redstone.variants[0]);
  }, /Duplicate variant/);
  rejects(c => { delete c.entries.find(entry => entry.id === "edit_material").model.materialInput; }, /Invalid material profile/);
  rejects(c => { c.definitions.loop = { $ref: "#/definitions/loop" }; }, /Cyclic schema reference/);
});

test("core description overrides require a nonblank string on a registered multi-branch tool", () => {
  const compileWith = coreDescriptions => compile(JSON.stringify({ ...JSON.parse(source), coreDescriptions }));
  for (const value of [null, [], "scene_render"]) assert.throws(() => compileWith(value), /coreDescriptions must be an object/);
  for (const name of ["scene_state", "missing", "constructor"]) {
    assert.throws(() => compileWith({ [name]: "A tool description." }), /registered multi-branch core tool/);
  }
  for (const value of ["", " \t", 1, null]) {
    assert.throws(() => compileWith({ scene_render: value }), /Invalid core description for scene_render/);
  }
  const description = tools.find(tool => tool.name === "scene_render").description;
  const padding = publicToolCeiling - Buffer.byteLength(JSON.stringify({ tools }), "utf8");
  const limit = compileWith({ scene_render: description + " ".repeat(padding) });
  assert.equal(Buffer.byteLength(JSON.stringify({ tools: limit["catalog.runtime.json"].tools }), "utf8"), publicToolCeiling);
  assert.throws(() => compileWith({ scene_render: description + " ".repeat(padding + 1) }), /Public tools exceed 13,893 bytes/);
});

test("compiled schema handles exclusive branches, open objects and bounded patterns", () => {
  const discriminator = kind => ({ properties: { kind: { const: kind } }, required: ["kind"] });
  const spec = compileSchema({
    type: "object",
    properties: { kind: { type: "string" } },
    required: ["kind"],
    patternProperties: { "^slot_": { $ref: "#/definitions/slot" } },
    additionalProperties: true,
    allOf: [{ anyOf: [discriminator("edit"), discriminator("read")] }],
    oneOf: [discriminator("edit"), discriminator("read")],
    not: { required: ["blocked"] },
  }, { slot: { type: "integer", minimum: 1, maximum: 8 } });
  assert.ok(validValue({ kind: "edit", slot_1: 8, other: true }, spec, true));
  assert.ok(!validValue({ kind: "read", other: true }, spec));
  assert.ok(!validValue({ kind: "read", slot_1: 0 }, spec, true));
  assert.ok(!validValue({ kind: "none" }, spec, true));
  assert.ok(!validValue({ kind: "read", blocked: true }, spec, true));
  assert.ok(!validValue({ kind: "read" }, { ...spec, oneOf: [discriminator("read"), discriminator("read")] }, true));
});

test("public and model scene targets agree on every selector and preserve valid repair arguments", () => {
  const diagnostic = "Supply revision with optional previewId, or candidateId alone.";
  for (const name of ["scene_inspect", "scene_render"]) {
    const targetMessage = name === "scene_inspect" ? "Use {} for the current confirmed scene, or supply revision with optional previewId or candidateId alone." : diagnostic;
    const view = { camera: "top", section: { axis: "y", value: 3 } };
    const framing = name === "scene_render" ? { source: "scene", view } : {};
    const publicSchema = tools.find(tool => tool.name === name).inputSchema;
    for (const profile of ["general", "reviewOnly"]) {
      const context = { allowImages: true };
      const model = providerTools(profile, context).get(name).tool.function.parameters;
      assert.equal(providerTools("workflow", context).has(name), false);
      for (const [target, accepted] of sceneTargets[name]) {
        const args = { ...framing, ...target };
        assert.equal(validValue(args, publicSchema), accepted);
        assert.equal(validValue(args, model), accepted);
        const { error } = resolveInvocation(name, args, { profile, context });
        assert.equal(!error, accepted);
        if (!error) continue;
        assert.ok(validArguments(name, error.example));
        if (framing.view) assert.deepEqual(error.example.view, view);
        if (target.candidateId === "c" || !Object.keys(target).length || target.previewId === "draft")
          assert.equal(error.errors[0].message, targetMessage);
      }
    }
  }
  for (const source of ["direction", "viewport"]) {
    const extra = source === "direction" ? { direction: "front" } : { revision: 7 };
    const { error } = resolveInvocation("scene_render", { source, ...extra, candidateId: "c" });
    assert.equal(error.errors[0].message, diagnostic);
    assert.deepEqual(error.example, { source: "scene", candidateId: "c" });
  }
  const render = { source: "scene", candidateId: "c" };
  const unexpectedRoute = resolveInvocation("scene_render", { ...render, routes: [] }).error;
  assert.deepEqual(unexpectedRoute.errors[0], {
    fieldPath: "$.routes", keyword: "additionalProperties", message: "Remove this property.", expected: false,
  });
  const download = { ...render, download: true, opId: "bound" };
  assert.ok(validArguments("scene_render", download));
  assert.ok(!validArguments("scene_render", { ...render, download: true }));
  assert.ok(!validArguments("scene_render", { ...render, opId: "bound" }));
  const restricted = resolveInvocation("scene_render", download, { profile: "reviewOnly", context: { allowImages: true } });
  assert.deepEqual(restricted.error.errors.map(e => [e.fieldPath, e.keyword]), [["$", "not"]]);
  assert.notEqual(restricted.error.errors[0].message, diagnostic);
  assert.deepEqual(restricted.error.example, render);
});

test("inspect route limits and repairs agree across the public and model schemas", () => {
  const feet = { x: 0, y: 1, z: 0 };
  const route = { name: "Entry", from: feet, to: { ...feet, x: 1 } };
  const target = { revision: 7, previewId: "draft" };
  const publicSchema = tools.find(tool => tool.name === "scene_inspect").inputSchema;
  for (const profile of ["general", "reviewOnly"]) {
    const options = { profile, context: { allowImages: true } };
    const model = providerTools(profile, options.context).get("scene_inspect").tool.function.parameters;
    for (const schema of [publicSchema, model]) {
      assert.ok(validValue({ candidateId: "c", routes: Array(16).fill(route) }, schema));
      assert.ok(!validValue({ routes: [route] }, schema));
    }
    const invalid = [
      [Array(17).fill(route), "$.routes", "maxItems", 16],
      [[{ ...route, name: "" }], "$.routes[0].name", "minLength", 1],
      [[{ ...route, name: "x".repeat(81) }], "$.routes[0].name", "maxLength", 80],
      [[{ ...route, name: 4 }], "$.routes[0].name", "type", "string"],
      [[{ ...route, from: [0, 1, 0] }], "$.routes[0].from", "type", "object"],
      [[{ ...route, to: { ...feet, x: -1 } }], "$.routes[0].to.x", "minimum", 0],
      [[{ ...route, from: { x: 0, z: 0 } }], "$.routes[0].from.y", "required", "y"],
      [[{ ...route, to: { ...feet, z: 0.5 } }], "$.routes[0].to.z", "type", "integer"],
      [[{ ...route, to: { ...feet, extra: 0 } }], "$.routes[0].to.extra", "additionalProperties", false],
      [[{ from: feet, to: feet }], "$.routes[0].name", "required", "name"],
      [["bad"], "$.routes[0]", "type", "object"],
      [{}, "$.routes", "type", "array"],
    ];
    for (const [routes, path, keyword, expected] of invalid) {
      const args = { ...target, routes };
      const { error } = resolveInvocation("scene_inspect", args, options);
      assert.ok(!validValue(args, publicSchema));
      assert.ok(!validValue(args, model));
      const [issue] = error.errors;
      assert.deepEqual([issue.fieldPath, issue.keyword, issue.expected], [path, keyword, expected]);
      assert.match(issue.message, /route|feet|coordinate/i);
      assert.deepEqual(error.example, { ...target, routes: [route] });
      assert.ok(validValue(error.example, model));
    }
  }
});

test("the compact pose has the original closed XYZ wire domain", () => {
  const number = { type: "number", minimum: -9999, maximum: 9999 };
  const xyz = { type: "object", properties: { x: number, y: number, z: number }, required: ["x","y","z"], additionalProperties: false };
  const legacy = { type: "object", properties: { position: xyz, target: xyz }, required: ["position","target"], additionalProperties: false };
  const pose = runtime.leaves.scene_custom.wire.inputSchema.properties.view.properties.pose;
  assert.deepEqual(pose.patternProperties, { "^(position|target)$": xyz });
  const position = { x: -9999, y: 0.5, z: 9999 }, target = { x: 0, y: 2, z: 3 };
  for (const value of [{ position, target }, { target, position: target }, {}, { position }, { target },
    { position, target, other: true }, { position: [], target }, { position: { x: 1, y: 2 }, target },
    { position: { ...position, x: -10000 }, target }, { position, target: { ...target, z: 10000 } },
    { position, target: { ...target, z: "1" } }, { position, target: { ...target, extra: 1 } }]) {
    assert.equal(validValue(value, pose), validValue(value, legacy));
    assert.equal(validArguments("scene_render", { source: "scene", candidateId: "c", view: { pose: value } }), validValue(value, legacy));
  }
});
