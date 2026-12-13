import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { object } from "./tools.mjs";

const scope = "studio";
export const mcpPath = "/mcp";
const resourceMetadataPath = "/.well-known/oauth-protected-resource";
export const pairingTtl = 5 * 60_000;
const codeTtl = 60_000;
const grantTtl = 4 * 60 * 60_000;
const opaque = () => randomBytes(32).toString("base64url");
const hash = (value) => createHash("sha256").update(value).digest("base64url");
const matchesS256 = (verifier, challenge) => timingSafeEqual(Buffer.from(hash(verifier)), Buffer.from(challenge));
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
const pkceVerifier = /^[A-Za-z0-9._~-]{43,128}$/;
const pkceChallenge = /^[A-Za-z0-9_-]{43}$/;

function localRedirect(value) {
  try {
    const url = new URL(value);
    return ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
      && url.protocol === "http:" && Boolean(url.port) && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

function page(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "same-origin",
  }).end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Archivox 配对</title><style>body{font:16px/1.55 system-ui,sans-serif;background:#eef2eb;color:#1c2a23;margin:0;padding:8vh 1rem}main{max-width:28rem;margin:auto;padding:2rem;background:white;border-radius:12px}h1{font-size:1.45rem}input,button{font:inherit;padding:.5rem .75rem;margin-top:.4rem;border:1px solid #65746a;border-radius:4px}label{display:block}button{background:#244637;color:white;cursor:pointer}.hint{color:#46564a}</style><main><h1>连接 Archivox</h1>${body}</main></html>`);
}

function form(res, txn, error) {
  page(res, error ? 400 : 200, `
    <p>输入工作台显示的配对码，连接当前选中的工程。</p>
    ${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
    <form method="post" action="/authorize">
      <input type="hidden" name="txn" value="${txn}">
      <label for="pairing">配对码</label>
      <input id="pairing" name="pairing" type="text" maxlength="15" autocomplete="off" spellcheck="false" required autofocus>
      <button type="submit">查看工程</button>
    </form>`);
}

function confirmation(res, txn, client, window) {
  page(res, 200, `
    <p><strong>${escapeHtml(client.client_name)}</strong> 请求访问工程 <strong>${escapeHtml(window.projectTitle)}</strong>。</p>
    <p class="hint">客户端可以查看本机工程列表、在工程间切换，并读取当前工程的方块、视图、部件及已提交的请求、图片和标记。它能创建、重命名和编辑工程，永久删除前由你确认。已锁定的施工范围约束方块改动。你手动切换工程或断开连接会结束此次授权。</p>
    <p class="hint">客户端也可推进此工程的建筑工作流并查看候选截图。人工断点仍由你批准。</p>
    <form method="post" action="/authorize">
      <input type="hidden" name="txn" value="${txn}">
      <button type="submit" name="confirm" value="yes">授权并返回客户端</button>
      <button type="submit" name="confirm" value="no">取消</button>
    </form>`);
}

export function createOAuth(base, { findPairing, isLive, json }) {
  const canonicalResource = base + mcpPath;
  const resourceDiscoveryPath = resourceMetadataPath + mcpPath;
  const clients = new Map();
  const transactions = new Map();
  const codes = new Map();
  const tokens = new Map();
  const resourceMetadata = {
    resource: canonicalResource, authorization_servers: [base], bearer_methods_supported: ["header"], scopes_supported: [scope],
  };
  const metadata = {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [scope],
    client_id_metadata_document_supported: false,
    authorization_response_iss_parameter_supported: true,
  };

  function cleanup(now) {
    for (const map of [clients, transactions, codes]) {
      for (const [id, item] of map) if (item.expiresAt <= now) map.delete(id);
    }
    for (const [digest, value] of tokens) if (!validGrant(value, now)) tokens.delete(digest);
  }

  function validGrant(grant, now) {
    if (!grant || grant.resource !== canonicalResource || grant.expiresAt <= now) return false;
    const { window } = grant;
    return window.authMode !== "direct" ||
      (window.closedAt === undefined && (window.grantExpiresAt !== undefined || isLive(window, now)));
  }

  function grant(req) {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? "");
    if (!match) return;
    const value = tokens.get(hash(match[1]));
    if (validGrant(value, Date.now())) return value;
  }

  function issue(window, now) {
    const accessToken = opaque();
    const expiresAt = now + grantTtl;
    tokens.set(hash(accessToken), { window, expiresAt, resource: canonicalResource });
    return { accessToken, expiresAt };
  }

  function register(res, body) {
    if (clients.size >= 128) return json(res, 429, { error: "temporarily_unavailable" });
    const redirects = body?.redirect_uris;
    if (!Array.isArray(redirects) || redirects.length < 1 || redirects.length > 8
        || !redirects.every((uri) => typeof uri === "string" && uri.length <= 500 && localRedirect(uri))) {
      return json(res, 400, { error: "invalid_redirect_uri" });
    }
    if (body.token_endpoint_auth_method && body.token_endpoint_auth_method !== "none") {
      return json(res, 400, { error: "invalid_client_metadata", error_description: "Use a public client with PKCE S256." });
    }
    const client = {
      client_id: opaque(),
      client_name: typeof body.client_name === "string" ? body.client_name.slice(0, 120) : "MCP Client",
      redirect_uris: redirects,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "native",
    };
    clients.set(client.client_id, { ...client, expiresAt: Date.now() + 24 * 60 * 60_000 });
    return json(res, 201, client);
  }

  function start(res, params) {
    const clientId = params.get("client_id");
    const client = clients.get(clientId);
    const redirect = params.get("redirect_uri");
    const challenge = params.get("code_challenge");
    const state = params.get("state") ?? "";
    const [resource, duplicate] = params.getAll("resource");
    if (!client || !client.redirect_uris.includes(redirect) || params.get("response_type") !== "code"
        || params.get("code_challenge_method") !== "S256" || !pkceChallenge.test(challenge ?? "")
        || state.length > 1024 || resource !== canonicalResource || duplicate !== undefined
        || (params.has("scope") && params.get("scope") !== scope)) {
      return page(res, 400, "<p>客户端授权请求无效。请从客户端重新发起配对。</p>");
    }
    if (transactions.size >= 128) return page(res, 429, "<p>配对请求过多。请稍后重试。</p>");
    const txn = opaque();
    transactions.set(txn, { clientId, client, redirect, challenge, state, resource, expiresAt: Date.now() + pairingTtl, attempts: 0 });
    form(res, txn);
  }

  function approve(res, params) {
    const txn = params.get("txn");
    const transaction = transactions.get(txn);
    if (!transaction || transaction.expiresAt <= Date.now()) {
      return page(res, 400, "<p>配对请求已过期。请从客户端重新发起配对。</p>");
    }
    if (!params.has("confirm")) {
      transaction.attempts++;
      if (transaction.attempts > 5) {
        transactions.delete(txn);
        return page(res, 429, "<p>尝试次数已用完。请从客户端重新发起配对。</p>");
      }
      const pairing = (params.get("pairing") ?? "").trim().toUpperCase().replaceAll("-", "");
      transaction.window = findPairing(pairing);
      if (!transaction.window) return form(res, txn, "配对码无效、已使用或已过期。");
      return confirmation(res, txn, transaction.client, transaction.window);
    }
    const { window } = transaction;
    if (!window || !isLive(window) || window.pairUsed || window.pairExpiresAt <= Date.now()) {
      transactions.delete(txn);
      return page(res, 400, "<p>工作台已断开连接，或配对码已使用。请重新配对。</p>");
    }
    const callback = new URL(transaction.redirect);
    callback.searchParams.set("iss", base);
    if (transaction.state) callback.searchParams.set("state", transaction.state);
    transactions.delete(txn);
    if (params.get("confirm") === "yes") {
      const code = opaque();
      window.pairUsed = true;
      codes.set(hash(code), { ...transaction, expiresAt: Date.now() + codeTtl });
      callback.searchParams.set("code", code);
    } else {
      callback.searchParams.set("error", "access_denied");
    }
    return res.writeHead(303, { Location: callback, "Referrer-Policy": "no-referrer" }).end();
  }

  function exchange(res, params) {
    if (params.get("grant_type") !== "authorization_code") {
      return json(res, 400, { error: "unsupported_grant_type" });
    }
    const key = hash(params.get("code") ?? "");
    const code = codes.get(key);
    const verifier = params.get("code_verifier") ?? "";
    const [resource, duplicate] = params.getAll("resource");
    if (!code || code.expiresAt <= Date.now() || code.clientId !== params.get("client_id")
        || code.redirect !== params.get("redirect_uri") || !pkceVerifier.test(verifier)
        || !matchesS256(verifier, code.challenge) || !isLive(code.window)
        || resource !== canonicalResource || resource !== code.resource || duplicate !== undefined) {
      return json(res, 400, { error: "invalid_grant" });
    }
    codes.delete(key);
    const { accessToken, expiresAt } = issue(code.window, Date.now());
    code.window.grantExpiresAt = expiresAt;
    code.window.wakePoll?.();
    return json(res, 200, { access_token: accessToken, token_type: "Bearer", expires_in: grantTtl / 1000, scope });
  }

  return {
    cleanup, grant, validGrant,
    issueDirect(window, now) {
      return { authMode: "direct", ...issue(window, now), claimBy: window.pairExpiresAt };
    },
    challenge(res, rejected) {
      return json(res, 401, { error: rejected ? "invalid_token" : "unauthorized" }, {
        "WWW-Authenticate": `Bearer resource_metadata="${base}${resourceDiscoveryPath}", scope="${scope}"${rejected ? ', error="invalid_token"' : ""}`,
      });
    },
    async route(req, res, url, readBody) {
      const { pathname, searchParams } = url;
      if (req.method === "GET" && [resourceMetadataPath, resourceDiscoveryPath].includes(req.url)) {
        return json(res, 200, resourceMetadata);
      }
      if (req.method === "GET" && ["/.well-known/oauth-authorization-server", "/.well-known/openid-configuration"].includes(pathname)) return json(res, 200, metadata);
      if (req.method === "POST" && pathname === "/register") {
        const body = await readBody(req, "application/json");
        return register(res, object(body) ? body : {});
      }
      if (pathname === "/authorize") {
        if (req.method === "GET") return start(res, searchParams);
        if (req.method === "POST") return approve(res, await readBody(req, "application/x-www-form-urlencoded"));
      }
      if (req.method === "POST" && pathname === "/token") return exchange(res, await readBody(req, "application/x-www-form-urlencoded"));
      return false;
    },
  };
}
