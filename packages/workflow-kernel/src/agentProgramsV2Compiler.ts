import { digestWorkflowJson as digest, digestWorkflowRows } from "./workflowDigest.ts";
import type { QuickJSHandle } from "quickjs-emscripten-core";
import { createConstructionGuest } from "./constructionGuest.ts";
import { isWorkflowModuleInstanceId } from "../../core/src/workflowModules/shared.ts";
import { isNonBlankText } from "../../core/src/workflowGeometry.ts";
import { finiteInRange, integerInRange } from "./workflowNumbers.ts";
import type { WorkflowCandidate } from "../../core/src/workflow.ts";
import { programLimits, validateProgramSource } from "./agentProgramsModel.ts";
import { createWorkflowOwnership } from "./agentProgramsOwnership.ts";
import { workflowGeometry } from "./agentProgramsV2Geometry.ts";
import { WorkflowCompileError, workflowBudget, workflowEngineLimits, workflowMaterials, type CompileWorkflowCandidateRequest, type WorkflowCompileOptions, type WorkflowCompileDiagnostic } from "./agentProgramsV2Model.ts";
import { roleFormNames, workflowCatalogFingerprint } from "./workflowPalette.ts";
import { buildPositionKey } from "./buildInspection.ts";
import { workflowDiagnostics } from "./agentProgramsV2Diagnostics.ts";
import { createVoxelNoise } from "./primitives/noise.ts";

const structuredOperations = new Set(["template", "line", "bezier", "catenary", "arch", "helix", "cylinder", "ellipsoid", "polygon", "loft", "replaceWhere", "scatterOnSurfaces"]);
structuredOperations.add("stairRun");
structuredOperations.add("fieldShell");

async function scopedGuest(request: CompileWorkflowCandidateRequest, geometry: ReturnType<typeof workflowGeometry>, deadline: number,
  { wasmLocation, wasmBinary }: WorkflowCompileOptions, reads?: Set<string>): Promise<void> {
  const guest = await createConstructionGuest(wasmLocation, () => deadline, "Imports are unavailable in workflow construction programs.", wasmBinary);
  const { vm } = guest;
  const asynchronous = "Workflow construction and voxel.scope callbacks must be synchronous.";
  try {
    guest.runChecked(run, "Workflow construction timed out.");
  } finally {
    guest.dispose();
  }

  function run() {
    const host = vm.newObject();
    const { state, ...operations } = geometry.methods;
    try {
      vm.setProp(vm.global, "__workflowHost", host);
      registerBridge(host, state, operations);
    } finally {
      host.dispose();
    }

    const roles = Object.fromEntries((request.palette?.roles ?? []).filter(role => role.writable).map(role => [role.roleId, role.state]));
    vm.unwrapResult(vm.evalCode(`
      (() => {
        const host = globalThis.__workflowHost;
        delete globalThis.__workflowHost;
        const serialize = JSON.stringify;
        const parse = JSON.parse;
        const freeze = Object.freeze;
        const api = Object.create(null);
        for (const name of ${JSON.stringify(Object.keys(operations))}) api[name] = freeze(host[name]);
        for (const name of ${JSON.stringify([...structuredOperations])}) {
          if (host[name]) api[name] = freeze((...args) => {
            while (args.length && args[args.length - 1] === undefined) args.length--;
            return host[name](serialize(args));
          });
        }
        api.transformed = freeze((origin,options,callback) => host.transformed(serialize(origin),serialize(options),callback));
        api.scope = freeze((target, options, callback) => {
          if (typeof options === "function" && callback === undefined) {
            callback = options;
            options = undefined;
          }
          host.scope(serialize(target), serialize(options), callback);
        });
        api.state = freeze((id, options) => host.state(id, serialize(options)));
        api.noise = freeze((${createVoxelNoise})(${request.seed}));
        let seed = ${request.seed} | 0;
        api.random = freeze(() => {
          seed = (seed + 0x6d2b79f5) | 0;
          let sample = Math.imul(seed ^ (seed >>> 15), seed | 1);
          sample ^= sample + Math.imul(sample ^ (sample >>> 7), sample | 61);
          return ((sample ^ (sample >>> 14)) >>> 0) / 0x100000000;
        });
        Object.defineProperty(api, "size", { enumerable: true, get: () => freeze(host.size()) });
        const bindings = ${JSON.stringify(roles)};
        if (${!!reads}) {
          for (const [name, value] of Object.entries(bindings)) {
            Object.defineProperty(bindings, name, { enumerable: true, get() { host.paletteRead(name); return value; } });
          }
        }
        api.palette = freeze(bindings);
        const numericArg = value => typeof value === "number" ? value : undefined;
        api.guide = freeze(id => {
          host.loftGuideLookup(typeof id === "string" && id.length <= 256 ? id : undefined);
          return freeze({
            id, kind: "ellipse",
            sample: freeze(y => freeze(parse(host.loftGuideSample(id, numericArg(y))))),
            pointAt: freeze((y, angle) => freeze(parse(host.loftGuidePoint(id, numericArg(y), numericArg(angle))))),
          });
        });
        Object.defineProperty(Math, "random", { value: api.random, writable: false, configurable: false });
        Object.defineProperty(globalThis, "Date", { value: undefined, writable: false, configurable: false });
        Object.defineProperty(globalThis, "voxel", { value: freeze(api), writable: false, configurable: false });
      })();
      `, "workflow-api.js")).dispose();

    guest.evaluate(request.code, "workflow-construction.js", asynchronous);
    guest.assertComplete("Workflow construction cannot schedule asynchronous work.");
  }

  function registerBridge(host: QuickJSHandle, state: typeof geometry.methods.state,
    operations: Omit<typeof geometry.methods, "state">) {
    function expose(name: string, run: (...args: QuickJSHandle[]) => QuickJSHandle) {
      guest.expose(host, name, run);
    }

    function primitive(handle: QuickJSHandle, limit = 8192): unknown {
      const type = vm.typeof(handle);
      if (type === "number") return vm.getNumber(handle);
      if (type === "string") {
        const text = vm.getString(handle);
        if (text.length > limit) throw new RangeError("A workflow API argument is too long.");
        return text;
      }
      if (type === "undefined") return undefined;
      throw new TypeError("Expected a workflow API number or string.");
    }

    let templateBytes = 0;
    function readJson(handle: QuickJSHandle, limit = 8192, template = false): unknown {
      const value = primitive(handle, limit);
      if (value === undefined) return undefined;
      if (typeof value !== "string") throw new TypeError("Invalid workflow API options.");
      if (template) {
        templateBytes += value.length * 2;
        if (templateBytes > workflowEngineLimits.ownershipBytes) throw new RangeError("Template descriptors exceed the workflow byte budget.");
      }
      return JSON.parse(value);
    }

    for (const [name, run] of Object.entries(operations)) {
      const structured = structuredOperations.has(name);
      const template = name === "template";
      expose(name, (...args) => {
        const values = structured
          ? readJson(args[0], template ? 8192 : programLimits.maxSourceCharacters, template)
          : args.map(arg => primitive(arg));
        if (!Array.isArray(values)) throw new TypeError("Expected a workflow operation argument list.");
        const result = (run as (...values: unknown[]) => void | string)(...values);
        return typeof result === "string" ? vm.newString(result) : vm.undefined;
      });
    }
    if (reads) expose("paletteRead", id => {
      reads.add(vm.getString(id));
      return vm.undefined;
    });
    expose("loftGuideLookup", id => {
      geometry.guideReads.read(primitive(id, 256));
      return vm.undefined;
    });
    expose("loftGuideSample", (id, y) => vm.newString(geometry.guideReads.query(primitive(id, 256), "sample", primitive(y))));
    expose("loftGuidePoint", (id, y, angle) =>
      vm.newString(geometry.guideReads.query(primitive(id, 256), "pointAt", primitive(y), primitive(angle))));
    expose("state", (id, props) => vm.newString(state(primitive(id), readJson(props))));
    expose("size", () => {
      const result = vm.newObject();
      for (const [key, value] of Object.entries(geometry.size())) {
        const number = vm.newNumber(value);
        vm.setProp(result, key, number);
        number.dispose();
      }
      return result;
    });
    for (const name of ["scope", "transformed"] as const) {
      expose(name, (target, options, callback) => {
        const invoke = guest.synchronousCallback(callback, `voxel.${name} needs a synchronous callback.`, asynchronous);
        geometry[name](readJson(target), readJson(options), invoke);
        return vm.undefined;
      });
    }
  }
}

function validateCompileRequest(request: CompileWorkflowCandidateRequest) {
  const { code, seed, engine, nodeId, projectId, baseMarker, baseGeneration, partId, guideId, palette, phase } = request;
  validateProgramSource(code, seed, "Invalid workflow source length.");
  if (![projectId, baseMarker, partId, guideId].every(value => isNonBlankText(value, 256) && !value.includes("\0")) ||
      !integerInRange(baseGeneration, 0)) throw new RangeError("Invalid workflow project, history, generation, or part guard.");
  if (!isWorkflowModuleInstanceId(nodeId)) throw new TypeError("Invalid workflow instance ID.");
  if (engine !== "scoped_v2" || !["whole", "exterior", "interior"].includes(phase)) {
    throw new TypeError("Workflow construction requires scoped_v2 and a supported build phase.");
  }
  if (Object.hasOwn(request, "apertures")) throw new TypeError("Declare scoped aperture intents with voxel.carve.");
  if (palette && (palette.roles.length > 64 || new Set(palette.roles.map(role => role.roleId)).size !== palette.roles.length)) {
    throw new RangeError("Invalid workflow material role count.");
  }
}

async function compilePhase<T>(request: CompileWorkflowCandidateRequest, stage: WorkflowCompileDiagnostic["stage"], work: () => T | Promise<T>) {
  try { return await work(); }
  catch (error) {
    if (error instanceof WorkflowCompileError) throw error;
    const { nodeId, partId } = request;
    const message = error instanceof Error ? error.message : "Workflow compilation failed.";
    throw new WorkflowCompileError(message, { reason: "compile_failed", stage,
      ...(isWorkflowModuleInstanceId(nodeId) && { nodeId }), ...(isNonBlankText(partId, 256) && { partId }) });
  }
}

/** Resolves to an isolated SHA-256-addressed candidate for the supplied project snapshot, or rejects atomically. */
export async function compileWorkflowCandidate<Id extends string>(request: CompileWorkflowCandidateRequest<Id>,
  options: WorkflowCompileOptions = {}): Promise<WorkflowCandidate<Id>> {
  const { code, seed, engine, nodeId, projectId, baseMarker, baseGeneration, partId, guideId, palette } = request;
  const reads = request.trackPaletteReads ? new Set<string>() : undefined;
  const { deadline, budget, ownership, diagnostics, geometry } = await compilePhase(request, "validation", async () => {
    validateCompileRequest(request);
    const timeout = options.timeoutMs ?? programLimits.timeoutMs;
    if (!finiteInRange(timeout, Number.MIN_VALUE, programLimits.timeoutMs)) throw new RangeError("Invalid workflow timeout.");
    const deadline = Date.now() + timeout;
    const budget = workflowBudget(deadline);
    if (palette && palette.catalogHash !== await workflowCatalogFingerprint(request.scope.blockCatalog)) {
      throw new Error("The workflow palette no longer matches the active block catalog.");
    }
    budget.check();
    const materials = workflowMaterials(request.scope.blockCatalog, palette, reads);
    const ownership = createWorkflowOwnership(request, materials, budget);
    const diagnostics = workflowDiagnostics();
    return { deadline, budget, ownership, diagnostics, geometry: workflowGeometry(request, materials, ownership, budget, diagnostics) };
  });
  try {
    const candidate = await compilePhase(request, "finalize", compileDraft);
    options.onDiagnostics?.(diagnostics.summary(budget.visits, budget.writes));
    return reads ? { ...candidate, paletteReads: [...reads] } : candidate;
  } finally {
    geometry.protectedGeometry.dispose();
  }

  async function compileDraft() {
    let guideDependency;
    try {
      await compilePhase(request, "program", () => scopedGuest(request, geometry, deadline, options, reads));
      guideDependency = await geometry.guideReads.dependency();
    } finally {
      geometry.guideReads.dispose();
    }
    ownership.connect();
    geometry.protectedGeometry.verify();
    budget.check();
    const roles = palette?.roles.map(role => [role.roleId, role.state, role.writable, ...roleFormNames.map(form => role.forms[form])])
      .sort((a, b) => String(a[0]) < String(b[0]) ? -1 : 1);
    const guideInputs = guideDependency ? [...guideDependency, palette?.catalogHash ?? await workflowCatalogFingerprint(request.scope.blockCatalog)] : null;
    const inputHash = await digest([engine, nodeId, partId, guideId, code, seed, palette?.catalogHash, roles,
      !!request.replacePart, !!request.autoConnect, !!request.allowOverwriteUnowned,
      guideInputs]);
    const { entityChanges, ...delta } = await ownership.finish(inputHash);
    const changeHashes = await digestWorkflowRows(delta.changes, 2048, budget.check, entityChanges.size ? block => {
      const hashes = entityChanges.get(buildPositionKey(block));
      if (!hashes) return block;
      const { entity: _bytes, ...cell } = block;
      return { ...cell, ...hashes };
    } : undefined);
    const ownershipHashes: unknown[] = [];
    for (const { spans, ...record } of delta.ownership) ownershipHashes.push([record, await digestWorkflowRows(spans, 2048, budget.check)]);
    const candidateId = await digest(["voxel-workflow-candidate-v1", projectId, baseMarker, baseGeneration, nodeId, engine, inputHash,
      delta.affectedPartIds, delta.summary, changeHashes, ownershipHashes]);
    budget.check();
    return ownership.finalize({ candidateId, projectId, baseMarker, baseGeneration, nodeId, engine, ...delta });
  }
}
