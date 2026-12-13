import { booleanField, label, object } from "../workflowGeometry.ts";
import { readUniqueEntries } from "../workflowReplicationValidation.ts";
import { emptyConfig, materialRoleLimit, readArtifactEnvelope, readMaterialRole, stageCapabilities } from "./shared.ts";
import type { WorkflowArtifactMap, WorkflowArtifactValidationContext, WorkflowNodeModule } from "./types.ts";

export function validatePaletteArtifact(artifact: unknown, ctx?: WorkflowArtifactValidationContext) {
  const value = readArtifactEnvelope(artifact, "palette", ctx);
  const palette = object(value.palette, "palette", ["catalogHash", "roles"]);
  label(palette.catalogHash, "palette.catalogHash");
  readUniqueEntries(palette.roles, "palette.roles", materialRoleLimit, (entry, path) => {
    const role = object(entry, path, ["roleId", "state", "writable", "forms"]);
    const id = readMaterialRole(role.roleId, path + ".roleId");
    label(role.state, path + ".state", 4096);
    booleanField(role.writable, path + ".writable");
    const forms = object(role.forms, path + ".forms", ["block", "stairs", "slab", "wall"]);
    for (const state of Object.values(forms)) label(state, path + ".forms", 4096);
    return id;
  }, id => id, 1);
  return artifact as WorkflowArtifactMap["palette"];
}

function bindingRequirement(connected: boolean) {
  return connected ? "bindings: object with exactly one local block-state string for each approved plan role"
    : `bindings: object with 1–${materialRoleLimit} @role keys and a writable local block-state string for each`;
}

export const paletteModule: WorkflowNodeModule<"palette", WorkflowArtifactMap["palette"]> = {
  typeId: "palette",
  libraryGroup: "规划导引",
  inputEditor: "palette",
  readConfig: raw => emptyConfig(raw, "palette.config"),
  ports: () => ({ inputs: [{ type: "SEMANTIC_PLAN" }], outputs: ["ROLE_PALETTE"] }),
  commands: () => stageCapabilities,
  validateArtifact: (artifact, _config, ctx) => validatePaletteArtifact(artifact, ctx),
  contract({ instanceId, plan, materials, planConnected = Boolean(plan) }) {
    const roles = plan?.roles ?? ["@wall"];
    return { nodeId: instanceId, action: "execute",
      required: [bindingRequirement(planConnected)],
      hint: "Find writable states with materials.search, measured OKLab color ramps with materials.gradient, and available stairs, slabs or walls with materials.family.",
      exampleInput: { bindings: Object.fromEntries(roles.map(role => [role, materials?.[role] ?? "minecraft:stone"])) } };
  },
  projectArtifact: ({ palette }) => ({ palette: structuredClone(palette) }),
  label: () => "本地材料绑定",
};
