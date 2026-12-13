import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRelay } from "../../apps/relay/server.mjs";
import { readStudioBuild, webOrigin } from "../../apps/web/server.mjs";

test("hosted workbench serves its build and uses its configured origin for MCP discovery and pairing", async t => {
  const build = await mkdtemp(join(tmpdir(), "voxel-web-"));
  t.after(() => rm(build, { recursive: true, force: true }));
  await Promise.all([mkdir(join(build,"assets")), mkdir(join(build,"licenses")), writeFile(join(build,"index.html"),"<html><head></head><body></body></html>")]);
  await writeFile(join(build, "assets", "main-x.js"), "export {}");
  await writeFile(join(build, "archivox.svg"), "<svg/>");
  const publicOrigin = webOrigin("https://studio.example/");
  const relay = createRelay({ port: 0, publicOrigin, serveUi: await readStudioBuild(build) });
  relay.listen();
  await once(relay.server, "listening");
  t.after(() => relay.server.close());
  function get(path, method = "GET", headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port: relay.server.address().port, method, path,
        headers: { host: "studio.example", ...headers } }, res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const index = await get("/");
  assert.equal((await get("/archivox.svg")).body, "<svg/>");
  assert.match(index.body, /name="voxel-relay" content="same-origin"/);
  assert.equal(index.headers["cache-control"], "no-cache");
  assert.equal((await get("/assets/main-x.js")).body, "export {}");
  assert.equal((await get("/assets/main-x.js","HEAD")).body, "");
  assert.equal((await get("/private-project.voxelproj")).status, 404);
  assert.equal((await get("/", "GET", {host:"unconfigured.example"})).status, 403);
  const metadata = JSON.parse((await get("/.well-known/oauth-authorization-server")).body);
  assert.equal(metadata.issuer, publicOrigin);
  assert.equal(metadata.token_endpoint, publicOrigin + "/token");
  const discovery = "/.well-known/oauth-protected-resource";
  const challenge = await get("/mcp", "POST");
  assert.equal(challenge.status, 401);
  assert.equal(challenge.headers["www-authenticate"], `Bearer resource_metadata="${publicOrigin}${discovery}/mcp", scope="studio"`);
  const resource = JSON.parse((await get(discovery)).body);
  assert.deepEqual(resource, JSON.parse((await get(discovery + "/mcp")).body));
  assert.equal(resource.resource, publicOrigin + "/mcp");
  assert.deepEqual(resource.authorization_servers, [publicOrigin]);
  assert.equal((await get(discovery + "/mcp/workflow")).status, 404);
  assert.equal((await get("/mcp/workflow", "POST")).status, 404);
  assert.equal((await get("/studio/connect","OPTIONS",{origin:publicOrigin})).status, 204);
  assert.equal((await get("/studio/connect","OPTIONS",{origin:"http://127.0.0.1:5173"})).status, 403);
  assert.throws(() => webOrigin("http://studio.example"));
  assert.throws(() => webOrigin("https://studio.example/editor"));
});
