import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import ts from "typescript";

const gitFiles = (...args) => execFileSync("git", ["ls-files", "-z", ...args], {
  encoding: "utf8",
  maxBuffer: 32 * 1024 * 1024,
}).split("\0").filter(Boolean);
const deleted = new Set(gitFiles("--deleted"));
const tracked = new Set(gitFiles("--cached", "--others", "--exclude-standard", "apps", "packages"));
const retiredContracts = [
  /\b(?:N[1-8]|R0|free_plot|legacy_v1|rootEnabled)\b|\bN\[1-8\]|b\x27N\x27,\s*b\x271\x27\.\.=b\x278\x27/u,
  /\b(?:legacyStages|legacyInstances|legacyPlotInstances|LegacyWorkflowGraph|LegacyWorkflowRun|referenceArtifact|visualVerdict)\b/u,
  /\b(?:historicalReason|ambiguousLayouts|workflowGraphMigration|workflowLegacy\w*|createWorkflowRun|applyWorkflowCommand)\b/u,
  /archivox:free-plot-creation/u,
];
const runnerDirectory = "apps/studio/src/workflowRunners/";
const runnerEntry = "apps/studio/src/workflowExecution.ts";

function violation(path, message) {
  console.error(`${path}: ${message}`);
  process.exitCode = 1;
}

function checkRetiredCurrentNode(path, source) {
  const matches = [...source.matchAll(/\bcurrentNode\b/gu)];
  if (!matches.length) return;
  if (path === "apps/studio/src/workflowCompactDto.ts" && matches.length === 1) {
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    const dto = file.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === "workflowCompactDto");
    const run = dto?.body?.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
      .find(node => ts.isIdentifier(node.name) && node.name.text === "run");
    const value = run?.initializer;
    if (value && ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
        ts.isObjectLiteralExpression(value.right)) {
      const property = value.right.properties.find(node => ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) &&
        node.name.getStart(file) === matches[0].index);
      const initializer = property?.initializer;
      if (initializer && ts.isConditionalExpression(initializer) && initializer.whenFalse.kind === ts.SyntaxKind.NullKeyword &&
          ts.isCallExpression(initializer.whenTrue) && ts.isIdentifier(initializer.whenTrue.expression) &&
          initializer.whenTrue.expression.text === "workflowCompactNode") return;
    }
  }
  violation(path, "Retired workflow contract currentNode");
}

const retiredProgramModule = /\b(?:agentPrograms(?:Compiler|Geometry|Architecture|Palette)|agentProgramsV2\.worker)\b/u;
const retiredProgramSymbol = /\b(?:compileAgentProgram|scopedPreviewSource)\b/u;
const retiredEndpoint = /\/mcp(?:\/workflow\b|\?workflow=)|\b(?:legacyPath|workflowPath|agentRelayWorkflowMcpUrl|withWorkflow)\b|\b(?:mcp|grant)\.workflow\b/u;
const retiredGuestMethod = /\bvoxel\.(?:part|clear|gradient|shade|tone|nearest|family|variant|stairs|connectStairs|roof|tall|beam|facing|opposite)\s*\(/u;
const mcpTransport = /^(?:apps\/relay\/(?:deployment|local|windows|mcp|oauth|server|tools)\.mjs|apps\/web\/server\.mjs|apps\/studio\/src\/(?:agentRelay(?:Endpoint|Calls|Delivery)?\.ts|agent\/(?:router\/types\.ts|useRelayConnection\.ts|(?:AgentConnections|LocalMcpPanel|WebOAuthPanel)\.tsx)))$/u;
const workflowSwitch = /\bworkflow\s*(?:\??:\s*boolean\b|=\s*(?:true|false)\b)|\bsearchParams\.(?:get|has)\(["']workflow["']\)/u;
const programDiscovery = /\/(?:programCapabilities|programExamples|agentProgramsExamples)\.[mc]?[jt]s$/u;
const retiredDiscovery = /\b(?:classic|classicExamples|erebor|pagoda)\b|\bengines(?:\.v1\b|\s*[:=]\s*\{\s*["']?v1["']?\s*:)|\bengine\s*:\s*["']v1["']/u;

function checkConstruction(path, source) {
  for (const pattern of [retiredProgramModule, retiredProgramSymbol, retiredEndpoint, retiredGuestMethod]) {
    const match = pattern.exec(source) ?? pattern.exec(path);
    if (match) violation(path, `Retired construction contract ${match[0]}`);
  }
  if (mcpTransport.test(path) && workflowSwitch.test(source)) violation(path, "Retired MCP workflow switch");
  if (programDiscovery.test(path) && retiredDiscovery.test(source)) violation(path, "Retired program topic, engine or example");
  if (path !== "apps/relay/catalog.json" && path !== "apps/relay/generated/catalog.runtime.json") return;
  const catalog = JSON.parse(source);
  for (const entry of catalog.entries ?? Object.values(catalog.leaves)) {
    if (Object.hasOwn(entry, "resource")) violation(path, `Retired resource field on ${entry.id}`);
    if (entry.id?.startsWith("program.") && retiredDiscovery.test(JSON.stringify(entry))) {
      violation(path, `Retired discovery contract on ${entry.id}`);
    }
  }
  if (retiredDiscovery.test(JSON.stringify([catalog.definitions?.programTopic, catalog.promptTemplates]))) {
    violation(path, "Retired program topic or model instructions");
  }
}

function checkModuleBoundaries(path, source) {
  for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
    const target = fileName.startsWith(".") ? join(dirname(path), fileName) : fileName;
    if (path.startsWith("packages/") && (/^apps\//u.test(target) || target.startsWith("@voxel/studio"))) {
      violation(path, `Shared packages cannot depend on application modules (${fileName})`);
    }
    if (path.startsWith("packages/core/src/workflow") && /^(?:packages|@voxel)\/workflow-kernel\b/u.test(target)) {
      violation(path, `Core workflow contracts cannot depend on the execution kernel (${fileName})`);
    }
    if (path.startsWith("packages/workflow-kernel/src/") && /^packages\/core\/src\/workflow(?:Graph|Run|Protocol|Templates)/u.test(target)) {
      violation(path, `The execution kernel takes explicit inputs and cannot resolve run graphs (${fileName})`);
    }
    if (target.startsWith(runnerDirectory) && !path.startsWith(runnerDirectory) && path !== runnerEntry) {
      violation(path, `Studio must access workflow runners through workflowExecution.ts (${fileName})`);
    }
    if (path.startsWith(runnerDirectory) && /^apps\/studio\/src\/(?:workflowService|workflowExecutionStorage|libraryStorage|projectWriteSet)/u.test(target)) {
      violation(path, `Workflow runners return drafts and cannot commit project or run state (${fileName})`);
    }
  }
}

for (const path of tracked) {
  if (deleted.has(path) || !/\.(?:[mc]?[jt]sx?|json|rs|html)$/u.test(path) ||
      /\/(?:tests?|fixtures|target)\/|\.test\./u.test(path)) continue;
  const source = readFileSync(path, "utf8");
  const production = path.endsWith(".rs") ? source.split(/#\[cfg\(test\)\]\s*mod tests\b/u)[0] : source;
  checkConstruction(path, production);
  checkRetiredCurrentNode(path, production);
  for (const pattern of retiredContracts) {
    const match = pattern.exec(production);
    if (match) violation(path, `Retired workflow contract ${match[0]}`);
  }
  if (/\.[mc]?[jt]sx?$/u.test(path)) checkModuleBoundaries(path, production);
}

if (!process.exitCode) console.log("Production workflow contracts and module boundaries passed.");
