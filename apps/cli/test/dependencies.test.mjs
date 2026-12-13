import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

test("Node CLI and compiler worker dependency graph excludes React and Three, including lazy imports", async () => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL("../../../", import.meta.url)),
    entryPoints: ["apps/cli/voxel.mjs", "apps/cli/compile-worker.mjs", "apps/cli/seed-worker.mjs"],
    bundle: true, platform: "node", format: "esm", write: false, metafile: true, outdir: "dist",
    loader: { ".wasm": "file" }, external: ["playwright", "playwright-core"],
  });
  const files = Object.keys(result.metafile.inputs);
  assert.ok(files.some(file => file.endsWith("/agentProgramsV2Compiler.ts")));
  assert.ok(files.some(file => file.endsWith("/workflowInspection.ts")));
  assert.ok(files.some(file => file.endsWith("/render.mjs")), "include Node's on-demand render adapter");
  assert.deepEqual(files.filter(file => /(?:^|\/)(?:three|react|react-dom|apps\/studio\/src)(?:\/|$)/u.test(file)), []);
});
