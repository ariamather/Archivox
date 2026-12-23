import { readMaterialRole, materialRoleLimit } from "../../../../packages/core/src/workflowModules/shared.ts";
import { workflowInstanceFor } from "../../../../packages/core/src/workflowGraph.ts";
import type { RolePaletteBinding, SemanticPlan, WorkflowCandidate, WorkflowNodeId, WorkflowRun } from "../../../../packages/core/src/workflow.ts";
import type { BuildContext } from "../buildContext.ts";
import { fields, record, string } from "../workflowArtifacts.ts";
import { bindWorkflowPalette, workflowCatalogFingerprint } from "@voxel/workflow-kernel/workflowPalette";
import { workflowInputSource, workflowSucceededArtifact } from "../workflowRunGraph.ts";
import { starterMaterials } from "../workflowStarter.ts";
import type { WorkflowRunner } from "./types.ts";

export async function activePalette(run: WorkflowRun, context: BuildContext, node: WorkflowNodeId,
  candidate?: WorkflowCandidate): Promise<RolePaletteBinding> {
  const consumer = candidate?.nodeId ?? node;
  const instance = workflowInstanceFor(run.graph, consumer);
  const source = workflowInputSource(run, consumer, "ROLE_PALETTE");
  const catalog = instance.typeId === "layout" ? !source : instance.typeId === "build" && instance.config.materials === "catalog";
  const catalogHash = await workflowCatalogFingerprint(context.blockCatalog);
  if (catalog) {
    if (candidate && candidate.catalogHash !== catalogHash) {
      throw new Error(`The candidate material catalog has changed. Rerun ${consumer}.`);
    }
    return { catalogHash, roles: [] };
  }
  const input = workflowSucceededArtifact(run, source);
  if (!input || !("palette" in input)) throw new Error("Approve a local material palette first.");
  if (input.palette.catalogHash !== catalogHash) {
    throw new Error(`The local block catalog changed. Rerun ${source} to bind the active materials.`);
  }
  return input.palette;
}

function materialChoices(bindings: unknown, plan: Pick<SemanticPlan, "roles">, defaults = starterMaterials) {
  let source: Readonly<Record<string, unknown>> = defaults;
  if (bindings !== undefined) {
    source = record(bindings, "input.bindings");
    fields(source, plan.roles, "input.bindings");
  }
  const states = new Map(Object.entries(source));
  return Object.fromEntries(plan.roles.map(role => [role, string(states.get(role), "input.bindings." + role, 512)]));
}

function palettePlan(run: WorkflowRun, node: WorkflowNodeId, bindings: unknown): Pick<SemanticPlan, "roles"> {
  const brief = workflowInputSource(run, node, "SEMANTIC_PLAN");
  if (brief !== undefined) {
    const source = workflowSucceededArtifact(run, brief);
    if (!source || !("plan" in source)) throw new Error(`${node} requires an approved semantic plan.`);
    return source.plan;
  }
  const keys = Object.keys(record(bindings, "input.bindings"));
  if (!keys.length || keys.length > materialRoleLimit) {
    throw new Error(`input.bindings must declare 1–${materialRoleLimit} explicit roles.`);
  }
  return { roles: keys.map(key => readMaterialRole(key, "input.bindings role")) };
}

export const paletteRunner: WorkflowRunner<"palette", WorkflowNodeId> = {
  prepare({ context, input, node, run }) {
    fields(input, ["bindings"]);
    const plan = palettePlan(run, node, input.bindings);
    const site = context.unitScope?.inputs?.palette;
    const defaults = site && { ...starterMaterials,...Object.fromEntries(site.roles.map(r=>[r.roleId,r.state])) };
    const bindings = materialChoices(input.bindings, plan, defaults);
    return async () => {
      const palette = await bindWorkflowPalette(plan, bindings, context.blockCatalog);
      return { artifact: { nodeId: node, palette } };
    };
  },
};
