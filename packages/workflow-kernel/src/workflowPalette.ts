import { digestWorkflowJson } from "./workflowDigest.ts";
import type { RolePaletteBinding, SemanticPlan } from "../../core/src/workflow.ts";
import { compareWorkflowText, list } from "../../core/src/workflowGeometry.ts";
import { materialRole, materialRoleLimit } from "../../core/src/workflowModules/shared.ts";
import { normalizeBuildBlockState, type BuildBlockCatalog } from "../../agent-tools/src/build-operations.ts";
import { blockState, stateParts } from "../../schematic/src/exchange-common.ts";
import { assertOccupiedCopycatByte } from "../../mod-resources/src/template-profiles.ts";
import { blockCatalogData } from "./blockCatalogData.ts";
import { getAgentBlockFamily, isLocalFullCube, materialBlockId, readAgentVoxelPalette } from "./agentMaterialsCatalog.ts";

const vanilla = Object.freeze({}) as BuildBlockCatalog;
const catalogHashes = new WeakMap<BuildBlockCatalog, Promise<string>>();
export const roleFormNames = ["block", "stairs", "slab", "wall"] as const;

function compareKeys([left]: readonly [string, ...unknown[]], [right]: readonly [string, ...unknown[]]) {
  return compareWorkflowText(left, right);
}

function ordered<T>(record: Readonly<Record<string, T>> = {}) {
  return Object.entries(record).sort(compareKeys);
}

export function workflowCatalogFingerprint(catalog: BuildBlockCatalog = vanilla) {
  const cached = catalogHashes.get(catalog);
  if (cached) return cached;
  const entries = readAgentVoxelPalette(catalog).map(({ id, states, defaults, color }): [string, ...unknown[]] => [
    id, ordered(states), ordered(defaults), color, catalog[id]?.family ?? null, catalog[id]?.form ?? null,
    ...(catalog[id]?.rotationCycles?.length ? [catalog[id].rotationCycles] : []),
    ...(id.startsWith("create:") && catalog[id]?.status !== "registry" ? ["asset"] : []),
    // Writable mod IDs are namespaced. Record both values so legacy modded bindings require a rebind.
    // Bundled vanilla rows already have their geometry classification fixed by the catalog version.
    ...(id.includes(":") ? [isLocalFullCube(catalog[id])] : []),
  ]).sort(compareKeys);
  const hash = digestWorkflowJson([blockCatalogData.version, entries]);
  catalogHashes.set(catalog, hash);
  return hash;
}

/** Resolve exact local states for the declared roles before accepting the material stage. */
export async function bindWorkflowPalette<Plan extends Pick<SemanticPlan, "roles">>(plan: Plan, choices: Readonly<Record<string, string>>,
  catalog: BuildBlockCatalog = vanilla): Promise<RolePaletteBinding> {
  list(plan.roles, "plan.roles", materialRoleLimit, 1);
  const declared = new Set(plan.roles);
  if (plan.roles.some(role => !materialRole.test(role)) || declared.size !== plan.roles.length) {
    throw new Error("材料角色须为 1–64 个唯一的 @role 标识。");
  }
  if (Object.keys(choices).some(role => !declared.has(role))) throw new Error("材质绑定含未声明的角色。");
  const entries = new Map(readAgentVoxelPalette(catalog).map(entry => [entry.id, entry]));
  const roles = plan.roles.map(roleId => {
    if (!Object.hasOwn(choices, roleId) || typeof choices[roleId] !== "string") throw new Error("请绑定材料角色 " + roleId);
    const { name, properties } = stateParts(normalizeBuildBlockState(choices[roleId], catalog));
    const info = entries.get(materialBlockId(name));
    if (!info) throw new Error("本地材料目录中缺少 " + name);
    const state = normalizeBuildBlockState(blockState(name, { ...info.defaults, ...properties }), catalog);
    assertOccupiedCopycatByte(state);
    const family = getAgentBlockFamily(name, catalog);
    const forms: RolePaletteBinding["roles"][number]["forms"] = {};
    for (const form of roleFormNames) {
      const id = form === "block" ? family.block : family.forms[form];
      if (id) forms[form] = id.includes(":") ? id : "minecraft:" + id;
    }
    return { roleId, state, writable: true, forms };
  });
  return { catalogHash: await workflowCatalogFingerprint(catalog), roles };
}
