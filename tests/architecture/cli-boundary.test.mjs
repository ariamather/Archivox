import assert from "node:assert/strict";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import test from "node:test";
import ts from "typescript";

const root = process.cwd();
const packages = resolve(root, "packages");
const kernel = resolve(packages, "workflow-kernel");
const core = resolve(packages, "core");
const cli = resolve(root, "apps/cli");
const kernelPackages = new Set(["core", "agent-tools", "mod-resources", "schematic", "workflow-kernel"]);
const source = /\.(?:[mc]?[jt]sx?)$/;
const owner = path => relative(packages, path).split(sep)[0];
const inside = (path, dir) => path.startsWith(dir + sep);
const headlessGlobals = new Set(["ReadableStream", "DecompressionStream", "structuredClone", "TextEncoder",
  "TextDecoder", "AbortSignal", "URL", "crypto", "performance"]);
// External runtime dependencies with Node and browser implementations. Workspace dependencies are followed.
const headlessLibraries = new Set(["@jitl/quickjs-wasmfile-release-sync", "quickjs-emscripten-core", "fflate", "mutf-8", "nbtify"]);

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return ["node_modules", "dist"].includes(entry.name) ? [] : files(path);
    return source.test(path) && !path.endsWith(".d.ts") ? [path] : [];
  });
}

const options = { allowJs: true, resolveJsonModule: true, target: ts.ScriptTarget.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext };
const cliFiles = files(cli), kernelFiles = files(kernel), coreFiles = files(resolve(core, "src"));
const packageSources = readdirSync(packages)
  .map(name => resolve(packages, name, "src"))
  .filter(path => existsSync(path) && !inside(path, kernel))
  .flatMap(files);
const program = ts.createProgram([...cliFiles, ...kernelFiles, ...packageSources], options);
const checker = program.getTypeChecker();

function importName(node, includeTypes = false) {
  if (includeTypes && ts.isImportTypeNode(node)) return node.argument.literal?.text;
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
    if (!includeTypes && (node.isTypeOnly || node.importClause?.isTypeOnly)) return;
    const bindings = node.importClause?.namedBindings ?? node.exportClause;
    if (!includeTypes && !node.importClause?.name && bindings?.elements?.length && bindings.elements.every(e => e.isTypeOnly)) return;
    return node.moduleSpecifier?.text;
  }
  if (ts.isNewExpression(node) && node.expression.text === "URL" && node.arguments?.[1]?.getText() === "import.meta.url") {
    const url = node.arguments[0];
    assert.ok(ts.isStringLiteralLike(url), "Computed module URLs require boundary review");
    if (source.test(url.text)) return url.text;
  }
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.text === "require")) {
    assert.ok(ts.isStringLiteralLike(node.arguments[0]), "Computed imports require boundary review");
    return node.arguments[0].text;
  }
}

function resolvedPath(name, path) {
  if (name.startsWith("node:")) return;
  const resolution = ts.resolveModuleName(name, path, options, ts.sys).resolvedModule;
  if (!resolution) {
    // Node built-ins have no TS source. Local and workspace edges must always resolve.
    assert.ok(!/^(?:[./]|@voxel(?:-studio)?\/)/.test(name), path + " cannot resolve " + name);
    return;
  }
  const dest = realpathSync(resolution.resolvedFileName);
  if (!dest.includes(sep + "node_modules" + sep)) return dest;
}

function checkGlobal(node, path) {
  if (!ts.isIdentifier(node) && !(ts.isStringLiteralLike(node) && ts.isElementAccessExpression(node.parent))) return;
  const symbol = checker.getSymbolAtLocation(node);
  const global = symbol?.declarations?.some(declaration => {
    if (!ts.isVariableDeclaration(declaration) && !ts.isFunctionDeclaration(declaration)) return false;
    const statement = ts.findAncestor(declaration, ts.isStatement);
    return statement?.parent && ts.isSourceFile(statement.parent) && declaration.getSourceFile().fileName.endsWith("/lib.dom.d.ts");
  });
  if (global) assert.ok(headlessGlobals.has(node.text), relative(root, path) + " accesses " + node.text);
  if (["process", "Buffer", "require"].includes(node.text) && !symbol?.declarations?.some(d => !d.getSourceFile().isDeclarationFile)) {
    assert.fail(relative(root, path) + " accesses Node global " + node.text);
  }
}

function checkGraph(entries, headless) {
  const done = new Set(), stack = new Set();
  function scan(path) {
    if (done.has(path)) return;
    if (stack.has(path)) {
      assert.ok(!headless, "Dependency cycle: " + [...stack, path].map(p => relative(root, p)).join(" → "));
      return;
    }
    stack.add(path);
    const file = program.getSourceFile(path);
    assert.ok(file, path);
    function visit(node) {
      if (inside(path, cli) && ts.isStringLiteralLike(node)) {
        assert.doesNotMatch(node.text, /(?:^|\/)studio\/src\/|^\/src\/|^@voxel\/studio(?:\/|$)/, relative(root, path) + " references Studio source");
      }
      if (headless) {
        const name = importName(node, true);
        if (name) assert.doesNotMatch(name, /^(?:react|react-dom|three)(?:\/|$)/, relative(root, path) + " imports " + name);
        if (ts.isTypeReferenceNode(node)) {
          assert.doesNotMatch(node.typeName.getText(), /^(?:Window|Document|Element|NodeList|HTML\w*Element|SVG\w*Element|IDB\w+|OffscreenCanvas|CanvasRenderingContext2D)$/, relative(root, path));
        }
      }
      if (ts.isTypeNode(node)) {
        ts.forEachChild(node, visit);
        return;
      }
      if (headless) checkGlobal(node, path);
      const name = importName(node);
      if (name) {
        const dest = resolvedPath(name, path);
        const edge = relative(root, path) + " imports " + name;
        assert.doesNotMatch(name, /^(?:react|react-dom|three)(?:\/|$)/, edge);
        if (inside(path, core)) assert.ok(dest && inside(dest, core), edge);
        if (dest) {
          // Cross-application browser suites live with their harness under tests/.
          if (inside(path, resolve(cli, "test")) && inside(dest, resolve(root, "tests"))) return;
          assert.ok(inside(dest, packages) || !headless && inside(dest, cli), edge);
          if (headless) assert.ok(kernelPackages.has(owner(dest)), edge);
          if (inside(dest, kernel)) assert.ok(inside(path, kernel) || inside(path, cli), edge);
          if (source.test(dest)) scan(dest);
        } else if (headless) assert.ok(headlessLibraries.has(name), edge);
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
    stack.delete(path);
    done.add(path);
  }
  entries.forEach(scan);
  return done;
}

test("all CLI sources, tests and worker entries use the kernel without importing Studio", () => {
  const visited = checkGraph(cliFiles, false);
  assert.ok([...visited].some(path => inside(path, kernel)));
});

test("every kernel module and its workspace runtime closure are headless", () => {
  checkGraph(kernelFiles, true);
});

test("core is acyclic, has no IO and only depends on itself", () => {
  checkGraph(coreFiles, true);
});

test("workspace packages have no reverse application or kernel imports, including type dependencies", () => {
  const edges = new Map();
  for (const path of [...packageSources, ...kernelFiles]) {
    const from = owner(path);
    function visit(node) {
      const name = importName(node, true);
      if (name) {
        const dest = resolvedPath(name, path);
        const edge = relative(root, path) + " imports " + name;
        if (from === "core") assert.ok(dest && inside(dest, core), edge);
        if (dest) {
          assert.ok(inside(dest, packages), edge);
          const to = owner(dest);
          if (to !== from) {
            assert.notEqual(to, "workflow-kernel", edge);
            if (from === "workflow-kernel") assert.ok(kernelPackages.has(to), edge);
            if (!edges.has(from)) edges.set(from, new Set());
            edges.get(from).add(to);
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(program.getSourceFile(path));
  }
  function check(name, chain) {
    assert.ok(!chain.includes(name), "Workspace package cycle: " + [...chain, name].join(" → "));
    for (const next of edges.get(name) ?? []) check(next, [...chain, name]);
  }
  for (const name of edges.keys()) check(name, []);
});
