import assert from "node:assert/strict";
import { object } from "../schema.mjs";

const types = new Set(["object", "array", "integer", "number", "boolean", "string", "null"]);
const bounds = ["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties", "minimum", "maximum"];
const keywords = new Set(["type", "description", "enum", "const", "pattern", "properties", "patternProperties",
  "additionalProperties", "required", "items", "allOf", "anyOf", "oneOf", "not", "uniqueItems", ...bounds]);

export function compileSchema(schema, definitions, path = "$", refs = []) {
  assert.ok(object(schema), `${path} must be a schema object`);
  if (Object.hasOwn(schema, "$ref")) {
    const [, name] = /^#\/definitions\/([a-zA-Z0-9_]+)$/.exec(schema.$ref) ?? [];
    assert.ok(Object.keys(schema).length === 1 && Object.hasOwn(definitions, name), `Invalid reference at ${path}`);
    assert.ok(!refs.includes(name), `Cyclic schema reference at ${path}: ${[...refs, name].join(" -> ")}`);
    return compileSchema(definitions[name], definitions, path, [...refs, name]);
  }
  return Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    const location = `${path}.${key}`;
    assert.ok(keywords.has(key), `Unknown schema keyword at ${location}`);
    const child = (item, suffix = "") => compileSchema(item, definitions, location + suffix, refs);
    if (key === "properties" || key === "patternProperties") {
      assert.ok(object(value), `Expected a schema map at ${location}`);
      value = Object.fromEntries(Object.entries(value).map(([name, rule]) => {
        if (key === "patternProperties") new RegExp(name);
        return [name, child(rule, `.${name}`)];
      }));
    }
    if (["allOf", "anyOf", "oneOf"].includes(key)) {
      assert.ok(Array.isArray(value) && value.length > 0, `Expected schema branches at ${location}`);
      value = value.map((item, i) => child(item, `[${i}]`));
    }
    if (key === "items" || key === "not" || key === "additionalProperties" && typeof value !== "boolean") value = child(value);
    if (key === "pattern") {
      assert.equal(typeof value, "string", location);
      new RegExp(value);
    }
    if (key === "type") assert.ok([value].flat().length && [value].flat().every(type => types.has(type)), location);
    if (key === "required") assert.ok(Array.isArray(value) && new Set(value).size === value.length && value.every(name => typeof name === "string"), location);
    if (key === "enum") assert.ok(Array.isArray(value) && value.length > 0 && value.every(item => item === null || typeof item !== "object"), location);
    if (key === "const") assert.ok(value === null || typeof value !== "object", location);
    if (key === "uniqueItems") assert.equal(typeof value, "boolean", location);
    if (bounds.includes(key)) assert.ok(Number.isFinite(value) && (["minimum", "maximum"].includes(key) || Number.isSafeInteger(value) && value >= 0), location);
    return [key, value];
  }));
}
