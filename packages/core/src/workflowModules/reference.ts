import { booleanField, choice, invalid, label, record } from "../workflowGeometry.ts";
import { validateReplicationReferencePack } from "../workflowReplicationValidation.ts";
import { automaticApproval, humanApproval as humanApprovalInput, moduleInstanceId, noHumanCommands, noWrites, requireArtifactNodeId } from "./shared.ts";
import type { NodeConfigMap, WorkflowArtifactMap, WorkflowArtifactValidationContext, WorkflowModuleGate, WorkflowNodeModule } from "./types.ts";

const origin = { x: 0, y: 0, z: 0 };
const referenceModes = {
  strict: { output: "REFERENCE_PACK", label: "复刻照片", humanCommands: () => ["G0"] as const },
  style: { output: "STYLE_REFERENCE", label: "风格参考", humanCommands: () => noHumanCommands },
} as const;
const referenceMode = ({ mode }: NodeConfigMap["reference"]) => mode === "strict" ? referenceModes.strict : referenceModes.style;
const referenceGate = (config: NodeConfigMap["reference"]): WorkflowModuleGate & { kind: "reference" } =>
  ({ kind: "reference", strict: referenceMode(config).humanCommands()[0] });

export function validateReferenceArtifact(artifact: unknown, config: NodeConfigMap["reference"], ctx?: WorkflowArtifactValidationContext) {
  const value = record(artifact, "reference", ["nodeId", "scopeId", "approved", "reference"]);
  const scopeId = label(value.scopeId, "reference.scopeId");
  const approved = booleanField(value.approved, "reference.approved");
  const reference = validateReplicationReferencePack(value.reference);
  if (reference.mode !== config.mode) invalid("reference.mode", "does not match the workflow configuration");
  const nodeId = moduleInstanceId(value.nodeId, "reference.nodeId");
  requireArtifactNodeId(nodeId, "reference.nodeId", ctx?.instanceId);
  return { nodeId, scopeId, approved, reference };
}

export const referenceModule: WorkflowNodeModule<"reference", WorkflowArtifactMap["reference"]> = {
  typeId: "reference",
  libraryGroup: "输入参考",
  readConfig(raw) {
    const path = "reference.config";
    const { mode } = record(raw, path, ["mode"]);
    return Object.freeze({ mode: choice(mode, path + ".mode", ["strict", "style"]) });
  },
  ports: config => ({ inputs: [], outputs: [referenceMode(config).output] }),
  gate: referenceGate,
  commands(config) {
    const humanCommands = referenceMode(config).humanCommands();
    return { commands: ["reference", ...humanCommands], humanCommands, writes: noWrites };
  },
  validateArtifact: validateReferenceArtifact,
  contract({ instanceId, config, reference, approval = referenceGate(config).strict, humanApproval = true,
    requiresHuman = humanApproval }) {
    const ref = reference ?? { refId: "front", sha256: "0".repeat(64), width: 1, height: 1, source: "asset:front", facing: "+z" };
    const strict = config.mode === "strict";
    const pack = { mode: config.mode, references: [ref], ...(strict && {
      datum: { front: "+z", origin, blocksPerMeter: 1 },
      checklist: [{ checkId: "entrance", label: "One entrance", priority: "P0", layer: "build", refId: ref.refId,
        refBox: reference?.crop ?? { x: 0, y: 0, width: 1, height: 1 }, expected: { kind: "count", value: 1 } }],
    }) };
    return { nodeId: instanceId, action: "configure",
      required: ["operation=reference", "pack.mode", "pack.references[]: refId, sha256, width, height, source, facing",
        ...(strict ? ["pack.datum: origin, front, blocksPerMeter",
          "pack.checklist[]: checkId, label, priority (at least one P0), layer, refId, refBox, expected", "budgets[]"] : [])],
      hint: (reference ? "Use the attached image's exact metadata." : "Attach an image with workflow.attach_reference to obtain its exact metadata.") +
        (strict ? " Adapt the checklist to the image." : ""),
      exampleInput: { operation: "reference", pack, ...(strict && { budgets: [] }) },
      ...(approval === "G0" && { approve: requiresHuman ? humanApprovalInput(["operation=G0"]) : automaticApproval("G0") }) };
  },
  projectArtifact: ({ reference, approved }) => reference.mode === "style" || approved ? { reference: structuredClone(reference) } : {},
  label: config => referenceMode(config).label,
};
