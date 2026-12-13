import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const script = fileURLToPath(new URL("../../scripts/check-workflow-complexity.mjs", import.meta.url));
const studio = "apps/studio/src/";
const branch = "if (true) {}\n";

test("complexity checks discover nested Studio sources and limit individual function identities", t => {
  const cwd = mkdtempSync(join(tmpdir(), "studio-complexity-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  function write(path, source) {
    const file = join(cwd, studio, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
    return file;
  }
  const run = () => spawnSync(process.execPath, [script], { cwd, encoding: "utf8" });
  const pass = expected => {
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
  };
  const fail = expected => {
    const result = run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, expected);
  };

  git("init", "-q");
  const appCeiling = 23;
  const app = `function App() { ${branch.repeat(appCeiling - 1)} }`;
  const redstone = `class RedstoneTrial { update() { ${branch.repeat(81)} } }`;
  write("App.tsx", app);
  write("viewport/PreviewCanvas.tsx", "function PreviewCanvas() {}\n");
  write("redstone.ts", redstone);
  write("workflowRunState.ts", "function reduceWorkflowRun() {}\n");
  write("workflowService.ts", "function applyStep() {}\n");
  write("workflowCommandDispatcher.ts", "function workflowAvailableCommands() {}\n");
  write("workflow/WorkflowBoard.tsx", "function StageCard() {}\n");
  const deleted = write("old.ts", `function removed() { ${branch.repeat(81)} }`);
  git("add", ".");
  rmSync(deleted);
  const file = write("ordinary/nested/location.ts", `run(() => { ${branch.repeat(79)} });`);
  pass(/TOTAL\s+8 files\s+Σ\(CC−1\) 182\s+maxCC 82/);
  const moved = write("feature/deep/new.ts", "");
  renameSync(file, moved);
  pass(/TOTAL\s+8 files\s+Σ\(CC−1\) 182\s+maxCC 82/);
  write("feature/deep/new.ts", `run(() => { ${branch.repeat(80)} });`);
  fail(/feature\/deep\/new\.ts:\d+:\d+\s+\(anonymous\)\s+CC 81 exceeds 80/);
  rmSync(moved);
  const command = write("agent/commands/nested/action.ts",
    `function execute() { ${branch.repeat(29)} run(() => { ${branch.repeat(29)} }); }`);
  pass(/TOTAL\s+8 files/);
  write("agent/commands/nested/action.ts", `function execute() { ${branch.repeat(30)} }`);
  fail(/agent\/commands\/nested\/action\.ts:\d+:\d+\s+execute\s+CC 31 exceeds 30/);
  write("agent/commands/nested/action.ts", `run(() => { ${branch.repeat(30)} });`);
  fail(/agent\/commands\/nested\/action\.ts:\d+:\d+\s+\(anonymous\)\s+CC 31 exceeds 30/);
  rmSync(command);
  const router = write("agent/router/dispatch.ts", `run(() => { ${branch.repeat(29)} });`);
  pass(/agent router peak.+30\s+ceiling 30/);
  write("agent/router/dispatch.ts", `run(() => { ${branch.repeat(30)} });`);
  fail(/agent\/router\/dispatch\.ts:\d+:\d+\s+\(anonymous\)\s+CC 31 exceeds 30/);
  rmSync(router);
  write("App.tsx", `function App() { ${branch.repeat(appCeiling)} }`);
  fail(/App\.tsx:\d+:\d+\s+App\s+CC 24 exceeds 23/);
  write("App.tsx", `${app}\nfunction host() { function App() { ${branch.repeat(80)} } }`);
  fail(/App\.tsx:\d+:\d+\s+App\s+CC 81 exceeds 80/);
  write("App.tsx", `${app}\nfunction App() {}`);
  fail(/Expected one App, found 2/);
  write("App.tsx", app);
  write("redstone.ts", `${redstone}\nclass Other { update() { ${branch.repeat(80)} } }`);
  fail(/redstone\.ts:\d+:\d+\s+Other\.update\s+CC 81 exceeds 80/);
});
