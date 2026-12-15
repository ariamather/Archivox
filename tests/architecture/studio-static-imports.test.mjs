import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { checkStudioStaticImports } from "../../apps/studio/vite.config.ts";

const require = createRequire(new URL("../../apps/studio/package.json", import.meta.url));
const { build } = await import(pathToFileURL(require.resolve("vite")));

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "studio-static-imports-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const write = (path, value) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
    return file;
  };
  const studio = join(root, "apps/studio");
  const index = write("apps/studio/index.html", '<script type="module" src="/src/main.tsx"></script>');
  const render = write("apps/studio/render.html", '<script type="module" src="/src/headlessRender.ts"></script>');
  write("packages/workflow-kernel/src/workflowGeometry.ts", "export const geometry = 1;");
  write("apps/studio/src/workflowRunState.ts", "export const runState = 1;");
  write("apps/studio/src/workflowStorage.ts", "export const storage = 1;");
  write("apps/studio/src/main.tsx", `
    import { geometry } from "../../../packages/workflow-kernel/src/workflowGeometry";
    import { runState } from "./workflowRunState";
    import { storage } from "./workflowStorage";
    console.log(geometry, runState, storage);
  `);
  write("apps/studio/src/headlessRender.ts", "console.log('render');");
  const bundle = manualChunks => build({
    root: studio, configFile: false, logLevel: "silent",
    plugins: [checkStudioStaticImports()],
    build: { write: false, rollupOptions: { input: { index, render }, output: { manualChunks } } },
  });
  return { write, bundle };
}

test("Vite traces forbidden runtime imports through real resolved modules and allows the lightweight projections", async t => {
  const { write, bundle } = fixture(t);
  write("apps/relay/generated/workflow-host.json", '{"host":1}');
  write("apps/relay/generated/workflow-limits.json", '{"limit":1}');
  write("apps/studio/src/workflowStorage.ts", `
    import { host } from "../../relay/generated/workflow-host.json";
    import { limit } from "../../relay/generated/workflow-limits.json";
    export const storage = host + limit;
  `);
  await bundle();
  for (const path of ["catalog.json", "generated/catalog.runtime.json", "generated/domain-schema.mjs", "schema.mjs"]) {
    write(`apps/relay/${path}`, path.endsWith(".json") ? '{"value":1}' : "export default 1;");
    write("apps/studio/src/headlessRender.ts", `import value from "../../relay/${path}"; console.log(value);`);
    await assert.rejects(bundle(), error => error.message.includes("Unexpected Studio static import") && error.message.includes(path));
  }
  write("apps/studio/src/headlessRender.ts", "console.log('render');");
  write("apps/studio/src/agent/router/dispatch.ts", "export const dispatch = 1;");
  write("apps/studio/src/workflowStorage.ts", 'export { dispatch as storage } from "./agent/router/dispatch";');
  await assert.rejects(bundle(), /Unexpected Studio static import.*workflowStorage\.ts to .*agent\/router\/dispatch\.ts/);
});

test("Vite examines transitive static output chunks for each HTML entry", async t => {
  const { write, bundle } = fixture(t);
  write("apps/studio/src/agent/router/dispatch.ts", "export const dispatch = 1;");
  write("apps/studio/src/shared.ts", "export const value = 2;");
  write("apps/studio/src/entryBridge.ts", "export { value } from './shared'; export const bridge = 3;");
  const useRouter = `
    import { bridge, value } from "./entryBridge";
    console.log(bridge, value);
    import("./agent/router/dispatch").then(module => console.log(module.dispatch));
  `;
  const split = id => {
    if (/\/(shared|agent\/router\/dispatch)\.ts$/.test(id)) return "mixed";
    if (id.endsWith("/entryBridge.ts")) return "bridge";
  };
  write("apps/studio/src/headlessRender.ts", useRouter);
  await bundle();
  await assert.rejects(bundle(split), /render\.html statically loads .*agent\/router\/dispatch\.ts/);
  write("apps/studio/src/headlessRender.ts", "console.log('render');");
  write("apps/studio/src/main.tsx", useRouter + `
    import { geometry } from "../../../packages/workflow-kernel/src/workflowGeometry";
    import { runState } from "./workflowRunState";
    import { storage } from "./workflowStorage";
    console.log(geometry, runState, storage);
  `);
  await assert.rejects(bundle(split), /index\.html statically loads .*agent\/router\/dispatch\.ts/);
});

test("Studio admits the lightweight Relay endpoint and keeps the connection transport and panels lazy", async t => {
  const { write, bundle } = fixture(t);
  const render = "apps/studio/src/headlessRender.ts";
  write("apps/studio/src/agentRelayEndpoint.ts", 'export const value = "/mcp";');
  write(render, 'import { value } from "./agentRelayEndpoint"; console.log(value);');
  await bundle();
  const heavy = ["agentRelay.ts", "agentRelayCalls.ts", "agentRelayDelivery.ts", "agent/useRelayConnection.ts",
    "agent/LocalMcpPanel.tsx", "agent/WebOAuthPanel.tsx"];
  for (const path of heavy) {
    write(`apps/studio/src/${path}`, "export const value = 42;");
    write("apps/studio/src/agentRelayEndpoint.ts", `export { value } from "./${path}";`);
    await assert.rejects(bundle(), error => error.message.includes("Unexpected Studio static import") && error.message.includes(path));
  }
  write("apps/studio/src/agentRelayEndpoint.ts", 'export const value = "/mcp";');
  write(render, `
    import { value } from "./agentRelayEndpoint";
    console.log(value);
    import("./agentRelayCalls.ts").then(module => console.log(module.value));
  `);
  await bundle();
  await assert.rejects(bundle(id => /\/agentRelay(?:Endpoint|Calls)\.ts$/.test(id) ? "mixed" : undefined),
    /render\.html statically loads .*agentRelayCalls\.ts/);
});
