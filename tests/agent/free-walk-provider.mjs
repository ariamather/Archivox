import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { clearJobs, graph, plan, repair } from "./free-walk-workshop.mjs";

export const budget = { requests: 20, milliseconds: 240_000 };
const mcpPrefix = "mcp__archivox__";
const call = (name, args = {}) => ({ name, args });

function mcpValue(item) {
  const texts = typeof item.content === "string" ? [item.content] :
    item.content.filter(block => block.type === "text").map(block => block.text);
  for (const text of texts) {
    const start = text.indexOf("{"), end = text.lastIndexOf("}");
    if (start < 0) continue;
    try { return JSON.parse(text.slice(start, end + 1)); } catch { /* Other blocks can carry CLI annotations. */ }
  }
}

function previousResults(messages, claude) {
  if (!claude) return messages.filter(m => m.role === "tool").map(m => ({
    id: m.tool_call_id, value: JSON.parse(m.content),
  }));
  return messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(m => m.type === "tool_result")
    .map(item => ({ id: item.tool_use_id, value: mcpValue(item), isError: item.is_error }));
}

// The fixed provider sees the same messages as a remote model. It never reads the scorer or browser.
function fixtureTurn(body, claude, phase, results) {
  const { messages } = body;
  const start = claude ? undefined : JSON.parse(messages.find(m => m.role === "user").content);
  const latest = results.findLast(r => r.value && Object.hasOwn(r.value, "run"))?.value ?? start?.workflow;
  const state = results.findLast(r => r.value?.projectId && Number.isInteger(r.value.revision))?.value ?? start?.context;
  if (!latest) return call("domain_call", { domain: "workflow", action: "get", args: {  } });
  const run = latest.run;
  const guards = {
    projectId: run?.projectId ?? state?.projectId, revision: latest.revision,
    contextRevision: latest.contextRevision,
  };
  if (!run) return state ? call("domain_call", { domain: "workflow", action: "create", args: { opId: crypto.randomUUID(), guards, graph, humanApproval: true } }) : call("scene_state");
  if (!run.nodes) return call("domain_call", { domain: "workflow", action: "get", args: { compact: false } });
  const node = run.currentInstance;
  const step = (nodeId, action, input = {}) => call("domain_call", { domain: "workflow", action: "step", args: { guards, nodeId, action, input, compact: false, runId: run.runId, expectedRunVersion: run.runVersion, opId: randomUUID() } });
  if (run.nodes["review.finish"].status === "succeeded") return;
  if (node === "plan.plot") return run.nodes["plan.plot"].status === "awaiting_review" ? undefined : step("plan.plot", "execute", plan);
  if (node === "build.whole") return step("build.whole", "execute", { jobs: phase === "cold" ? clearJobs : [repair] });
  if (phase === "cold") return;
  assert.equal(node, "review.finish");
  const report = run.artifacts["review.finish"]?.report;
  if (!report || report.candidateId !== run.artifacts["build.whole"].candidate.candidateId || run.nodes["review.finish"].status !== "awaiting_review") {
    return step("review.finish", "execute");
  }
  if (!report.verdict.eligible) {
    const blocked = report.assessment.targets.find(t => t.status === "blocked");
    return step("review.finish", "rerun", { partIds: blocked.blockingPartIds, feedback: "只移开阻塞阁楼的横梁方格。" });
  }
  const viewed = results.some(r => r.value?.candidateId === report.candidateId && r.value?.viewId);
  if (!viewed) return call("domain_call", { domain: "workflow", action: "view", args: { runId: run.runId, candidateId: report.candidateId, viewId: report.views[0].viewId } });
  return step("review.finish", "approve", { candidateId: report.candidateId, verdict: "pass" });
}

function sendFixture(res, model, tool, claude) {
  const id = "tool_" + randomUUID();
  if (!claude) {
    const message = tool ? { role: "assistant", content: null, tool_calls: [{ id, type: "function",
      function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { role: "assistant", content: "本阶段结束。" };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      choices: [{ finish_reason: tool ? "tool_calls" : "stop", message }], usage: { prompt_tokens: 10, completion_tokens: 1 },
    }));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const event = (type, data) => res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
  event("message_start", { message: { id: "msg_" + randomUUID(), type: "message", role: "assistant", model, content: [],
    stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } });
  event("content_block_start", { index: 0, content_block: tool ?
    { type: "tool_use", id, name: mcpPrefix + tool.name, input: {} } : { type: "text", text: "" } });
  event("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.args) } :
    { type: "text_delta", text: "本阶段结束。" } });
  event("content_block_stop", { index: 0 });
  event("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
  event("message_stop", {});
  res.end();
}

export async function startProvider({ base, stats, fixture, observe, logTool, signal }) {
  const password = randomUUID(), seenErrors = new Set();
  const claude = stats.arm === "claude";
  const path = claude ? "/v1/messages" : "/v1/chat/completions";
  const server = createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, "http://127.0.0.1");
      if (req.headers.origin && req.headers.origin !== base) return res.writeHead(403).end();
      res.setHeader("Access-Control-Allow-Origin", base);
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      if (req.method === "OPTIONS") return res.writeHead(204).end();
      const count = claude && pathname === "/v1/messages/count_tokens";
      if (req.method !== "POST" || pathname !== path && !count) return res.writeHead(404).end();
      const authenticated = req.headers.authorization === "Bearer " + password || (claude && req.headers["x-api-key"] === password);
      if (!authenticated) return res.writeHead(403).end();
      if (!claude && req.headers.origin !== base) return res.writeHead(403).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bytes = Buffer.concat(chunks), body = JSON.parse(bytes);
      assert.equal(body.model, stats.model);
      signal.throwIfAborted();
      if (!count) {
        await observe();
        if (stats.requests >= budget.requests) throw Error("Model request limit reached");
        stats.requests++;
      }
      const results = count ? [] : previousResults(body.messages, claude);
      for (const { id, value, isError } of results) {
        if ((!isError && !value?.error) || seenErrors.has(id)) continue;
        seenErrors.add(id);
        stats.toolErrors.push({ id, error: value?.error?.code ?? "MCP tool error" });
      }
      if (fixture) {
        if (count) return res.writeHead(200, { "Content-Type": "application/json" }).end('{"input_tokens":10}');
        const tool = fixtureTurn(body, claude, stats.phase, results);
        if (tool) assert.ok(body.tools.some(t => (claude ? t.name : t.function.name) === (claude ? mcpPrefix : "") + tool.name));
        if (!claude) {
          if (tool) logTool(tool.name, tool.args);
          stats.tokens.input += 10;
          stats.tokens.output++;
        }
        return sendFixture(res, stats.model, tool, claude);
      }
      const headers = { "Content-Type": "application/json" };
      if (claude) Object.assign(headers, { "x-api-key": process.env.STUDIO_MODEL_KEY, "anthropic-version": "2023-06-01" });
      else headers.Authorization = "Bearer " + process.env.STUDIO_MODEL_KEY;
      const url = "https://api.deepseek.com" + (claude ? "/anthropic" : "") + pathname;
      const reply = await fetch(url, { method: "POST", headers, body: bytes, signal, redirect: "error" });
      if (!reply.ok) stats.errors.push("HTTP " + reply.status);
      res.writeHead(reply.status, { "Content-Type": reply.headers.get("content-type") ?? "application/json" });
      if (claude) return await pipeline(Readable.fromWeb(reply.body), res);
      const payload = await reply.text();
      if (reply.ok) {
        const answer = JSON.parse(payload);
        stats.tokens.input += answer.usage?.prompt_tokens ?? 0;
        stats.tokens.output += answer.usage?.completion_tokens ?? 0;
        for (const c of answer.choices?.[0]?.message?.tool_calls ?? []) {
          try { logTool(c.function.name, JSON.parse(c.function.arguments)); }
          catch { stats.toolErrors.push({ id: c.id, error: "invalid_tool_arguments" }); }
        }
      }
      res.end(payload);
    } catch (error) {
      stats.errors.push(error.message);
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: "http://127.0.0.1:" + server.address().port, password,
    close() { server.closeAllConnections(); server.close(); } };
}
