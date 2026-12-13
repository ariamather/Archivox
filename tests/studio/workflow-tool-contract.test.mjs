import assert from "node:assert/strict";
import test from "node:test";
import { tools, validArguments } from "../../apps/relay/tools.mjs";

import { describeDomain } from "../../apps/relay/catalog.mjs";
const catalog = tools;
const projectGuards = { opId: "create", guards: { projectId: "project", revision: 1, contextRevision: 2 } };
const actionArgs = (action, args) => ({ domain: "workflow", action, args });
const step = { ...projectGuards, runId: "run", expectedRunVersion: 3, opId: "step", nodeId: "build.whole", action: "execute" };

test("MCP catalog advertises unique active tools with input schemas and annotations", () => {
  const names = new Set();
  for (const { name, description, inputSchema, annotations } of catalog) {
    assert.match(name, /^(scene|edit|domain)_[a-z_]+$/u);
    assert.ok(!names.has(name), `Duplicate MCP tool ${name}`);
    names.add(name);
    assert.ok(description.trim(), name);
    assert.equal(inputSchema.type, "object", name);
    assert.equal(typeof inputSchema.properties, "object", name);
    for (const key of inputSchema.required ?? []) assert.ok(Object.hasOwn(inputSchema.properties, key), `${name}.${key}`);
    for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"]) {
      assert.equal(typeof annotations[hint], "boolean", `${name}.${hint}`);
    }
    if (annotations.readOnlyHint) assert.equal(annotations.openWorldHint, false, name);
    if (annotations.readOnlyHint) assert.equal(annotations.destructiveHint, false, name);
  }

  assert.equal(names.size, 13);
  const actions = describeDomain({ domain: "workflow" }).items;
  assert.deepEqual(actions.map(action => action.action), ["get", "create", "step", "view", "attach_reference"]);
  assert.deepEqual(actions.map(action => action.effect), ["read", "durable", "durable", "read", "durable"]);
  assert.equal(describeDomain({ domain: "workflow" }, { profile: "general" }).error.code, "action_unavailable");
});

test("MCP workflow schemas enforce semantic IDs across projections, layouts and steps", () => {
  const queries = [
    ["get", id => ({ projectionNodeId: id })],
    ["get", id => ({ protocolPage: { runId: "run", runVersion: 3, fingerprint: "a".repeat(64), offset: 0, projectionNodeId: id } })],
    ["get", id => ({ layout: { nodeId: id, collection: "guides" } })],
    ["step", id => ({ ...step, nodeId: id })],
  ];
  for (const [name, args] of queries) {
    for (const id of ["plan.macro", "build.interior", "r0", "a".repeat(64)]) {
      assert.ok(validArguments("domain_call", actionArgs(name, args(id))), `${name} accepts ${id}`);
    }
    for (const id of ["N1", "N8", "R0", "1build", "build/shell", "a".repeat(65)]) {
      assert.ok(!validArguments("domain_call", actionArgs(name, args(id))), `${name} rejects ${id}`);
    }
  }
});

test("MCP workflow writes enforce guarded current graph and step inputs", () => {
  const create = args => validArguments("domain_call", actionArgs("create", args));
  const execute = args => validArguments("domain_call", actionArgs("step", args));
  assert.ok(create(projectGuards));
  assert.ok(create({ ...projectGuards, graph: { template: "whole_build" } }));
  for (const humanApproval of [true, false]) assert.ok(create({ ...projectGuards, humanApproval }));
  for (const humanApproval of ["true", 0, null]) assert.ok(!create({ ...projectGuards, humanApproval }));
  assert.ok(!create({ ...projectGuards, graph: { template: "whole_build", humanApproval: true } }));
  assert.ok(!create({ ...projectGuards, preset: "whole_build" }));
  assert.ok(!create({ ...projectGuards, graph: { template: "whole_build", instances: [], edges: [] } }));
  for (const key of Object.keys(projectGuards)) {
    const missing = { ...projectGuards };
    delete missing[key];
    assert.ok(!create(missing), key);
    if (key === "guards") for (const field of Object.keys(projectGuards.guards)) {
      const guards = { ...projectGuards.guards };
      delete guards[field];
      assert.ok(!create({ ...projectGuards, guards }), field);
    }
  }
  assert.ok(execute(step));
  for (const key of ["humanApproval", "caller", "approvedBy"]) {
    assert.ok(!execute({ ...step, [key]: true }));
  }
  const { opId, ...missingOp } = step;
  assert.ok(!execute(missingOp));
  assert.ok(!execute({ ...step, input: { operation: "repair", checkId: "check" } }));
  assert.ok(execute({ ...step, action: "rerun", input: { operation: "repair", checkId: "check" } }));
});
