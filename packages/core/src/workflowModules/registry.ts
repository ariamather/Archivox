import { baseModule } from "./base.ts";
import { briefModule } from "./brief.ts";
import { buildModule } from "./build.ts";
import { layoutModule } from "./layout.ts";
import { paletteModule } from "./palette.ts";
import { referenceModule } from "./reference.ts";
import { reviewModule } from "./review.ts";
import type { NodeInstance, WorkflowArtifactMap, WorkflowNodeModule, WorkflowTypeId } from "./types.ts";
import type { WorkflowNodeStatus } from "../workflow.ts";

export const workflowStatusLabels: Record<WorkflowNodeStatus, string> = {
  ready: "待执行", running: "执行中", awaiting_review: "等待审阅", succeeded: "已完成", stale: "需要重跑", failed: "执行失败",
};
type WorkflowModuleRegistry = { readonly [K in WorkflowTypeId]: WorkflowNodeModule<K, WorkflowArtifactMap[K]> };

export const workflowModuleRegistry: WorkflowModuleRegistry = Object.freeze({
  base: Object.freeze(baseModule),
  reference: Object.freeze(referenceModule),
  brief: Object.freeze(briefModule),
  palette: Object.freeze(paletteModule),
  layout: Object.freeze(layoutModule),
  build: Object.freeze(buildModule),
  review: Object.freeze(reviewModule),
});

export const workflowInstanceLabel = <K extends WorkflowTypeId>(instance: NodeInstance<K>) =>
  instance.label ?? workflowModuleRegistry[instance.typeId].label(instance.config);

export const workflowModuleGate = <K extends WorkflowTypeId>({ typeId, config }: NodeInstance<K>) =>
  workflowModuleRegistry[typeId].gate?.(config);
