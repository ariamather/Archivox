import assert from "node:assert/strict";
import test from "node:test";
import { providerTools } from "../../apps/relay/catalog.mjs";
import { plannedWholeGraph } from "../../packages/core/test/fixtures/workflow-graphs.ts";
import { sandbox } from "../studio/workflow-service-harness.mjs";

test("the built-in provider sends only the active node's frozen instructions and ordered skill bodies", async t => {
  const { page } = await sandbox(t);
  const { prompt, tools, pins } = await page.evaluate(async graph => {
    const { runWorkflowWithProvider } = await import("/src/agentWorkflowProvider.ts");
    const { saveLibrarySkill, saveNodeGuidance } = await import("/src/skills/storage.ts");
    await seed(undefined, false, []);
    const { projectId } = read();
    const skills = await Promise.all(["first", "second"].map(id =>
      saveLibrarySkill({ skillId: id, name: id, description: "", content: "Frozen body " + id }, "user")));
    const pins = skills.toReversed().map(({ skillId, contentHash, name }) => ({ skillId, contentHash, name }));
    let revision = await saveNodeGuidance(projectId, "plan.plot", { additionalInstructions: "Face east.", skills: pins }, 0, "user");
    revision = await saveNodeGuidance(projectId, "build.whole", { additionalInstructions: "Other node private text", skills: [] }, revision, "user");
    await create(graph, { humanApproval: true });
    await saveNodeGuidance(projectId, "plan.plot", { additionalInstructions: "Later private draft", skills: [] }, revision, "user");
    await saveLibrarySkill({ skillId: "first", name: "first", description: "", content: "New library version" }, "user");
    let request;
    const fetch = window.fetch;
    window.fetch = async (url, options) => {
      if (!String(url).endsWith("/chat/completions")) return fetch(url, options);
      request = JSON.parse(options.body);
      return Response.json({ choices: [{ message: { content: "Ready." } }] });
    };
    try {
      await runWorkflowWithProvider({ kind: "byok", baseUrl: "http://127.0.0.1:1234/v1", model: "fixture" }, "Plan",
        { context: read, allowImages: true, call: invoke, read: () => { throw Error("Unexpected tool read"); } },
        new AbortController().signal);
      return { prompt: JSON.parse(request.messages[1].content), tools: request.tools.map(tool => tool.function.name), pins };
    } finally {
      window.fetch = fetch;
    }
  }, plannedWholeGraph());
  assert.equal(prompt.nodeId, "plan.plot");
  assert.equal(prompt.guidance.nodeId, prompt.nodeId);
  assert.equal(prompt.guidance.additionalInstructions, "Face east.");
  assert.deepEqual(prompt.guidance.skills.map(({ skillId, contentHash, name }) => ({ skillId, contentHash, name })), pins);
  assert.deepEqual(prompt.guidance.skills.map(skill => skill.content), ["Frozen body second", "Frozen body first"]);
  assert.doesNotMatch(JSON.stringify(prompt), /Other node private text|Later private draft|New library version|captureReceiptId/);
  assert.deepEqual(tools, [...providerTools("workflow", { allowImages: true }).keys()]);
  assert.equal(prompt.step.action, "step");
  assert.equal(prompt.step.example.name, "domain_call");
});
