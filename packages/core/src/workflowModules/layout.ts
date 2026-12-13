import { choice, fronts, integer, invalid, label, list, optionalFields, readOptional, record } from "../workflowGeometry.ts";
import { validateWorkflowDelivery } from "../workflowInspection.ts";
import { buildingBoxes, validateInteriorLayoutSpec, validateMacroSpatialSpec, validateWorkflowPlot } from "../workflowPlanning.ts";
import { automaticApproval, feedback, humanApproval as humanApprovalInput, moduleApproval, readArtifactEnvelope, required,
  stageCapabilitiesWith, strictReference, styleReference } from "./shared.ts";
import type { NodeConfigMap, WorkflowArtifactMap, WorkflowArtifactValidationContext, WorkflowContractContext, WorkflowInteriorBasis, WorkflowModuleGate, WorkflowNodeModule } from "./types.ts";

const origin = { x: 0, y: 0, z: 0 };
const deliveryInput = "delivery: {kind:'structure'} or {kind:'walkable', entry:[x,y,z], targets:[{id,name,feet:[x,y,z]}]}. Declare 1–32 distinct destinations.";
const storeysInput = "macro.storeys[]: storeyId, floor, surfaceY, nextFloorBottomY";
const frontInput = "macro.front: " + fronts.join("|");
const singleCell = (point: typeof origin) => ({ min: point, max: point });
const readOnlyInteriorBases: readonly (WorkflowInteriorBasis | undefined)[] = ["macro", "imported"];
type LayoutConfig = NodeConfigMap["layout"];
type LayoutArtifact = WorkflowArtifactMap["layout"];
type LayoutMode = "interior" | LayoutConfig["guides"];

function layoutMode(config: LayoutConfig): LayoutMode {
  if (config.scope === "interior") return "interior";
  return config.guides === "plot" ? "plot" : "authored";
}

type LayoutModePolicy = Pick<WorkflowNodeModule<"layout", LayoutArtifact>, "ports" | "validateArtifact"> & {
  label: string;
  gate: Pick<Extract<WorkflowModuleGate, { kind: "layout" }>, "mandatory" | "strict">;
};

const layoutModes = {
  plot: {
    label: "全幅地块导引",
    gate: { mandatory: true, strict: undefined },
    ports: () => ({ inputs: [], outputs: ["MACRO_GUIDES"] }),
    validateArtifact: (artifact, _config, ctx) => validateMacroArtifact(artifact, ctx, "plot"),
  },
  authored: {
    label: "主体空间导引",
    gate: { mandatory: false, strict: "G1" },
    ports: () => ({ inputs: [{ type: "ROLE_PALETTE" }, strictReference, styleReference, feedback], outputs: ["MACRO_GUIDES"] }),
    validateArtifact: (artifact, _config, ctx) => validateMacroArtifact(artifact, ctx),
  },
  interior: {
    label: "室内与动线导引",
    gate: { mandatory: false, strict: undefined },
    ports: config => ({ inputs: [required(config.basis === "macro" ? "MACRO_GUIDES" : "SHELL_LOCK"), { type: "ROLE_PALETTE" }],
      outputs: ["INTERIOR_GUIDES"] }),
    validateArtifact: (artifact, config, ctx) => validateInteriorArtifact(artifact, ctx, config.basis),
  },
} satisfies Record<LayoutMode, LayoutModePolicy>;

function readLayoutConfig(raw: unknown): LayoutConfig {
  const path = "layout.config";
  const value = record(raw, path, ["scope", "guides", "basis", "gate"]);
  const scope = choice(value.scope, path + ".scope", ["exterior", "interior"]);
  const guides = choice(value.guides, path + ".guides", ["plot", "authored"]);
  if (scope === "exterior" && value.basis !== undefined) invalid(path + ".basis", "requires an interior layout");
  const details = optionalFields(value, path, { gate: (raw, path) => choice(raw, path, ["human"]) });
  if (scope === "exterior") return Object.freeze({ scope, guides, ...details });
  if (guides === "plot") invalid(path + ".guides", "plot guides require an exterior layout");
  const basis = choice(value.basis, path + ".basis", ["macro", "shell", "imported"]);
  return Object.freeze({ scope, guides, basis, ...details });
}

export function validateMacroArtifact(artifact: unknown, ctx?: WorkflowArtifactValidationContext,
  guides: LayoutConfig["guides"] = "authored") {
  const value = readArtifactEnvelope(artifact, "macro", ctx, ["requiredBounds", "styleContext", "delivery"]);
  const { macro, delivery } = value;
  const size = ctx?.size;
  readOptional(delivery, "delivery", raw => validateWorkflowDelivery(raw, size));
  const validate = guides === "plot" ? validateWorkflowPlot : validateMacroSpatialSpec;
  validate(macro, size);
  readOptional(value.requiredBounds, "requiredBounds", (raw, path) => {
    const dimensions = ["width", "height", "length"] as const;
    const bounds = record(raw, path, dimensions);
    for (const dimension of dimensions) integer(bounds[dimension], path + "." + dimension, 1);
  });
  return artifact as Extract<LayoutArtifact, { macro: unknown }>;
}

export function validateInteriorArtifact(artifact: unknown, ctx?: WorkflowArtifactValidationContext,
  basis?: WorkflowInteriorBasis) {
  const { interior } = readArtifactEnvelope(artifact, "interior", ctx);
  if (ctx?.interior) validateInteriorLayoutSpec(interior, ctx.interior);
  else {
    // A live submission is checked above against its shell. The cold-read path checks the binding.
    const { baseMarker, permits } = interior as Record<string, unknown>;
    label(baseMarker, "interior.baseMarker");
    list(permits, "interior.permits", Infinity);
  }
  const result = artifact as Extract<LayoutArtifact, { interior: unknown }>;
  if (readOnlyInteriorBases.includes(basis) && result.interior.permits.length) {
    invalid("interior.permits", "requires an accepted owned shell");
  }
  return result;
}

function layoutGate(config: LayoutConfig): WorkflowModuleGate & { kind: "layout" } {
  return { kind: "layout", defaultBreakpoint: config.gate === "human", ...layoutModes[layoutMode(config)].gate };
}

function layoutContract({ instanceId, config, start = origin, shellMarker, guides, strictReference, catalogBuild,
  humanApproval = true, requiresHuman = humanApproval,
  approval = moduleApproval(layoutGate(config), { strict: strictReference, humanApproval }) }: WorkflowContractContext<LayoutConfig>) {
  const approve = approval === "G1" ? (requiresHuman
    ? { ...humanApprovalInput(["operation=G1", "camera", "confirmExpansion: boolean"], {
      source: "Align 3–8 camera anchors in Studio and review the current reference checks.",
    }), optional: ["additionalCameras: cover remaining checklist references", "budgets: match the locked G0 budgets"] }
    : automaticApproval("G1")) : requiresHuman ? humanApprovalInput() : automaticApproval();
  const step = { nodeId: instanceId, action: "execute" as const, ...(approval && { approve }) };
  const catalogHint = catalogBuild ? " For color bands or matching block forms, look up materials.gradient or materials.family." : "";
  if (config.scope === "exterior") {
    if (config.guides === "plot") {
      return { ...step, required: [], optional: [frontInput + " (default +z)", storeysInput, deliveryInput],
        hint: "The single mass guide covers the full current project, from 0 to size−1 on each axis. Set only orientation, storeys and delivery here. Choose an authored layout for a custom building outline. Build jobs can use the plot guide." + catalogHint,
        exampleInput: { macro: { front: "+z", storeys: [] } } };
    }
    return { ...step, required: [frontInput, "macro.guides[]: at least one mass or shell",
      "each guide: guideId, name, kind, boxes[] of inclusive {min,max} XYZ positions", storeysInput],
      optional: [deliveryInput, "macro.eaveY and macro.bays", "guide intent: zoneIntent, openingIntent, surfaceTreatment, symmetryIntent, roofProfile"],
      hint: "Name each building volume with a guideId. Use voxel.scope(guideId, callback) for local coordinates within the job's selected guide." + catalogHint,
      exampleInput: { macro: { front: "+z", guides: [{ guideId: "hall", name: "Hall", kind: "mass", boxes: [singleCell(start)] }], storeys: [] } } };
  }
  const reuseHint = " Reuse approved room and circulation guide IDs in interior build jobs.";
  if (config.basis === "imported") {
    return { ...step, required: [], exampleInput: {},
      hint: "Use the imported building's occupied bounds for a starter room, or supply interior with guides, entry, portals, clearances, mechanicalAxes and empty permits. Omit baseMarker to bind the imported shell." + reuseHint + catalogHint };
  }
  const envelope = buildingBoxes(guides);
  const outer = envelope.reduce<typeof envelope[number] | undefined>((last, box) => !last || box.max.z > last.max.z ? box : last, undefined);
  const entry = outer ? { x: Math.floor((outer.min.x + outer.max.x) / 2), y: Math.min(outer.min.y + 1, outer.max.y), z: outer.max.z } : start;
  const inside = outer ? { ...entry, z: Math.max(outer.min.z, entry.z - 1) } : entry;
  const usedIds = new Set(guides?.map(guide => guide.guideId));
  let opening = "entry";
  while (usedIds.has(opening)) opening += "-entry";
  const permitHint = config.basis === "shell"
    ? " Scope each permitted shell opening with an apertureId, hostPartId, boxes, purpose and the matching baseMarker."
    : " Leave permits empty for macro preplanning.";
  return { ...step, required: [config.basis === "macro" ? "interior.baseMarker: omit to bind the approved macro" : "interior.baseMarker: accepted shell marker",
    "interior.guides[]", "interior.entry: XYZ at an outside portal", "interior.portals[]: portalId, from, to, position, facing",
    "interior.clearances[]", "interior.mechanicalAxes[]", "interior.permits[]"],
    hint: "Connect the outside entry to the planned rooms and keep stairs and circulation clear." + permitHint + reuseHint + catalogHint,
    exampleInput: { interior: { ...(config.basis !== "macro" && shellMarker && { baseMarker: shellMarker }),
      guides: [{ guideId: opening, kind: "opening", name: "Entry", boxes: [singleCell(inside)] }], entry,
      portals: [{ portalId: "door", from: opening, to: "outside", position: entry, facing: "+z" }],
      clearances: [], mechanicalAxes: [], permits: [] } } };
}

export const layoutModule: WorkflowNodeModule<"layout", LayoutArtifact> = {
  typeId: "layout",
  libraryGroup: "规划导引",
  inputEditor: "layout",
  readConfig: readLayoutConfig,
  gate: layoutGate,
  ports: config => layoutModes[layoutMode(config)].ports(config),
  commands(config) {
    const gate = layoutGate(config);
    const approval = moduleApproval(gate, {});
    const human = approval ? [approval] : [];
    if (gate.strict) {
      return stageCapabilitiesWith([...human, gate.strict, "waive"], ["guides"], ["camera", gate.strict, "waive", "repair"]);
    }
    return stageCapabilitiesWith(human, ["guides"]);
  },
  validateArtifact: (artifact, config, ctx) => layoutModes[layoutMode(config)].validateArtifact(artifact, config, ctx),
  contract: layoutContract,
  projectArtifact: artifact => "interior" in artifact ? { interior: structuredClone(artifact.interior) }
    : { macro: structuredClone(artifact.macro), delivery: structuredClone(artifact.delivery ?? { kind: "structure" }) },
  label: config => layoutModes[layoutMode(config)].label,
};
