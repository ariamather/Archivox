import { MAX_V6_REFERENCE_DEPTH, WEB_V6_FILE_LIMITS } from "./v6Container.ts";

// Only the materializing DTO adapter uses this budget. Native record pins keep their own limits.
export const portableResidentBytes = Number(WEB_V6_FILE_LIMITS.maxFileBytes);

export function portableBudget(signal?: AbortSignal) {
  let remaining = portableResidentBytes;

  function charge(bytes: number) {
    signal?.throwIfAborted();
    if (bytes > remaining) throw new RangeError("PortableProject memory budget exceeded; use the v6 record interface");
    remaining -= bytes;
  }

  function value(input: unknown, depth = 0): void {
    if (depth > MAX_V6_REFERENCE_DEPTH) throw new RangeError("PortableProject value exceeds the v6 depth limit");
    if (typeof input === "string") charge(2 * input.length);
    else if (input instanceof Uint8Array) charge(input.byteLength);
    else if (Array.isArray(input)) {
      charge(32 + 8 * input.length);
      for (const item of input) value(item, depth + 1);
    } else if (input !== null && typeof input === "object") {
      charge(48);
      for (const [key, item] of Object.entries(input)) {
        charge(16 + 2 * key.length);
        value(item, depth + 1);
      }
    }
  }

  return { charge, value };
}

export type PortableBudget = ReturnType<typeof portableBudget>;
