import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../../scripts/check-workflow-modularity.mjs", import.meta.url));

test("production workflow contracts use semantic instances and respect module boundaries", () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  execFileSync(process.execPath, [script], { cwd: root });
});

test("only the compact DTO may declare the current-node object", t => {
  const cwd = mkdtempSync(join(tmpdir(), "compact-workflow-contract-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const dto = "apps/studio/src/workflowCompactDto.ts";
  const target = join(cwd, dto);
  mkdirSync(dirname(target), { recursive: true });
  const source = readFileSync(new URL("../../" + dto, import.meta.url), "utf8");
  const check = () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  writeFileSync(target, source);
  assert.equal(check().status, 0);
  for (const legacy of [
    source.replace(/(?<=currentNode: ).+?(?=,\n)/u, '"ref.photo"'),
    source + "\nconst legacy = run => run.currentNode;",
    'type LegacyCursor = { currentNode: string };',
  ]) {
    writeFileSync(target, legacy);
    const result = check();
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(dto + ": Retired workflow contract currentNode"));
  }
  writeFileSync(target, source);
  const other = "apps/studio/src/workflowService.ts";
  writeFileSync(join(cwd, other), source);
  const result = check();
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(other + ": Retired workflow contract currentNode"));
});

test("retirement gate rejects obsolete modules, wiring, catalog leaves and guest examples", t => {
  const cwd = mkdtempSync(join(tmpdir(), "construction-contracts-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  function write(path, contents) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
  }
  const check = () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  write("apps/relay/catalog.json", JSON.stringify({ entries: [{ id: "materials.search", example: { style: "classical" } }] }));
  write("apps/client.ts", 'const source = ["GMV1", "/v1/models", "classical"];');
  assert.equal(check().status, 0);
  const invalid = {
    "packages/workflow-kernel/src/agentProgramsCompiler.ts": "",
    "packages/workflow-kernel/package.json": '{"exports":{"./agentProgramsGeometry":"./geometry.ts"}}',
    "apps/studio/src/programExamples.ts": 'const examples = { erebor: {} };',
    "apps/studio/src/programCapabilities.ts": 'const topics = ["core","classic"];',
    "apps/relay/oauth.mjs": 'const legacyPath = "/mcp/workflow";',
    "apps/relay/server.mjs": "const workflow = grant.workflow;",
    "apps/studio/src/agentRelay.ts": "type Dispatch = (workflow: boolean) => void;",
    "apps/relay/tools.mjs": 'const enabled = url.searchParams.has("workflow");',
    "apps/client.ts": "compileAgentProgram(scopedPreviewSource(code));",
    "apps/example.ts": 'const code = "voxel.part(1)";',
    "apps/relay/catalog.json": JSON.stringify({ entries: [{ id: "program.preview", resource: "all" }] }),
    "apps/relay/generated/catalog.runtime.json": JSON.stringify({ leaves: { "program.example": { id: "program.example", example: { id: "pagoda" } } } }),
  };
  for (const [path, contents] of Object.entries(invalid)) write(path, contents);
  const result = check();
  assert.equal(result.status, 1);
  for (const path of Object.keys(invalid)) assert.ok(result.stderr.includes(path + ":"), path);
});

test("each MCP transport rejects both the retired workflow switch and the retired endpoint", t => {
  const cwd = mkdtempSync(join(tmpdir(), "mcp-transport-boundaries-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  const paths = [
    ...["deployment", "local", "windows", "mcp", "oauth", "server", "tools"].map(name => `apps/relay/${name}.mjs`),
    "apps/web/server.mjs",
    ...["agentRelay", "agentRelayEndpoint", "agentRelayCalls", "agentRelayDelivery", "agent/router/types",
      "agent/useRelayConnection"].map(name => `apps/studio/src/${name}.ts`),
    ...["AgentConnections", "LocalMcpPanel", "WebOAuthPanel"].map(name => `apps/studio/src/agent/${name}.tsx`),
  ];
  for (const [source, violation] of [
    ["const workflow = true;", "Retired MCP workflow switch"],
    ['const endpoint = "/mcp/workflow";', "Retired construction contract /mcp/workflow"],
  ]) {
    for (const path of paths) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), source);
    }
    const result = spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
    assert.equal(result.status, 1);
    for (const path of paths) assert.ok(result.stderr.includes(`${path}: ${violation}`), path);
  }
});
