import type { NodeConfigMap } from "../../core/src/workflowModules/types.ts";
import { isWorkflowModuleInstanceId } from "../../core/src/workflowModules/shared.ts";
import type { Position } from "../../core/src/parts.ts";
import type { RolePaletteBinding, ShellSource, WorkflowCandidate, WorkflowSceneState } from "../../core/src/workflow.ts";
import { buildStateDomains, normalizeBuildBlockState, type BuildBlockCatalog } from "../../agent-tools/src/build-operations.ts";
import { AIR, blockState, stateParts } from "@voxel-studio/schematic/nbt";
import { blockCatalogData } from "./blockCatalogData.ts";
import { getAgentBlockFamily, isLocalFullCube } from "./agentMaterialsCatalog.ts";
import { assertProgramWrite, constructionBudget, expandedProgramExtent, programCache, type ProgramScope } from "./agentProgramsModel.ts";
import { roleFormNames } from "./workflowPalette.ts";
import type { WorkflowDiagnostics } from "./agentProgramsV2Diagnostics.ts";
import { containsBuildPosition } from "./buildInspection.ts";
import { isNonBlankText, samePosition } from "../../core/src/workflowGeometry.ts";

export type WorkflowBuildPhase = NodeConfigMap["build"]["phase"];

export type WorkflowCompileDiagnostic = {
  reason: "compile_failed" | "protected_position" | "ownership_conflict";
  stage: "validation" | "program" | "finalize";
  nodeId?: string;
  partId?: string;
  position?: Position;
};

export class WorkflowCompileError extends Error {
  readonly details: WorkflowCompileDiagnostic;

  constructor(message: string, details: WorkflowCompileDiagnostic) {
    super(message);
    this.details = details;
  }
}

export function readWorkflowCompileDiagnostic(input: unknown): WorkflowCompileDiagnostic | undefined {
  if (!input || typeof input !== "object") return;
  const { reason, stage, nodeId, partId, position } = input as Partial<WorkflowCompileDiagnostic>;
  if (stage !== "validation" && stage !== "program" && stage !== "finalize") return;
  if (reason !== "compile_failed" && reason !== "protected_position" && reason !== "ownership_conflict") return;
  return { reason, stage, ...(isWorkflowModuleInstanceId(nodeId) && { nodeId }),
    ...(isNonBlankText(partId, 256) && !partId.includes("\0") && { partId }), ...diagnosticPosition(position) };
}

function diagnosticPosition(position: unknown) {
  if (!position || typeof position !== "object") return;
  const { x, y, z } = position as Position;
  if ([x, y, z].every(Number.isSafeInteger)) return { position: { x, y, z } };
}

export interface WorkflowShellBaseline {
  source: ShellSource;
  marker: string;
}

export interface CompileWorkflowCandidateRequest<Id extends string = string>
  extends Pick<WorkflowCandidate<Id>, "projectId" | "baseMarker" | "baseGeneration" | "nodeId"> {
  engine: "scoped_v2";
  phase: WorkflowBuildPhase;
  code: string;
  seed: number;
  /** The recipe's sole ownership principal. Nested guest scopes do not change it. */
  partId: string;
  guideId: string;
  /** A snapshot of the project blocks, active resource registry, and writable selection. */
  scope: ProgramScope;
  scene: WorkflowSceneState;
  /** Host-authorized shell proposal against this approved interior baseline. */
  shellBaseline?: WorkflowShellBaseline;
  palette?: RolePaletteBinding;
  trackPaletteReads?: boolean;
  replacePart?: boolean;
  autoConnect?: boolean;
  /** Allows an approved first build to overlay existing unowned blocks. */
  allowOverwriteUnowned?: boolean;
  /** Internal Studio adapter flag for a program outside workflow execution. */
  standalone?: true;
  /** Internal Studio adapter flag for an isolated, unconstrained default plot. */
  expandStandalonePlot?: true;
}

export interface WorkflowCompileOptions {
  timeoutMs?: number;
  wasmLocation?: string;
  wasmBinary?: ArrayBuffer;
  onDiagnostics?: (summary: WorkflowDiagnostics) => void;
}

export const workflowEngineLimits = { layers: 64, boxes: 64, records: 1024, spans: 1_500_000, ownershipBytes: 64 * 1024 * 1024 };

const vanillaById = new Map(blockCatalogData.blocks.map(row => [row[0], { defaults: row[4], full: row[5].includes("full") }]));
const transparentFull = /^(?:tinted_glass|(?:[a-z_]+_stained_)?glass|ice|packed_ice|blue_ice)$/u;
const roleForms = new Set<string>(roleFormNames);

/** Returns the state resolver, snapshot comparator and face-class lookup for the active catalog. */
export function workflowMaterials(catalog: BuildBlockCatalog | undefined, palette: RolePaletteBinding | undefined, reads?: Set<string>) {
  const roles = new Map(palette?.roles.map(role => [role.roleId, role]));
  const rawState = programCache(value => {
    const normalized = normalizeBuildBlockState(value, catalog);
    if (!normalized.startsWith("minecraft:")) return normalized;
    const { name, properties } = stateParts(normalized);
    const defaults = vanillaById.get(name.slice(10))?.defaults;
    return blockState(name, { ...defaults, ...properties });
  });
  const compareState = programCache(state => {
    try { return rawState(state); }
    catch { return state; } // Older scenes can contain unavailable blocks.
  });

  function normalize(value: unknown, resolveRole = true): string {
    if (typeof value !== "string") throw new TypeError("Expected a block state or material role.");
    if (resolveRole && value.startsWith("@")) {
      const divider = value.indexOf(".");
      const id = divider < 0 ? value : value.slice(0, divider);
      const binding = roles.get(id);
      const form = divider < 0 ? undefined : value.slice(divider + 1);
      const selected = binding?.writable && (form === undefined ? binding.state
        : roleForms.has(form) && binding.forms[form as keyof typeof binding.forms]);
      if (!selected) throw new Error(`Material role ${value} has no writable binding.`);
      reads?.add(id);
      return normalize(selected, false);
    }
    return rawState(value);
  }

  function compare(state: string = AIR): string {
    return compareState(state);
  }

  function catalogEntry(id: string) {
    return catalog && Object.hasOwn(catalog, id) ? catalog[id] : undefined;
  }

  function fullCube(id: string): boolean {
    if (id.startsWith("minecraft:")) {
      const name = id.slice(10);
      return !!vanillaById.get(name)?.full || transparentFull.test(name);
    }
    return isLocalFullCube(catalogEntry(id));
  }

  return { normalize, compare, catalogEntry, fullCube, domains: (id: string) => buildStateDomains(id, catalog),
    family: (id: string) => getAgentBlockFamily(id, catalog) };
}

/** Checks the existing project limits and the exact mask, including a mask without a rectangular range. */
export function assertWorkflowWrite(scope: ProgramScope, position: Position): void {
  assertProgramWrite(scope, position);
  if (scope.expandable) expandedProgramExtent(scope.projectBounds.max, position);
}

/** Resolve the actual guide before any guest code and share its write domain with the host. */
export function workflowWriteTarget(request: CompileWorkflowCandidateRequest) {
  const { scene, scope, guideId, shellBaseline, standalone } = request;
  const guide = (shellBaseline ? scene.interior?.guides : scene.guides)?.find(item => item.guideId === guideId);
  if (!guide?.boxes.length) throw new Error(`Unknown target guide ${guideId}.`);
  const extend = request.expandStandalonePlot;
  const [plot] = guide.boxes;
  const managed = request.nodeId !== "build.whole" || request.phase !== "whole" ||
      scene.ownership.length || scene.scopeLock || scene.shellLock || scene.interior || scene.interiorPlan || scene.importedShellMarker ||
      shellBaseline;
  if (extend && (managed || guideId !== "plot" || !scope.expandable || scope.writeRange || scope.writeMask ||
      scene.guides.length !== 1 || scene.macro || guide.kind !== "mass" || guide.boxes.length !== 1 ||
      !samePosition(plot.min, scope.projectBounds.min) || !samePosition(plot.max, scope.projectBounds.max))) {
    throw new Error("Only the default standalone plot can extend beyond its guide.");
  }
  if (standalone && (managed || request.replacePart)) {
    throw new Error("Standalone programs require an isolated whole-build scene.");
  }
  return { guide, contains: (position: Position, visit?: () => void, finite = false) =>
    extend && !finite || guide.boxes.some(box => { visit?.(); return containsBuildPosition(box, position); }) };
}

/** Returns a bounded count/deadline guard shared by compilation and host-side processing. */
export function workflowBudget(deadline: number, signal?: AbortSignal) {
  return constructionBudget(deadline, "Workflow", "Workflow construction timed out.", signal);
}
