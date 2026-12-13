import type { MacroSpatialSpec } from "../../core/src/workflow.ts";
import { loftProfileBudget } from "../../core/src/workflowGuideProfiles.ts";
import { validateMacroSpatialSpec } from "../../core/src/workflowPlanning.ts";
import { maxPlotAxis } from "../../agent-tools/src/build-limits.ts";

export type ScopedProgramOptions = {
  autoConnect: boolean;
  allowOverwriteUnowned: boolean;
  macro?: MacroSpatialSpec;
  guideId?: string;
  materials?: Record<string, string>;
};

const maxProgramOptionCharacters = 160_000;
const programGeometryLimit = { width: maxPlotAxis, height: maxPlotAxis, length: maxPlotAxis };

/** Validate the replayable inputs independently of the scene that may later host them. */
export function readScopedProgramOptions(value: unknown): ScopedProgramOptions {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some(key => !["autoConnect", "allowOverwriteUnowned", "macro", "guideId", "materials"].includes(key))) {
    throw new TypeError("Invalid scoped_v2 recipe options.");
  }
  const { autoConnect = false, allowOverwriteUnowned = false, macro, guideId, materials } = value as Record<string, unknown>;
  if (typeof autoConnect !== "boolean" || typeof allowOverwriteUnowned !== "boolean") {
    throw new TypeError("autoConnect and allowOverwriteUnowned must be booleans.");
  }
  if (JSON.stringify(value).length > maxProgramOptionCharacters) throw new RangeError("Construction options exceed the text budget.");
  let geometry: Pick<ScopedProgramOptions, "macro" | "guideId"> = {};
  if (macro !== undefined || guideId !== undefined) {
    if (typeof guideId !== "string" || !guideId.trim() || guideId.length > 256 || guideId.includes("\0")) {
      throw new TypeError("Supply a guideId from the macro plan.");
    }
    const plan = validateMacroSpatialSpec(macro, programGeometryLimit, loftProfileBudget("macro", 4096, 8_000_000));
    if (!plan.guides.some(guide => guide.guideId === guideId)) throw new RangeError(`Unknown target guide ${guideId}.`);
    geometry = { macro: plan, guideId };
  }
  let choices: Record<string, string> | undefined;
  if (materials !== undefined) {
    if (!materials || typeof materials !== "object" || Array.isArray(materials)) throw new TypeError("Expected material role choices.");
    const entries = Object.entries(materials);
    if (entries.length > 64 || entries.some(([role, state]) => !/^@[a-z][a-z0-9_-]{0,47}$/u.test(role) ||
        typeof state !== "string" || state.length > 512 || state.includes("\0") || !/^[a-z0-9_.-]+:[a-z0-9/_.-]+(?:$|\[)/u.test(state))) {
      throw new TypeError("Supply at most 64 material roles with valid block states.");
    }
    choices = Object.fromEntries(entries);
  }
  return { autoConnect, allowOverwriteUnowned, ...geometry, ...(choices && { materials: choices }) };
}
