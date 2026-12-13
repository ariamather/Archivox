import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { bindProviderProposal, providerTools, resolveInvocation, resolveTool, toolLeaf, validModelArguments, wireCall } from "../../apps/relay/catalog.mjs";
import { requestProviderProposal } from "../../apps/studio/src/agentProvider.ts";
import fixture from "../fixtures/provider-catalog.json" with { type: "json" };

test("shared provider projections and resolved input policies", () => {
  for (const row of fixture.projections) {
    const offered = providerTools(row.profile, row);
    if (row.only) assert.deepEqual([...offered.keys()], row.only, row.profile);
    for (const [ids, visible] of [[row.includes ?? [], true], [row.excludes ?? [], false]]) {
      for (const id of ids) {
        const leaf = toolLeaf(id);
        const args = id === "navigation.redstone" && row.profile === "reviewOnly" ? { action: "status" } : leaf.example;
        const request = wireCall(leaf, args);
        const result = resolveInvocation(request.name, request.arguments, { profile: row.profile, context: row });
        assert.equal(!result.error, visible, row.profile + ": " + id);
      }
    }
  }
  for (const row of fixture.calls) {
    const offered = providerTools(row.profile, row).get(row.name);
    const leaf = resolveTool(toolLeaf(row.leaf), row.name === "domain_call" ? row.args.args : row.args);
    const context = [row.name, row.profile, JSON.stringify(row.args)].join(" ");
    assert.equal(leaf.effect, row.effect, context);
    assert.equal(leaf.parallel, row.parallel, context);
    if (row.dispatch !== undefined) assert.equal(leaf.model.dispatch, row.dispatch, context);
    assert.equal(Boolean(offered && validModelArguments(offered, row.args)), row.valid, context);
    if (row.confirm !== undefined) {
      assert.equal(Boolean(leaf.model.confirm), row.confirm, context);
      if (row.confirm) assert.equal(leaf.model.dispatch, "workspace", context);
    }
  }
});

test("general and workflow providers accept the circulation topic and switchback example", () => {
  for (const profile of ["general", "workflow"]) {
    const offered = providerTools(profile).get("domain_call");
    const accepts = (action, args) => validModelArguments(offered, { domain: "program", action, args });
    assert.equal(accepts("capabilities", { topic: "circulation" }), true);
    assert.equal(accepts("capabilities", { topics: ["circulation", "core", "curves", "shells"] }), true);
    assert.equal(accepts("capabilities", { topics: ["circulation", "core", "curves", "shells", "surface"] }), false);
    assert.equal(accepts("example", { id: "switchback_stair" }), true);
    assert.equal(accepts("example", { id: "spiral_stair" }), false);
  }
});

test("trusted preview binding is applied after projected arguments are validated", () => {
  const args = { fromBlockId: "minecraft:stone", toBlockId: "minecraft:oak_planks" };
  const binding = { opId: "stage1", guards: { projectId: "scene", revision: 2, contextRevision: 1, selectionRevision: 3 } };
  assert.deepEqual(bindProviderProposal(args, binding),
    { name: "edit_preview", arguments: { ...binding, edit: { kind: "material", ...args } } });
  assert.equal(bindProviderProposal({ ...args, opId: "stage1" }, binding), undefined);
  assert.equal(bindProviderProposal({ ...args, guards: binding.guards }, binding), undefined);
  assert.equal(bindProviderProposal({ ...args, kind: "cells" }, binding), undefined);
});

const materialIdLengths = [160, 161, 256, 257];
const materialId = (length, prefix = "fixture:rock/") => prefix + "a".repeat(length - prefix.length);

test("material provider projection validates each ID through 256 characters", () => {
  const offered = providerTools("materialOnly", { selection: true }).get("edit_preview");
  const { fromBlockId, toBlockId } = toolLeaf("edit_material").example.edit;
  const ids = { fromBlockId, toBlockId };
  for (const field of Object.keys(ids)) {
    for (const length of materialIdLengths) {
      assert.equal(validModelArguments(offered, { ...ids, [field]: materialId(length) }), length <= 256, `${field} at ${length}`);
    }
  }
});

test("the full edit_preview wire validates each material ID through 256 characters", () => {
  const example = toolLeaf("edit_material").example;
  for (const field of ["fromBlockId", "toBlockId"]) {
    for (const length of materialIdLengths) {
      const args = { ...example, edit: { ...example.edit, [field]: materialId(length) } };
      const result = resolveInvocation("edit_preview", args);
      assert.equal(!result.error, length <= 256, `${field} at ${length}`);
      assert.equal(result.leaf.id, "edit_material");
    }
  }
});

async function mockModel(t, reply) {
  const traffic = [];
  const server = createServer(async (request, response) => {
    assert.equal(request.url, "/v1/chat/completions");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    traffic.push(body);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ choices: [{ message: reply(body, traffic.length) }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { config: { kind: "byok", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, model: "fixture" }, traffic };
}

const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
const empty = { blockCount: 0, materials: [] };

test("HTTP material proposals accept long IDs with a compact outgoing selection", async t => {
  const materials = [materialId(160), ...Array.from({ length: 64 }, (_, i) => `fixture:block_${i}`)]
    .map((blockId, i) => ({ blockId, count: 65 - i }));
  const selected = [{ blockId: materialId(161), count: 66 }, ...materials];
  const selection = { blockCount: selected.reduce((total, { count }) => total + count, 0), materials: selected };
  for (const length of materialIdLengths) {
    await t.test(`${length}-character IDs`, async t => {
      const ids = { fromBlockId: materialId(length), toBlockId: materialId(length, "fixture:brick/") };
      const { config, traffic } = await mockModel(t, () => ({ tool_calls: [call("swap", "edit_preview", ids)] }));
      const proposal = requestProviderProposal(config, "Replace the material", selection, AbortSignal.timeout(3000));
      if (length <= 256) {
        assert.deepEqual(await proposal, { kind: "replace-material", ...ids });
        assert.equal(traffic.length, 1);
      } else {
        await assert.rejects(proposal, /工作台协议/);
      }
      assert.deepEqual(JSON.parse(traffic[0].messages[1].content).selection,
        { blockCount: selection.blockCount, materials: materials.slice(0, 64) });
    });
  }
});

test("HTTP review correction rejects downloading a render and never invokes Studio", async t => {
  const download = fixture.calls.find(row => row.profile === "reviewOnly" && row.leaf === "scene_custom");
  const { config, traffic } = await mockModel(t, (_body, turn) => turn === 1
    ? { tool_calls: [call("try-download", download.name, download.args)] } : { content: "review complete" });
  const answer = await requestProviderProposal(config, "Review the house", empty, AbortSignal.timeout(3000), {
    allowBuildingView: true, reviewOnly: true, read: () => assert.fail("the invalid variant reached Studio"),
  });
  assert.deepEqual(answer, { kind: "message", message: "review complete" });
  assert.equal(traffic.length, 2);
  assert.equal(JSON.parse(traffic[1].messages.at(-1).content).error.code, "schema");
  const functionSpec = traffic[0].tools.find(tool => tool.function.name === download.name).function;
  assert.deepEqual(functionSpec.parameters.oneOf.find(schema => schema.properties.source.const === "scene").allOf.at(-1), { not: { properties: { download: { const: true } }, required: ["download"] } });
});

test("HTTP mixed request photos are ordered, bound to their tool ID and replay only once", async t => {
  const read = call("photo-id", "domain_call", { domain: "inbox", action: "images", args: { requestId: "r1" } });
  const { config, traffic } = await mockModel(t, () => ({ tool_calls: [read] }));
  let calls = 0;
  const images = Object.entries(fixture.pixelPayloads).map(([format, data]) => ({ mimeType: "image/" + format, data }));
  await assert.rejects(requestProviderProposal(config, "Read the references", empty, AbortSignal.timeout(3000), {
    allowBuildingView: true, read: (name, args) => {
      calls++;
      assert.equal(name, read.function.name);
      assert.deepEqual(args, { domain: "inbox", action: "images", args: { requestId: "r1" } });
      return { requestId: "r1", images };
    },
  }), /工作台协议/);
  assert.equal(calls, 1);
  assert.equal(traffic.length, 2);
  const [, , assistant, result, ...pictures] = traffic[1].messages;
  assert.deepEqual(assistant.tool_calls, [read]);
  assert.equal(result.tool_call_id, read.id);
  assert.deepEqual(JSON.parse(result.content), { requestId: "r1", imagesFollow: 3 });
  assert.deepEqual(pictures.map(message => message.content), images.map(({ mimeType, data }) => [
    { type: "text", text: "Image for tool call photo-id" },
    { type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } },
  ]));
});
