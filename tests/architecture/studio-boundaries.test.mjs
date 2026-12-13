import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { extname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";

const studio = fileURLToPath(new URL("../../apps/studio", import.meta.url));
const src = resolve(studio, "src");
const features = new Set(["project", "editor", "workflow", "agent"]);
const session = "project/useProjectSession.ts";
const sourceFile = /\.(?:[cm]?[jt]sx?)$/;
const hosts = new Set(["App.tsx", "workflowService.ts", "workflow/useWorkflowHost.ts", "AgentConnections.tsx", "agent/AgentConnections.tsx",
  "agentProvider.ts", "agentWorkflowProvider.ts"]);
const isHost = path => hosts.has(path) || path.startsWith("agent/router/");

function runtimeEdge(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    if (node.isTypeOnly || node.importClause?.isTypeOnly) return;
    const named = node.importClause?.namedBindings ?? node.exportClause;
    if (!node.importClause?.name && named?.elements?.length && named.elements.every(entry => entry.isTypeOnly)) return;
    return node.moduleSpecifier?.text;
  }
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression?.text;
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      ts.isIdentifier(node.expression) && node.expression.text === "require")) {
    const [specifier] = node.arguments;
    if (specifier && ts.isStringLiteralLike(specifier)) return specifier.text;
  }
}

function inspect(path, text, resolveEdge) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const edges = new Set();
  let view = false;
  function visit(node) {
    if (ts.isTypeNode(node)) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) view = true;
    const name = runtimeEdge(node);
    const dest = name && resolveEdge(name, path);
    if (dest) edges.add(dest);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { edges, view };
}

const config = ts.readConfigFile(resolve(studio, "tsconfig.json"), ts.sys.readFile);
assert.equal(config.error, undefined);
const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, studio);
const cache = ts.createModuleResolutionCache(studio, path => path, options);
const graph = new Map();
for (const file of readdirSync(src, { recursive: true }).filter(file => sourceFile.test(file) && !/\.d\.[cm]?ts$/.test(file))) {
  const path = resolve(src, file);
  graph.set(file.split(sep).join("/"), inspect(path, readFileSync(path, "utf8"), (name, from) => {
    const resolved = ts.resolveModuleName(name, from, options, ts.sys, cache).resolvedModule;
    const resolvedPath = resolved && resolve(resolved.resolvedFileName);
    if (resolvedPath?.startsWith(src + sep) && !/\.d\.[cm]?ts$/.test(resolvedPath)) {
      return relative(src, resolvedPath).split(sep).join("/");
    }
    if (!resolved && name.startsWith(".") && (!extname(name) || sourceFile.test(name))) {
      assert.fail(`${file} cannot resolve ${name}`);
    }
  }));
}
assert.ok(graph.has("App.tsx"), "Studio source graph must include App.tsx");

function checkSession(modules) {
  assert.ok(modules.has(session), "Studio source graph must include project/useProjectSession.ts");
  const visited = new Set();
  function visit(path, chain) {
    if (visited.has(path)) return;
    visited.add(path);
    const entry = modules.get(path);
    assert.ok(!entry?.view && !isHost(path), `Session runtime dependency: ${[...chain, path].join(" → ")}`);
    for (const edge of entry?.edges ?? []) visit(edge, [...chain, path]);
  }
  visit(session, []);
}

function checkFeatureCycles(modules) {
  const dependencies = new Map([...features].map(feature => [feature, new Map()]));
  const owner = path => path.split("/")[0];
  for (const [feature, targets] of dependencies) {
    const visited = new Set();
    function visit(path, chain) {
      const target = owner(path);
      if (target !== feature && features.has(target)) {
        targets.set(target, [...chain, path].join(" → "));
        return;
      }
      if (visited.has(path)) return;
      visited.add(path);
      for (const edge of modules.get(path)?.edges ?? []) visit(edge, [...chain, path]);
    }
    for (const path of modules.keys()) if (owner(path) === feature) visit(path, []);
  }
  function visit(feature, chain) {
    for (const [target, trace] of dependencies.get(feature)) {
      const cycle = chain.indexOf(target);
      assert.equal(cycle, -1, `Studio feature cycle: ${[...chain, feature, target].join(" → ")} (${trace})`);
      visit(target, [...chain, feature]);
    }
  }
  for (const feature of features) visit(feature, []);
}

function fixture(files) {
  return new Map(Object.entries(files).map(([path, content]) => [path, inspect(path, content, name => name)]));
}

test("Studio project session has no runtime dependency on views or tool hosts", () => {
  checkSession(graph);
  assert.throws(() => checkSession(fixture({})), /must include project\/useProjectSession\.ts/);
  const files = { [session]: 'import type { View } from "view.tsx"; export { type Host } from "workflowService.ts";',
    "view.tsx": "export const View = () => <div />;" };
  checkSession(fixture(files));
  files[session] += ' export * from "barrel.ts";';
  files["barrel.ts"] = 'export { View } from "view.tsx";';
  assert.throws(() => checkSession(fixture(files)), /useProjectSession\.ts → barrel\.ts → view\.tsx/);
  files["barrel.ts"] = 'export * from "workflowService.ts";';
  assert.throws(() => checkSession(fixture(files)), /barrel\.ts → workflowService\.ts/);
  files["barrel.ts"] = 'export * from "agentProvider.ts";';
  assert.throws(() => checkSession(fixture(files)), /barrel\.ts → agentProvider\.ts/);
  const source = readFileSync(resolve(src, session), "utf8");
  const path = "agent/router/dispatch.ts";
  assert.ok(graph.has(path), "The session guard must cover the real dispatch module");
  const resolveRelative = name => relative(src, resolve(src, "project", name)).split(sep).join("/");
  const injected = new Map(graph);
  injected.set(session, inspect(session, source + '\nimport type { Workspace } from "../agent/router/types.ts";', resolveRelative));
  checkSession(injected);
  injected.set(session, inspect(session, source + '\nconst load = () => import("../agent/router/dispatch.ts");', resolveRelative));
  assert.throws(() => checkSession(injected), /useProjectSession\.ts → agent\/router\/dispatch\.ts/);
});

test("Studio features have no runtime dependency cycle through each other or shared modules", () => {
  checkFeatureCycles(graph);
  const files = { "project/session.ts": 'export * from "shared.ts";',
    "shared.ts": 'export { editor } from "editor/stage.ts";',
    "editor/stage.ts": 'export type * from "project/session.ts";' };
  checkFeatureCycles(fixture(files));
  files["editor/stage.ts"] += ' const load = () => import("project/session.ts");';
  assert.throws(() => checkFeatureCycles(fixture(files)), /project → editor → project/);
});
