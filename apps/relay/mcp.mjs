import { object, tools } from "./tools.mjs";
import { describeDomain, imageResult, promptTemplates, relayLimits, resolveInvocation, workflow } from "./catalog.mjs";
import { imageBytes, matchesResult } from "./image-result.mjs";
import { unavailable } from "./windows.mjs";

const legacyVersions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const modernVersion = "2026-07-28";
const serverInfo = { name: "Archivox", version: "2.0.0" };
const capabilities = { tools: {} };
const instructions = promptTemplates.relay;

function resultError(code, message) {
  return toolResult({ error: { code, message } }, true);
}

function imageContent(value, args, contract, resultBudget, metadataLimit) {
  const { image, images, ...metadata } = object(value) ? value : {};
  const single = contract.kind === "image";
  const payloads = single ? [image] : images;
  const limit = contract.imageLimit ? workflow.limits[contract.imageLimit] : resultBudget;
  if (!Array.isArray(payloads) || payloads.length > contract.count ||
      payloads.some(payload => !imageBytes(payload, contract, limit)) || !matchesResult(contract.binding, args, metadata) ||
      metadataLimit && Buffer.byteLength(JSON.stringify(metadata)) > metadataLimit) {
    return resultError(single ? "invalid_view" : "invalid_images", "The Studio did not return the expected image data and metadata.");
  }
  const pixels = payloads.map(({ mimeType, data }) => ({ type: "image", mimeType, data }));
  const text = { type: "text", text: JSON.stringify(metadata) };
  return { structuredContent: metadata, content: single ? [...pixels, text] : [text, ...pixels] };
}

function toolResult(value, isError = false, leaf, args) {
  if (leaf) {
    const { result, resultBudget } = leaf;
    const metadataLimit = relayLimits[result.metadataLimit];
    const downloadReplay = leaf.effect === "external" && args.download === true && value?.replayed === true &&
      typeof value.downloaded === "boolean" && !value.image && matchesResult(result.binding, args, value);
    if (!isError && imageResult(result) && !downloadReplay) return imageContent(value, args, result, resultBudget, metadataLimit);
    if (metadataLimit && Buffer.byteLength(JSON.stringify(value) ?? "") > metadataLimit) {
      return resultError("workflow_metadata_too_large", "The Studio exceeded the workflow metadata limit.");
    }
  }
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    ...(object(value) ? { structuredContent: value } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

export function createMcp(strategy, windows, { json, readBody, accepting }) {
  function rpc(res, id, result, modern) {
    if (modern) {
      result.resultType = "complete";
      result._meta = { "io.modelcontextprotocol/serverInfo": serverInfo };
    }
    return json(res, 200, { jsonrpc: "2.0", id, result });
  }

  function rpcError(res, status, id, code, message, data) {
    return json(res, status, { jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data ? { data } : {}) } });
  }

  async function readEnvelope(req, res, access) {
    let body;
    try {
      body = await readBody(req, "application/json", relayLimits.inputBytes);
    } catch (error) {
      if (strategy.validateAfterRead?.(access, Date.now()) === false) strategy.challenge(res, true);
      else if (error.status === 400) rpcError(res, 400, null, -32700, "Parse error");
      else throw error;
      return;
    }
    if (strategy.validateAfterRead?.(access, Date.now()) === false) {
      strategy.challenge(res, true);
      return;
    }
    if (!object(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string" ||
        (body.id !== undefined && typeof body.id !== "number" && typeof body.id !== "string")) {
      rpcError(res, 400, null, -32600, "Invalid request");
      return;
    }
    if (body.params !== undefined && !object(body.params)) {
      rpcError(res, 400, body.id, -32600, "Invalid request");
      return;
    }
    return body;
  }

  function validateVersion(headers, { method, params }) {
    const version = headers["mcp-protocol-version"];
    const envelopeVersion = params?._meta?.["io.modelcontextprotocol/protocolVersion"];
    if (version !== undefined && version !== modernVersion && !legacyVersions.includes(version)) return -32022;
    if (version !== modernVersion && envelopeVersion === undefined) return false;
    if (version !== modernVersion || envelopeVersion !== modernVersion || headers["mcp-method"] !== method ||
        (method === "tools/call" && headers["mcp-name"] !== params?.name)) return -32020;
    return true;
  }

  function staticReply({ method, params }, modern) {
    if (method === "initialize" && !modern) {
      const protocolVersion = legacyVersions.includes(params?.protocolVersion) ? params.protocolVersion : legacyVersions[0];
      return { protocolVersion, serverInfo, capabilities, instructions };
    }
    if (method === "server/discover" && modern) {
      return { supportedVersions: [modernVersion], capabilities, instructions, ttlMs: 0, cacheScope: "private" };
    }
    if (method === "ping") return {};
    if (method === "tools/list") return { tools, ...(modern ? { ttlMs: 0, cacheScope: "private" } : {}) };
  }

  async function deliver(res, access, resolved) {
    const { window } = access;
    const now = Date.now();
    if (!window || !strategy.validateWindow(access, now)) return { error: unavailable };
    windows.updateWindow(window, now);
    if (windows.canDispatch(window, now)) return windows.enqueue(window, resolved, res);
    return strategy.replay?.(window, resolved) ?? { error: window.closedAt === undefined ? unavailable :
      { code: "window_closed", message: "The Studio window is closed. Reconnect the current Studio project." } };
  }

  async function dispatchTool(res, { id, params }, modern, access) {
    const resolved = resolveInvocation(params?.name, params?.arguments === undefined ? {} : params.arguments);
    const { name, leaf, args, error } = resolved;
    if (error) {
      const { fieldPath, message } = error.errors[0];
      return rpcError(res, 200, id, -32602, "Invalid Studio tool arguments: " + fieldPath + " " + message, error);
    }
    if (name === "domain_describe") {
      const description = describeDomain(args);
      return rpc(res, id, toolResult(description, Boolean(description.error)), modern);
    }
    if (!accepting()) return json(res, 503, { error: "relay_shutting_down" });
    const answer = await deliver(res, access, resolved);
    if (res.destroyed) return;
    return rpc(res, id, toolResult(answer.error ? { error: answer.error } : answer.result,
      Boolean(answer.error || answer.result?.error), leaf, args), modern);
  }

  return async function mcp(req, res) {
    if (req.headersDistinct.origin) return json(res, 403, { error: "invalid_origin" });
    const access = strategy.beginRequest(req);
    if (!access) return strategy.challenge(res, Boolean(req.headers.authorization));
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    const body = await readEnvelope(req, res, access);
    if (!body) return;
    const { id, method } = body;
    const version = validateVersion(req.headers, body);
    if (version === -32022) return rpcError(res, 400, id, version, "Unsupported protocol version");
    if (version === -32020) return rpcError(res, 400, id, version, "MCP headers do not match the request.");
    if (id === undefined) return res.writeHead(202).end();
    const result = staticReply(body, version);
    if (result) return rpc(res, id, result, version);
    if (method !== "tools/call") return rpcError(res, 200, id, -32601, "Method not found");
    return dispatchTool(res, body, version, access);
  };
}
