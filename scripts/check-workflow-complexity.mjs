// Count each decision only in the innermost function, including anonymous callbacks.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
const targets = [
  /^apps\/(?:cli|relay)\/(?!test\/)/,
  /^apps\/studio\/src\//,
  /^packages\/workflow-kernel\/(?!test\/)/,
  /^packages\/core\/src\/workflow/i,
  /^packages\/(?:agent-tools|mod-resources)\/src\//,
];
const included = path => /\.(?:[mc]?[jt]sx?)$/.test(path) && !/\.(?:test|d)\.[^.]+$/.test(path) &&
  targets.some(target => target.test(path));
const K = ts.SyntaxKind;
const decisions = new Set([K.IfStatement, K.ForStatement, K.ForOfStatement, K.ForInStatement, K.WhileStatement,
  K.DoStatement, K.CaseClause, K.CatchClause, K.ConditionalExpression]);
const operators = new Set([K.AmpersandAmpersandToken, K.BarBarToken, K.QuestionQuestionToken]);
const ceiling = 80;
const agentHandlerPath = /^apps\/studio\/src\/agent\/(commands|router)\//;
const agentHandlerCeiling = 30;
// Existing functions above the global ceiling.
const exceptions = [
  ["apps/studio/src/redstone.ts", "RedstoneTrial.update", 114],
];
const hotspots = [
  ["apps/studio/src/App.tsx", "App", 23],
  ["apps/studio/src/workflowRunState.ts", "reduceWorkflowRun", 60],
  ["apps/studio/src/workflowService.ts", "applyStep", 70],
  ["apps/studio/src/workflowCommandDispatcher.ts", "workflowAvailableCommands", 50],
  ["apps/studio/src/workflow/WorkflowBoard.tsx", "StageCard", 80],
];

function functionIdentity(node) {
  if (!node.name || !ts.isIdentifier(node.name)) return;
  if (ts.isFunctionDeclaration(node) && ts.isSourceFile(node.parent)) return node.name.text;
  if (ts.isMethodDeclaration(node) && ts.isClassDeclaration(node.parent) && ts.isSourceFile(node.parent.parent) && node.parent.name) {
    return `${node.parent.name.text}.${node.name.text}`;
  }
}

function measure(path) {
  const functions = [];
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node, scope) {
    if (ts.isTypeNode(node)) return;
    if (ts.isFunctionLike(node) && node.body) {
      const identity = functionIdentity(node);
      const name = identity ?? node.name?.getText(source) ?? "(anonymous)";
      const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
      scope = { path, name, identity, line: line + 1, column: character + 1, cc: 1 };
      functions.push(scope);
    }
    if (scope && (decisions.has(node.kind) || ts.isBinaryExpression(node) && operators.has(node.operatorToken.kind))) scope.cc++;
    ts.forEachChild(node, child => visit(child, scope));
  }
  visit(source);
  return functions;
}

const removed = new Set(git("ls-files", "-dz").split("\0"));
const paths = [...new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0"))]
  .filter(path => included(path) && !removed.has(path)).sort();
const work = new Map(paths.map(path => [path, measure(path)]));
const functions = [...work.values()].flat();
const sum = functions.reduce((total, fn) => total + fn.cc - 1, 0);
const location = ({ path, line, column, name }) => `${path}:${line}:${column}\t${name}`;
const peak = (entries) => entries.reduce((highest, fn) => !highest || fn.cc > highest.cc ? fn : highest, undefined);
const max = peak(functions);
if (!max) throw new Error("No production functions found");
console.log(`TOTAL\t${paths.length} files\tΣ(CC−1) ${sum}\tmaxCC ${max.cc}`);
console.log(`peak\t${location(max)}\t${max.cc}`);

const limits = new Map();
for (const [path, identity, limit] of [...exceptions, ...hotspots]) {
  const matches = work.get(path)?.filter(fn => fn.identity === identity) ?? [];
  if (matches.length !== 1) {
    console.error(`${path}\tExpected one ${identity}, found ${matches.length}`);
    process.exitCode = 1;
    continue;
  }
  const [fn] = matches;
  limits.set(fn, limit);
  console.log(`${location(fn)}\t${fn.cc}\tceiling ${limit}`);
}

const workflow = peak(functions.filter(({ path }) => /workflow/i.test(path) ||
  /^apps\/(?:cli\/(?:pipeline|recipe|voxel)|relay\/(?:tools|server))\.mjs$/.test(path)));
if (!workflow) throw new Error("No workflow functions found");
console.log(`workflow peak\t${location(workflow)}\t${workflow.cc}\tceiling ${ceiling}`);
if (workflow.cc > ceiling) process.exitCode = 1;
for (const area of ["commands", "router"]) {
  const highest = peak(functions.filter(({ path }) => path.startsWith(`apps/studio/src/agent/${area}/`)));
  if (highest) console.log(`agent ${area} peak\t${location(highest)}\t${highest.cc}\tceiling ${agentHandlerCeiling}`);
}
for (const fn of functions) {
  const limit = limits.get(fn) ?? (agentHandlerPath.test(fn.path) ? agentHandlerCeiling : ceiling);
  if (fn.cc > limit) {
    console.error(`${location(fn)}\tCC ${fn.cc} exceeds ${limit}`);
    process.exitCode = 1;
  }
}
