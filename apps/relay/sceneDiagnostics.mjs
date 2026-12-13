import { object, validValue } from "./schema.mjs";

export const sceneDiagnosticTools = new Set(["scene_render", "scene_inspect"]);
const targetMessage = "Supply revision with optional previewId, or candidateId alone.";
const inspectTargetMessage = "Use {} for the current confirmed scene, or supply revision with optional previewId or candidateId alone.";

const entryRoute = { name: "Entry", from: { x: 0, y: 1, z: 0 }, to: { x: 1, y: 1, z: 0 } };

function inspectRouteIssue(error, leaf) {
  if (leaf.id !== "scene_inspect") return;
  const { fieldPath } = error;
  if (fieldPath === "$.routes") return { error: { ...error, message: "Supply an array of at most 16 routes." } };
  if (!fieldPath.startsWith("$.routes[")) return;
  let message = "Supply each route as an object with name, from and to.";
  if (/^\$\.routes\[\d+\]\.name$/.test(fieldPath)) message = "Supply a route name of 1 to 80 characters.";
  if (/^\$\.routes\[\d+\]\.(from|to)(\.|$)/.test(fieldPath)) {
    message = "Supply route feet as {x, y, z} with three nonnegative integer coordinates.";
  }
  return { error: { ...error, message } };
}

function targetIssue(error, args, leaf, sceneRenderLeaf) {
  const { fieldPath, keyword, expected } = error;
  const wrongSource = fieldPath === "$.candidateId" && keyword === "additionalProperties";
  const exclusive = fieldPath === "$" && (keyword === "oneOf" ||
    keyword === "not" && expected.required.includes("candidateId"));
  if (!wrongSource && !exclusive) return;
  const path = Object.hasOwn(args, "candidateId") ? "$.candidateId" : "$.revision";
  const example = wrongSource ? sceneRenderLeaf.example : leaf.example;
  const message = leaf.id === "scene_inspect" ? inspectTargetMessage : targetMessage;
  return { error: { ...error, fieldPath: path, message }, example };
}

export function sceneIssue(error, args, leaf, sceneRenderLeaf, renderRepair) {
  return inspectRouteIssue(error, leaf) ?? targetIssue(error, args, leaf, sceneRenderLeaf) ?? renderRepair(error, args, leaf) ?? { error };
}

function repairRoutes(routes, schema) {
  if (routes === undefined || !schema) return {};
  return { routes: validValue(routes, schema) ? routes : [entryRoute] };
}

// Keep the caller's usable target and framing in repairs, including a switch to source "scene".
export function repairSceneExample(args, leaf, sceneRenderLeaf, example = leaf.example) {
  if (!object(args)) return example;
  const scene = example.source === "scene" ? sceneRenderLeaf : leaf;
  const props = scene.wire.inputSchema.properties;
  const repaired = { ...example };
  if (props.candidateId && validValue(args.candidateId, props.candidateId)) {
    delete repaired.revision;
    delete repaired.previewId;
    repaired.candidateId = args.candidateId;
  } else {
    if (props.revision && validValue(args.revision, props.revision)) repaired.revision = args.revision;
    if (leaf.id === scene.id && props.previewId && validValue(args.previewId, props.previewId)) repaired.previewId = args.previewId;
  }
  if (props.view && object(args.view)) {
    const fields = Object.entries(args.view).filter(([key, value]) =>
      Object.hasOwn(props.view.properties, key) && validValue(value, props.view.properties[key]));
    if (fields.length) repaired.view = { ...Object.fromEntries(fields), ...repaired.view };
  }
  return { ...repaired, ...repairRoutes(args.routes, props.routes) };
}
