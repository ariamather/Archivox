import { workflowModuleRegistry } from "../workflowModules/registry.ts";
import type { WorkflowInstanceId, WorkflowTypeId } from "../workflowModules/types.ts";
import { skillContentHash, validateGuidanceLibrary, type GuidanceNodeDraft, type GuidanceSkill } from "./guidance.ts";
import definitions from "./builtins.json" with { type: "json" };
import historicalDefinitions from "./historical-builtins.json" with { type: "json" };

export interface BuiltinGuidanceSkill extends Readonly<GuidanceSkill> {
  readonly defaultNodeTypes: readonly WorkflowTypeId[];
}

let cachedSkills: Promise<readonly BuiltinGuidanceSkill[]> | undefined;
let cachedHistoricalSkills: Promise<readonly Readonly<GuidanceSkill>[]> | undefined;

export function isBuiltinSkillId(skillId: string): boolean {
  return definitions.some(definition => definition.skillId === skillId);
}

async function hashSkill(text: Omit<GuidanceSkill, "contentHash">): Promise<GuidanceSkill> {
  return { ...text, contentHash: await skillContentHash(text) };
}

async function loadBuiltinSkills(): Promise<readonly BuiltinGuidanceSkill[]> {
  const skills = await Promise.all(definitions.map(async ({ defaultNodeTypes, ...text }) =>
    ({ ...await hashSkill(text), defaultNodeTypes })));
  validateGuidanceLibrary(skills.map(({ defaultNodeTypes, ...skill }) => skill));
  return Object.freeze(skills.map(({ defaultNodeTypes, ...skill }) => Object.freeze({
    ...skill, defaultNodeTypes: Object.freeze(defaultNodeTypes.map(typeId => {
      if (!Object.hasOwn(workflowModuleRegistry, typeId)) throw new Error(`Unknown builtin guidance node type: ${typeId}`);
      return typeId as WorkflowTypeId;
    })),
  })));
}

export function builtinGuidanceSkills(): Promise<readonly BuiltinGuidanceSkill[]> {
  return cachedSkills ??= loadBuiltinSkills();
}

/** Embedded bodies for existing content-addressed pins and user skills sharing their text. */
export function historicalBuiltinGuidanceSkills(): Promise<readonly Readonly<GuidanceSkill>[]> {
  return cachedHistoricalSkills ??= Promise.all(historicalDefinitions.map(async definition => {
    const skill = await hashSkill(definition);
    validateGuidanceLibrary([skill]);
    return Object.freeze(skill);
  })).then(skills => Object.freeze(skills));
}

export function defaultNodeDraftFor(typeId: WorkflowTypeId, builtins: readonly BuiltinGuidanceSkill[]): GuidanceNodeDraft {
  const skills = builtins.filter(skill => skill.defaultNodeTypes.includes(typeId))
    .map(({ skillId, contentHash, name }) => ({ skillId, contentHash, name }));
  return { additionalInstructions: "", skills };
}

export function resolveNodeGuidanceDraft(nodes: Partial<Record<WorkflowInstanceId, GuidanceNodeDraft>>, nodeId: WorkflowInstanceId,
  typeId: WorkflowTypeId, builtins: readonly BuiltinGuidanceSkill[]): GuidanceNodeDraft {
  const saved = Object.hasOwn(nodes, nodeId) ? nodes[nodeId] : undefined;
  return saved ?? defaultNodeDraftFor(typeId, builtins);
}
