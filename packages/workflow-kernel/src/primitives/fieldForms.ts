import type { Position } from "../../../core/src/parts.ts";
import { ownValue } from "../../../mod-resources/src/blockstates.ts";
import { programCache } from "../agentProgramsModel.ts";
import { blockCatalogData } from "../blockCatalogData.ts";
import { isFullFieldSeal, knownFieldShape, type FieldFormMaterials } from "./fieldFormMaterials.ts";

export type FieldFormSamples = readonly [number, number, number, number];
type FieldFace = "top" | "bottom";
export type FieldFormSite = Readonly<{ position: Position; face: FieldFace; approved: boolean; target: FieldFormSamples;
  backing?: Readonly<{ position: Position; state: string }> }>;
export type FieldFormPlan = Readonly<{ state: string; changed: boolean;
  reason: "form" | "unapproved" | "backing" | "unavailable" | "no_improvement";
  tested: number; error: number; fullError: number }>;

// X and Z in the collision model start at the west and north block faces.
const offsets = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]] as const;
const sampleIndices = [0, 1, 2, 3] as const;
const maxAlternatives = 5;

const localSamples = programCache(state => {
  const shape = knownFieldShape(state);
  if (!shape) return null;
  const top: [number, number, number, number] = [-Infinity, -Infinity, -Infinity, -Infinity];
  const bottom: [number, number, number, number] = [Infinity, Infinity, Infinity, Infinity];
  for (const i of sampleIndices) {
    const [x, z] = offsets[i];
    for (const { min, max } of shape.walkBoxes) {
      if (x < min.x || x >= max.x || z < min.z || z >= max.z) continue;
      top[i] = Math.max(top[i], max.y);
      bottom[i] = Math.min(bottom[i], min.y);
    }
  }
  return top.every(Number.isFinite) ? { top, bottom } : null;
});

/** Samples the analytic final state, including the changed quadrant of a connected stair. */
export function sampleFieldForm(state: string, y: number, face: FieldFace): FieldFormSamples | undefined {
  const local = localSamples(state)?.[face];
  if (local) return [local[0] + y, local[1] + y, local[2] + y, local[3] + y];
}

export function fieldFormError(actual: FieldFormSamples, target: FieldFormSamples): number {
  return sampleIndices.reduce<number>((sum, index) => sum + Math.abs(actual[index] - target[index]), 0) / 4;
}

export function fullFieldFormError(y: number, face: FieldFace, target: FieldFormSamples): number {
  const height = y + Number(face === "top");
  return fieldFormError([height, height, height, height], target);
}

export function fieldFormImproves(error: number, reference: number): boolean {
  return error < reference - 1e-9;
}

function approvedCandidate(state: string, face: FieldFace) {
  const shape = knownFieldShape(state);
  if (!shape || shape.properties.waterlogged !== "false") return false;
  const form = ownValue(blockCatalogData.members, shape.id.slice("minecraft:".length))?.[1];
  const half = face === "top" ? "bottom" : "top";
  return form === "slab" ? shape.properties.type === half
    : form === "stairs" && shape.properties.half === half && shape.properties.shape === "straight";
}

function hasBacking({ position, face, backing }: FieldFormSite) {
  return backing !== undefined && backing.position.x === position.x && backing.position.z === position.z &&
    backing.position.y === position.y + (face === "top" ? -1 : 1) && isFullFieldSeal(backing.state);
}

/** Choose a partial shape only in an approved exterior slot with separately retained backing. */
export function planFieldForm(site: FieldFormSite, forms: FieldFormMaterials): FieldFormPlan {
  const { position, face, target } = site;
  if (!sampleIndices.every(index => Number.isFinite(target[index]))) throw new RangeError("Field form targets need four finite heights.");
  const fullError = fullFieldFormError(position.y, face, target);
  const fallback = (reason: FieldFormPlan["reason"], tested = 0): FieldFormPlan =>
    ({ state: forms.full, changed: false, reason, tested, error: fullError, fullError });
  if (!site.approved) return fallback("unapproved");
  if (!hasBacking(site)) return fallback("backing");
  const alternatives = forms[face];
  if (alternatives.length > maxAlternatives) throw new RangeError(`Field forms exceed ${maxAlternatives} alternatives per cell.`);
  let state = forms.full, error = fullError, tested = 0, legal = 0;
  for (const candidate of alternatives) {
    tested++;
    if (!approvedCandidate(candidate, face)) continue;
    const actual = sampleFieldForm(candidate, position.y, face);
    if (!actual) continue;
    legal++;
    const nextError = fieldFormError(actual, target);
    if (!fieldFormImproves(nextError, error)) continue;
    state = candidate;
    error = nextError;
  }
  if (state === forms.full) return fallback(legal ? "no_improvement" : "unavailable", tested);
  return { state, changed: true, reason: "form", tested, error, fullError };
}
