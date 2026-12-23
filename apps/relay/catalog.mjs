import { repairSceneExample, sceneIssue, sceneDiagnosticTools } from "./sceneDiagnostics.mjs";
import runtime from "./generated/catalog.runtime.json" with { type: "json" };
import { object, shapeError, validValue, violations } from "./schema.mjs";

const tools = new Map(runtime.tools.map(tool => [tool.name, tool]));
const bytes = new TextEncoder();
const domainPageSize = 16;
const actionPageSize = 6;
export const { promptTemplates, profiles } = runtime;
export const workflow = { version: runtime.version, limits: profiles.workflow.limits, prompt: promptTemplates.workflow };
export const relayLimits = profiles.relay;
export const imageResult = result => result.kind === "image" || result.kind === "images";
export const providerResultImageBytes = result => (result.imageLimit ? workflow.limits[result.imageLimit] : result.modelImageBytes) ?? 0;
export const safeArgumentShape = args => !shapeError(args);

export function isRenderInvocation(name, input) {
  return name === "scene_render" || name === "domain_call" && input?.domain === "site" && input.action === "render";
}

export function toolLeaf(id) {
  return typeof id === "string" && Object.hasOwn(runtime.leaves, id) ? runtime.leaves[id] : undefined;
}

export function resolveTool(leaf, args) {
  const variant = leaf.variants?.find(({ when }) => args[when.field] === when.equals);
  return variant ? { ...leaf, ...variant } : leaf;
}

function exposureArgs(entry, inputs) {
  const { exposure } = entry;
  return exposure.kind === "domain" ? { domain: exposure.domain, action: exposure.action, args: inputs } : inputs;
}

export function wireCall(entry, args) {
  return { name: entry.wire.name, arguments: exposureArgs(entry, args) };
}

function modelMembership(leaf, profile) {
  if (!profile) return true;
  if (profile === "workflow") return leaf.model.workflow !== undefined;
  if (profile === "materialOnly") return leaf.id === profiles.materialOnly.leaf;
  return leaf.model.general !== undefined;
}

function canOffer(leaf, { profile, context = {} }) {
  if (!modelMembership(leaf, profile)) return false;
  if (!profile) return true;
  const { allowImages = false, selection = false, usedView = false, allowBuildOperations = false } = context;
  const { model, result } = leaf;
  if (!allowImages && imageResult(result) || model.oneShotView && usedView ||
      model.selection && !selection || model.buildOperations && !allowBuildOperations) return false;
  return profile !== "reviewOnly" || leaf.id === "domain_call" || leaf.effect === "read" ||
    leaf.variants?.some(variant => variant.effect === "read");
}

function condition({ field, equals }) {
  return { properties: { [field]: { const: equals } }, required: [field] };
}

function modelSchema(leaf, profile) {
  const schema = leaf.wire.inputSchema;
  if (profile !== "reviewOnly" || leaf.id === "domain_call") return schema;
  const variants = leaf.variants ?? [];
  if (leaf.effect !== "read") {
    const reads = variants.filter(variant => variant.effect === "read");
    if (!reads.length) return;
    return { ...schema, allOf: [...schema.allOf ?? [], { anyOf: reads.map(({ when }) => condition(when)) }] };
  }
  const writes = variants.filter(variant => variant.effect !== "read");
  return writes.length ? { ...schema, allOf: [...schema.allOf ?? [], ...writes.map(({ when }) => ({ not: condition(when) }))] } : schema;
}

function wireGroup(name) {
  return tools.has(name) ? runtime.wireGroups[name].map(toolLeaf) : [];
}

const renderSources = new Map(wireGroup("scene_render").map(leaf => [leaf.wire.inputSchema.properties.source.const, leaf]));
const sceneRenderLeaf = renderSources.get("scene");
const sceneViewProperties = sceneRenderLeaf.wire.inputSchema.properties.view.properties;
const renderPreviewMessage = 'Use source: "scene" with revision, previewId and view.camera. Read scene_state for the revision.';
const renderHeadlineOrder = ["$.candidateId", "$.previewId", "$.revision", "$.opId", "$.view.direction", "$.view.width", "$.view.height", "$.view.section"];

function sceneCamera(direction) {
  return sceneViewProperties.camera.enum.includes(direction) ? direction : "front";
}

function renderPreviewExample(args) {
  const camera = sceneCamera(args.direction ?? args.view?.direction ?? args.view?.camera);
  return { ...sceneRenderLeaf.example, previewId: "preview-id", view: { camera } };
}

function renderRequest(input, options) {
  const request = { args: input, path: "$", open: false };
  const isObject = object(input);
  const args = isObject ? input : {};
  const hasSource = Object.hasOwn(args, "source");
  const source = hasSource ? args.source : undefined;
  const leaf = renderSources.get(source);
  if (leaf) return { ...request, leaf };

  const exampleLeaf = [...renderSources.values()].find(candidate => canOffer(candidate, options));
  if (!exampleLeaf) return unavailableTool("scene_render");
  if (!isObject) return { ...request, schema: tools.get("scene_render").inputSchema };
  const unsafe = shapeError(input);
  if (unsafe) return { error: details("scene_render", [unsafe], exampleLeaf) };
  const choices = [...renderSources.keys()];
  const message = `Choose a source (${choices.join(", ")}).`;
  if (source === "preview") {
    const error = issue("$.source", "enum", message + " " + renderPreviewMessage, choices);
    return { error: details("scene_render", [error], sceneRenderLeaf, renderPreviewExample(args)) };
  }
  const error = hasSource ? issue("$.source", "enum", message, choices) : issue("$.source", "required", message, "source");
  return { error: details("scene_render", [error], exampleLeaf) };
}

function branchMatches(leaf, args) {
  const { required, properties } = leaf.wire.inputSchema;
  return required.every(key => Object.hasOwn(args, key) && (properties[key]?.const === undefined || properties[key].const === args[key]))
    && (properties.edit?.properties.kind?.const === undefined || properties.edit.properties.kind.const === args.edit?.kind);
}

function selectBranch(group, args) {
  if (group.length === 1) return group[0];
  if (!object(args)) return;
  return group.find(leaf => branchMatches(leaf, args)) ??
    group.find(leaf => Object.keys(args).some(key => Object.hasOwn(leaf.wire.inputSchema.properties, key))) ??
    group[0];
}

function details(name, errors, leaf, example = leaf?.example) {
  const exposure = leaf?.exposure;
  const paths = keyword => errors.filter(error => error.keyword === keyword).map(error => error.fieldPath);
  return { tool: name ?? null, ...(exposure?.kind === "domain" && { domain: exposure.domain, action: exposure.action }),
    errors, missingRequired: paths("required"), unexpectedProperties: paths("additionalProperties"),
    example: leaf ? exposureArgs(leaf, example) : { domain: "project" } };
}

function issue(fieldPath, keyword, message, expected) {
  return { fieldPath, keyword, message, expected };
}

function schemaIssues(input, schema, open, path = "$") {
  const unsafe = shapeError(input, path);
  if (unsafe) return { errors: [unsafe], unsafe: true };
  const errors = [];
  for (const problem of violations(input, schema, open, path)) {
    errors.push(problem);
    if (errors.length === 32) break;
  }
  return { errors };
}

function renderSectionRepair(error, leaf) {
  if (error.fieldPath === "$.view.section" && error.keyword === "oneOf") {
    return {
      error: { ...error, message: "Use {axis, value} with axis x, y or z and a nonnegative integer value, or {from, to} with {x, y, z} objects." },
      example: { ...leaf.example, view: { section: { axis: "x", value: 0 } } },
    };
  }
}

function renderViewRepair(error, view, leaf) {
  if (error.fieldPath === "$.view.direction" && Object.hasOwn(view, "direction")) {
    return {
      error: { ...error, message: "Use view.camera to choose a named view." },
      example: { ...leaf.example, view: { camera: sceneCamera(view.direction) } },
    };
  }
  const field = ["width", "height"].find(field => error.fieldPath === "$.view." + field);
  if (field && error.keyword !== "additionalProperties") {
    const { minimum, maximum } = sceneViewProperties[field];
    return {
      error: { ...error, message: `Use an integer from ${minimum}–${maximum}.` },
      example: { ...leaf.example, view: { [field]: minimum } },
    };
  }
  return renderSectionRepair(error, leaf);
}

function renderDownloadIssue(args) {
  return Object.hasOwn(args, "download") && args.download === true
    ? issue("$.opId", "required", "Supply an opId for download: true.", "opId")
    : issue("$.opId", "not", "opId is only for download: true. Omit it for a read.", false);
}

function renderRepair(error, args, leaf) {
  const { fieldPath, keyword } = error;
  if (fieldPath === "$.previewId" && args.source === "direction") {
    return { error: { ...error, message: renderPreviewMessage }, example: renderPreviewExample(args) };
  }
  if (fieldPath === "$.revision" && keyword === "required") {
    return { error: { ...error, message: "Read scene_state and supply its current revision." }, example: leaf.example };
  }
  if (fieldPath === "$" && keyword === "anyOf" && leaf.wire.inputSchema.properties.download) {
    return { error: renderDownloadIssue(args), example: leaf.example };
  }
  if (leaf === sceneRenderLeaf && object(args.view)) return renderViewRepair(error, args.view, leaf);
}

function renderArgumentError(args, errors, leaf) {
  const formatted = errors.map(error => sceneIssue(error, args, leaf, sceneRenderLeaf, renderRepair));
  const repairs = new Map(formatted.filter(item => item.example).map(item => [item.error.fieldPath, item]));
  const headline = renderHeadlineOrder.map(path => repairs.get(path)).find(Boolean);
  if (headline) {
    formatted.splice(formatted.indexOf(headline), 1);
    formatted.unshift(headline);
  }
  const view = {
    ...headline?.example.view,
    ...repairs.get("$.view.direction")?.example.view,
    ...repairs.get("$.view.section")?.example.view,
  };
  const example = Object.keys(view).length ? { ...headline.example, view } : headline?.example;
  return details(leaf.wire.name, formatted.map(item => item.error), leaf, repairSceneExample(args, leaf, sceneRenderLeaf, example));
}

function invocationErrorDetails(name, args, errors, leaf, unsafe) {
  return sceneDiagnosticTools.has(name) && !unsafe ? renderArgumentError(args, errors, leaf) : details(name, errors, leaf);
}

function unavailableTool(name) {
  return { error: details(name, [issue("$.name", "enum", "Use an available tool.", "domain_describe")]) };
}

function requestCoreLeaf(name, group, input, options) {
  if (name === "scene_render") return renderRequest(input, options);
  return { leaf: selectBranch(group, input), schema: tools.get(name).inputSchema, args: input, path: "$", open: false };
}

function requestLeaf(name, input, options) {
  const group = wireGroup(name);
  if (!group.length) return { error: details(name, [issue("$.name", "enum", "Use an advertised tool.", "tools/list")]) };
  if (name !== "domain_call") return requestCoreLeaf(name, group, input, options);
  const envelope = group[0];
  const { errors } = schemaIssues(input, envelope.wire.inputSchema, true);
  if (errors.length) return { error: details(name, errors, envelope) };
  const leaf = toolLeaf(input.domain + "." + input.action);
  if (leaf?.exposure.kind !== "domain" || !canOffer(leaf, options)) {
    return { error: details(name, [issue("$.action", "enum", "Discover an available action with domain_describe.", "domain_describe")]) };
  }
  return { leaf, args: input.args, path: "$.args", open: leaf.exposure.domain === "workflow" };
}

export function resolveInvocation(name, input, options = {}) {
  const request = requestLeaf(name, input, options);
  if (request.error) return request;
  const { leaf: definition, schema, args, path, open } = request;
  if (!definition) return { error: details(name, schemaIssues(input, schema, open).errors, wireGroup(name)[0]) };
  if (!canOffer(definition, options)) return unavailableTool(name);
  const leaf = resolveTool(definition, object(args) ? args : {});
  const { errors, unsafe } = schemaIssues(args, options.profile ? modelSchema(definition, options.profile) : definition.wire.inputSchema, open, path);
  const max = options.profile ? Math.min(leaf.inputBudget, argumentBudget(leaf, options.profile)) : leaf.inputBudget;
  if (!errors.length && bytes.encode(JSON.stringify(input)).length > max) errors.push(issue(path, "maxBytes", "Arguments exceed the input budget.", max));
  if (errors.length) return { leaf, error: invocationErrorDetails(name, args, errors, definition, unsafe) };
  return { leaf, args, name, input };
}

export function argumentBudget(leaf, profile) {
  if (profile !== "workflow") return leaf.model.argumentBytes ?? profiles.general.argumentBytes;
  return leaf.effect === "read" ? workflow.limits.readBytes : workflow.limits.argumentBytes;
}

function profileDescription(profile, id, description) {
  return profiles[profile]?.descriptions?.[id] ?? description;
}

export function providerTools(profile, context = {}) {
  const names = profile === "materialOnly" ? [profiles.materialOnly.tool] :
    profile === "workflow" ? profiles.workflow.tools : profiles.general.tools;
  const offered = new Map();
  for (const name of names) {
    const available = wireGroup(name).filter(leaf => canOffer(leaf, { profile, context }));
    if (!available.length) continue;
    const leaf = available[0];
    const candidates = available.map(item => modelSchema(item, profile));
    const base = tools.get(name);
    const description = profile === "materialOnly" ? "Preview replacing one material in the active selection." : profileDescription(profile, name, base.description);
    const parameters = profile === "materialOnly" ? leaf.model.materialInput : candidates.length === 1 ? candidates[0] :
      { ...base.inputSchema, oneOf: candidates };
    offered.set(name, { leaf, profile, context, tool: { type: "function", function: { name, description, parameters } } });
  }
  return offered;
}

export function validModelArguments(offered, args) {
  return offered.profile === "materialOnly" ? validValue(args, offered.tool.function.parameters) :
    !resolveInvocation(offered.tool.function.name, args, { profile: offered.profile, context: offered.context }).error;
}

export function bindProviderProposal(input, supplied) {
  const leaf = toolLeaf(profiles.materialOnly.leaf);
  if (!validValue(input, leaf.model.materialInput)) return;
  const args = { opId: supplied.opId, guards: supplied.guards, edit: { kind: "material", ...input } };
  if (validValue(args, leaf.wire.inputSchema)) return wireCall(leaf, args);
}

function page(items, key, cursor, size) {
  const prefix = runtime.sourceSha256.slice(0, 12) + ":" + key + ":";
  const tail = cursor?.slice(prefix.length);
  const start = cursor === undefined ? 0 : cursor.startsWith(prefix) && /^[1-9][0-9]*$/.test(tail) ? Number(tail) : -1;
  if (start < 0 || start !== 0 && start >= items.length) return { error: { code: "invalid_cursor", message: "Restart discovery for this domain." } };
  const next = start + size;
  return { items: items.slice(start, next), ...(next < items.length && { nextCursor: prefix + next }) };
}

function actionSummary(leaf, profile) {
  return { action: leaf.exposure.action, description: profileDescription(profile, leaf.id, leaf.wire.description), effect: leaf.effect,
    ...(leaf.model.confirm && { confirmation: "studio" }),
    variants: leaf.variants?.map(({ when, effect }) => ({ when, effect })),
    required: leaf.wire.inputSchema.required, optional: Object.keys(leaf.wire.inputSchema.properties).filter(key => !leaf.wire.inputSchema.required.includes(key)) };
}

export function describeDomain(input, options = {}) {
  const { domain, action, cursor } = input;
  const visible = Object.values(runtime.leaves).filter(leaf => leaf.exposure.kind === "domain" && canOffer(leaf, options));
  const availableDomains = Object.entries(runtime.domains).filter(([id]) => visible.some(leaf => leaf.exposure.domain === id));
  if (domain === undefined) return { version: runtime.version,
    ...page(availableDomains.map(([domain, description]) => ({ domain, description: profileDescription(options.profile, domain, description) })), "*", cursor, domainPageSize) };
  const actions = visible.filter(leaf => leaf.exposure.domain === domain);
  if (actions.length === 0) return unavailable();
  if (action === undefined) return { version: runtime.version, domain, ...page(actions.map(leaf => actionSummary(leaf, options.profile)), domain, cursor, actionPageSize) };
  const leaf = actions.find(leaf => leaf.exposure.action === action);
  if (!leaf) return unavailable();
  const example = options.profile === "reviewOnly" ? leaf.variants?.find(variant => variant.effect === "read")?.example ?? leaf.example : leaf.example;
  return { version: runtime.version, domain, ...actionSummary(leaf, options.profile), inputSchema: modelSchema(leaf, options.profile), result: leaf.result,
    limits: { argumentBytes: options.profile ? argumentBudget(leaf, options.profile) : leaf.inputBudget, resultBytes: leaf.resultBudget,
      timeoutMs: leaf.timeout === "long" ? relayLimits.longRequestMs : relayLimits.requestMs }, example: wireCall(leaf, example) };
}

function unavailable() {
  return { error: { code: "action_unavailable", message: "Call domain_describe to discover available domains and actions." } };
}
