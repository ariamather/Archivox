import type { Position, SceneBlock } from "../../../packages/core/src/index.ts";
import { formatBlockState, parseBlockState } from "../../../packages/mod-resources/src/blockstates.ts";

export function paintBlock(position: Position, state: string, existing?: SceneBlock): SceneBlock {
  if (existing?.state === state) return { ...existing, ...position };
  if (existing && !state.startsWith("minecraft:")) {
    const before = parseBlockState(existing.state);
    const applied = parseBlockState(state);
    if (before && applied && before.id === applied.id) {
      const properties = { ...before.properties, ...applied.properties };
      return { ...existing, ...position, state: formatBlockState(before.id, properties, existing.state) };
    }
  }
  return { ...position, state };
}
