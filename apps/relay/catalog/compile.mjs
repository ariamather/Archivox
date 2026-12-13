import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { object, validValue } from "../schema.mjs";
import { readJson } from "./read-json.mjs";
import { compileSchema } from "./schema.mjs";

const effects = ["read", "stage", "session", "durable", "external", "transfer"];
const dispatches = ["execute", "workspace", "stage", "workflow", "workflow-step", "workflow-attach"];
const budget = value => Number.isSafeInteger(value) && value > 0;
const workflowAction = ({ exposure }) => exposure.kind === "domain" && exposure.domain === "workflow";
const annotations = (effects, destructive, gateway) => ({
  readOnlyHint: effects.every(effect => effect === "read"),
  destructiveHint: destructive,
  idempotentHint: effects.every(effect => effect !== "external") && !gateway,
  openWorldHint: effects.includes("external") || destructive,
});

function checkPolicy(entry, profiles) {
  const { id, model, result, effect, parallel, variants = [] } = entry;
  assert.ok(budget(entry.inputBudget) && budget(entry.resultBudget), `Invalid budget for ${id}`);
  assert.ok(entry.timeout === undefined || entry.timeout === "long", `Invalid timeout for ${id}`);
  assert.ok(effects.includes(effect) && typeof parallel === "boolean" && (!parallel || effect === "read"), `Invalid execution policy for ${id}`);
  assert.ok(["json", "file", "image", "images"].includes(result.kind), `Invalid result contract for ${id}`);
  if (result.kind === "image" || result.kind === "images") {
    assert.ok(budget(result.count) && result.mimes.length && result.mimes.every(mime => /^image\/(jpeg|png|webp)$/.test(mime)), `Invalid image contract for ${id}`);
    assert.ok(budget(result.modelImageBytes) || budget(profiles.workflow.limits[result.imageLimit]), `Missing model image budget for ${id}`);
  }
  assert.ok(result.metadataLimit === undefined || budget(profiles.relay[result.metadataLimit]), `Invalid metadata budget for ${id}`);
  assert.ok(model.workflow === undefined || workflowAction(entry) || effect === "read" || id === "domain_call",
    `Invalid workflow model membership for ${id}`);
  assert.ok(model.general === undefined && model.workflow === undefined || dispatches.includes(model.dispatch), `Missing model disposition for ${id}`);
  for (const { when, effect, parallel } of variants) {
    assert.ok(effects.includes(effect) && typeof parallel === "boolean" && (!parallel || effect === "read"), `Invalid variant policy for ${id}`);
    assert.ok(variants.filter(item => item.when.field === when.field && item.when.equals === when.equals).length === 1, `Duplicate variant for ${id}`);
    assert.ok(variants.every(item => item.when.field === when.field), `Overlapping variants for ${id}`);
  }
}

function checkExposure(id, entry, inputSchema) {
  const { effect, example, variants = [] } = entry;
  if (id === "domain_call" || id === "edit_receipt") return;
  const sampleEffect = variants.find(({ when }) => example[when.field] === when.equals)?.effect ?? effect;
  assert.equal(Object.hasOwn(example, "opId"), sampleEffect !== "read", `Example must use the operation key policy of ${id}`);
  if (effect === "read" && variants.every(variant => variant.effect === "read")) {
    assert.ok(!Object.hasOwn(inputSchema.properties, "opId"), `Read tool accepts an operation key: ${id}`);
  }
}

function union(schemas) {
  if (schemas.length === 1) return schemas[0];
  const keys = new Set(schemas.flatMap(schema => Object.keys(schema.properties)));
  return { type: "object", properties: Object.fromEntries([...keys].map(key => [key, {}])), additionalProperties: false, oneOf: schemas };
}

function profileNames(entries, core, profile) {
  const available = entries.filter(entry => entry.model[profile] !== undefined);
  return core.filter(name => available.some(({ exposure }) => exposure.name === name));
}

export function compile(source) {
  const { version, definitions, profiles, promptTemplates, domains, core, coreDescriptions = {}, entries } = readJson(source);
  assert.ok(budget(version) && object(definitions) && object(domains) && Array.isArray(entries), "Invalid tool catalog");
  assert.ok(new Set(core).size === core.length && core.length === 13, "Invalid public tools");
  assert.ok(object(coreDescriptions), "coreDescriptions must be an object");
  Object.setPrototypeOf(coreDescriptions, null);
  assert.ok(Object.values(domains).every(description => typeof description === "string" && description.trim()), "Missing domain description");
  const { limits } = profiles.workflow;
  assert.ok(Object.keys(limits).length && Object.values(limits).every(budget), "Invalid workflow limits");
  for (const [name, schema] of Object.entries(definitions)) compileSchema(schema, definitions, `definitions.${name}`);
  const leaves = {};
  const wireGroups = Object.fromEntries(core.map(name => [name, []]));
  for (const entry of entries) {
    const { id, handlerKey, exposure, description, argsSchema, example, ...policy } = entry;
    assert.match(id, /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/);
    assert.equal(handlerKey, id, `Invalid handler for ${id}`);
    assert.ok(!Object.hasOwn(leaves, id), `Duplicate handler ${id}`);
    assert.ok(typeof description === "string" && description.trim(), `Missing description for ${id}`);
    assert.ok(!Object.hasOwn(entry, "resource"), `Catalog resource is retired for ${id}`);
    checkPolicy(entry, profiles);
    const inputSchema = compileSchema(argsSchema, definitions, id);
    assert.ok(inputSchema.type === "object" && inputSchema.additionalProperties === false &&
      validValue(example, inputSchema, workflowAction(entry) || id === "domain_call"), `Unverifiable example for ${id}`);
    checkExposure(id, entry, inputSchema);
    for (const { when, example: variantExample } of entry.variants ?? []) {
      assert.ok(inputSchema.properties[when.field] && validValue(when.equals, inputSchema.properties[when.field]), `Unreachable variant for ${id}`);
      if (variantExample) assert.ok(variantExample[when.field] === when.equals && validValue(variantExample, inputSchema, workflowAction(entry)),
        `Invalid variant example for ${id}`);
    }
    if (exposure.kind === "core") {
      assert.ok(Object.hasOwn(wireGroups, exposure.name), `Unknown core tool for ${id}`);
      wireGroups[exposure.name].push(id);
    } else {
      assert.equal(exposure.kind, "domain");
      assert.ok(Object.hasOwn(domains, exposure.domain) && id === `${exposure.domain}.${exposure.action}`, `Invalid domain exposure for ${id}`);
    }
    const model = { ...policy.model };
    if (model.materialInput) model.materialInput = compileSchema(model.materialInput, definitions, id + ".materialInput");
    leaves[id] = { id, handlerKey, exposure, example, ...policy, model, wire: { name: exposure.name ?? "domain_call", description, inputSchema } };
  }
  for (const [name, description] of Object.entries(coreDescriptions)) {
    assert.ok(Object.hasOwn(wireGroups, name) && wireGroups[name].length > 1, `coreDescriptions requires a registered multi-branch core tool: ${name}`);
    assert.ok(typeof description === "string" && description.trim(), `Invalid core description for ${name}`);
  }
  const tools = core.map(name => {
    const group = wireGroups[name].map(id => leaves[id]);
    assert.ok(group.length, `Missing leaf for ${name}`);
    assert.ok(group.every(item => group.filter(leaf => validValue(item.example, leaf.wire.inputSchema, name === "domain_call")).length === 1),
      `Overlapping public tool branches for ${name}`);
    const description = coreDescriptions[name] ?? group[0].wire.description;
    const destructive = name === "domain_call" || group.some(leaf => leaf.destructive);
    const policies = group.flatMap(leaf => [leaf.effect, ...leaf.variants?.map(variant => variant.effect) ?? []]);
    return { name, description, inputSchema: union(group.map(leaf => leaf.wire.inputSchema)),
      annotations: annotations(policies, destructive, name === "domain_call") };
  });
  assert.ok(Buffer.byteLength(JSON.stringify({ tools })) <= 13_893, "Public tools exceed 13,893 bytes");
  const material = leaves[profiles.materialOnly.leaf];
  assert.ok(material.model.materialInput && budget(material.model.argumentBytes), "Invalid material profile");
  const workflow = entries.filter(workflowAction);
  const viewEntries = workflow.filter(entry => entry.result.binding);
  assert.equal(viewEntries.length, 1, "The workflow host requires one view binding");
  const sourceSha256 = createHash("sha256").update(source).digest("hex");
  return {
    "catalog.runtime.json": { sourceSha256, version, tools, leaves, domains, wireGroups, promptTemplates,
      profiles: { ...profiles, general: { ...profiles.general, tools: profileNames(entries, core, "general") },
        workflow: { ...profiles.workflow, tools: profileNames(entries, core, "workflow") } } },
    "workflow-limits.json": { sourceSha256, limits: { readBytes: limits.readBytes } },
    "workflow-host.json": {
      tools: Object.fromEntries(workflow.map(({ id, effect }) => [id, effect])),
      viewBinding: viewEntries[0].result.binding,
    },
  };
}

function main() {
  const args = process.argv.slice(2);
  assert.ok(args.length === 0 || args.length === 1 && args[0] === "--check", "Usage: compile.mjs [--check]");
  const path = new URL("../catalog.json", import.meta.url);
  const target = new URL("../generated/", import.meta.url);
  const outputs = compile(readFileSync(path, "utf8"));
  const json = value => JSON.stringify(value, null, 2) + "\n";
  if (args[0] === "--check") {
    for (const [name, value] of Object.entries(outputs)) {
      const file = new URL(name, target);
      if (readFileSync(file, "utf8") !== json(value)) throw new Error(`Stale ${name}; run node apps/relay/catalog/compile.mjs`);
    }
  } else {
    mkdirSync(target, { recursive: true });
    for (const [name, value] of Object.entries(outputs)) writeFileSync(new URL(name, target), json(value));
  }
  console.log(`Catalog ${args.length ? "verified" : "compiled"}: ${outputs["catalog.runtime.json"].sourceSha256}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
