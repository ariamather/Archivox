import { invalid, label, object } from "../workflowGeometry.ts";
import { readUniqueEntries } from "../workflowReplicationValidation.ts";
import type { SemanticPlan } from "../workflow.ts";
import { emptyConfig, materialRole, materialRoleLimit, readArtifactEnvelope, readMaterialRole,
  stageCapabilities, strictReference, styleReference } from "./shared.ts";
import type { WorkflowArtifactMap, WorkflowArtifactValidationContext, WorkflowNodeModule } from "./types.ts";

const planFields = ["brief", "style", "components", "roles"] as const;
const briefLimit = 2048;
const componentLimit = 64;

export function readSemanticPlan(input: unknown, path: string, min = 1): SemanticPlan {
  const plan = object(input, path, planFields);
  const missing = planFields.find(field => !Object.hasOwn(plan, field));
  if (missing) invalid(path + "." + missing, "required field missing");
  return {
    brief: label(plan.brief, path + ".brief", briefLimit),
    style: label(plan.style, path + ".style"),
    components: readUniqueEntries(plan.components, path + ".components", componentLimit, label, name => name, min),
    roles: readUniqueEntries(plan.roles, path + ".roles", materialRoleLimit, readMaterialRole, role => role, min),
  };
}

export function validateBriefArtifact(artifact: unknown, ctx?: WorkflowArtifactValidationContext) {
  const value = readArtifactEnvelope(artifact, "plan", ctx, ["styleContext"]);
  readSemanticPlan(value.plan, "plan", 1);
  return artifact as WorkflowArtifactMap["brief"];
}

export const briefModule: WorkflowNodeModule<"brief", WorkflowArtifactMap["brief"]> = {
  typeId: "brief",
  libraryGroup: "规划导引",
  inputEditor: "brief",
  readConfig: raw => emptyConfig(raw, "brief.config"),
  ports: () => ({ inputs: [strictReference, styleReference], outputs: ["SEMANTIC_PLAN"] }),
  commands: () => stageCapabilities,
  validateArtifact: (artifact, _config, ctx) => validateBriefArtifact(artifact, ctx),
  contract: ({ instanceId }) => ({ nodeId: instanceId, action: "execute",
    required: [`plan.brief: string (1–${briefLimit})`, "plan.style: string (1–256)",
      `plan.components: 1–${componentLimit} unique nonempty strings`,
      `plan.roles: 1–${materialRoleLimit} unique @role strings matching ${materialRole.source}`],
    exampleInput: { plan: { brief: "Build a stone hall", style: "Romanesque", components: ["walls"], roles: ["@wall"] } } }),
  projectArtifact: ({ plan }) => ({ plan: structuredClone(plan) }),
  label: () => "总体规划",
};
