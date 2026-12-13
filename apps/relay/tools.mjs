import catalog from "./generated/catalog.runtime.json" with { type: "json" };
import { resolveInvocation } from "./catalog.mjs";

export { object, validValue } from "./schema.mjs";
export const { tools } = catalog;

export function validArguments(name, args) {
  return !resolveInvocation(name, args).error;
}

export function argumentErrorDetails(name, args) {
  return resolveInvocation(name, args).error;
}
