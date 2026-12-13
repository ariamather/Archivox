const types = {
  object, array: Array.isArray, integer: Number.isSafeInteger, number: Number.isFinite,
  string: value => typeof value === "string", boolean: value => typeof value === "boolean", null: value => value === null,
};

export function* violations(value, spec, open, fieldPath) {
  const error = (keyword, message, expected = spec[keyword]) => ({ fieldPath, keyword, message, expected });
  const type = [spec.type].flat().find(name => types[name]?.(value));
  if (spec.type && !type) {
    yield error("type", "Expected " + spec.type);
    return;
  }
  if (Object.hasOwn(spec, "const") && value !== spec.const) yield error("const", "Use the required value.");
  if (spec.oneOf && spec.oneOf.filter(branch => matches(value, branch, open)).length !== 1) {
    yield error("oneOf", "Use exactly one of the supported argument shapes.");
  }
  if (spec.enum && !spec.enum.includes(value)) yield error("enum", "Choose one of the allowed values.");
  if (spec.pattern && !new RegExp(spec.pattern).test(value)) yield error("pattern", spec.description ?? "Use the specified format.");
  for (const branch of spec.allOf ?? []) yield* violations(value, branch, open, fieldPath);
  if (spec.anyOf && !spec.anyOf.some(branch => matches(value, branch, open))) {
    // Prefer the matching type's field-level explanation (e.g. an invalid spawn object or tour).
    const matching = spec.anyOf.find(branch => types[branch.type]?.(value));
    if (matching) yield* violations(value, matching, open, fieldPath);
    yield error("anyOf", "Use one of the supported argument shapes.");
  }
  if (spec.not && matches(value, spec.not, open)) yield error("not", "This combination of fields is unavailable.");
  if (spec.required && !object(value)) { yield error("required", "Expected an object with the required fields."); return; }
  for (const key of spec.required ?? []) {
    if (!Object.hasOwn(value, key)) yield { ...error("required", "Supply this field.", key), fieldPath: fieldPath + "." + key };
  }
  if (object(value)) {
    if (type === "object") yield* bounds(Object.keys(value).length, spec, "minProperties", "maxProperties", error);
    for (const [key, item] of Object.entries(value)) {
      const path = fieldPath + "." + key;
      const property = Object.hasOwn(spec.properties ?? {}, key) ? spec.properties[key] : undefined;
      const pattern = Object.entries(spec.patternProperties ?? {}).find(([pattern]) => new RegExp(pattern).test(key));
      const rule = property ?? pattern?.[1] ?? spec.additionalProperties;
      if (key === "__proto__" || type === "object" && !(rule === true ? open : rule)) {
        yield { fieldPath: path, keyword: "additionalProperties", message: "Remove this property.", expected: false };
      } else if (object(rule)) yield* violations(item, rule, open, path);
    }
  } else if (type === "array") {
    yield* bounds(value.length, spec, "minItems", "maxItems", error);
    if (spec.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) yield error("uniqueItems", "Use distinct items.");
    for (const [index, item] of value.entries()) yield* violations(item, spec.items, open, fieldPath + "[" + index + "]");
  } else if (type === "string") yield* bounds(value.length, spec, "minLength", "maxLength", error);
  else if (type === "integer" || type === "number") yield* bounds(value, spec, "minimum", "maximum", error);
}

function* bounds(value, spec, min, max, error) {
  if (value < spec[min]) yield error(min, "Below the allowed minimum.");
  if (value > spec[max]) yield error(max, "Above the allowed maximum.");
}

const matches = (value, spec, open) => violations(value, spec, open, "$").next().done;
export const validValue = (value, spec, open = false) => !shapeError(value) && matches(value, spec, open);

export function shapeError(value, fieldPath = "$", depth = 0) {
  if (depth > 64) return { fieldPath, keyword: "maxDepth", message: "Narrow this argument.", expected: 64 };
  if (value === null || typeof value !== "object") return;
  const array = Array.isArray(value);
  for (const [key, item] of Object.entries(value)) {
    const path = fieldPath + (array ? "[" + key + "]" : "." + key);
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return { fieldPath: path, keyword: "additionalProperties", message: "Remove this property.", expected: false };
    }
    const error = shapeError(item, path, depth + 1);
    if (error) return error;
  }
}

export function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
