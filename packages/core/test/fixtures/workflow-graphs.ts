import { readWorkflowGraph, type WorkflowGraphEdge, type WorkflowPortType } from "../../src/workflowGraph.ts";
import type { NodeConfigMap, NodeInstance, WorkflowTypeId } from "../../src/workflowModules/types.ts";

const node = <K extends WorkflowTypeId>(id: string, typeId: K, config: NodeConfigMap[K]): NodeInstance<K> => ({ id, typeId, config });
const edge = (from: string, to: string, type: WorkflowPortType): WorkflowGraphEdge => ({ from, to, type });
const paired = (build: string, review: string) => [edge(build, review, "CANDIDATE_SCENE"), edge(review, build, "INSPECTION_REPORT")];

export const plannedWholeGraph = () => readWorkflowGraph({
  instances: [
    node("plan.plot", "layout", { scope: "exterior", guides: "plot", gate: "human" }),
    node("build.whole", "build", { phase: "whole", materials: "catalog" }),
    node("review.finish", "review", { lock: "none", shellDiff: "off", inspection: {} }),
  ],
  edges: [edge("plan.plot", "build.whole", "MACRO_GUIDES"), ...paired("build.whole", "review.finish")],
});

function plannedRooms(shell: string, basis: "shell" | "imported") {
  return {
    instances: [
      node("plan.rooms", "layout", { scope: "interior", guides: "authored", basis, gate: "human" }),
      node("build.interior", "build", { phase: "interior", materials: "catalog" }),
      node("review.interior", "review", { lock: "none", shellDiff: "review", inspection: {} }),
    ],
    edges: [edge(shell, "plan.rooms", "SHELL_LOCK"), edge(shell, "build.interior", "SHELL_LOCK"),
      edge("plan.rooms", "build.interior", "INTERIOR_GUIDES"), ...paired("build.interior", "review.interior")],
  };
}

export const plannedShellGraph = () => {
  const rooms = plannedRooms("review.shell", "shell");
  return readWorkflowGraph({
    instances: [
      node("plan.shell", "layout", { scope: "exterior", guides: "plot", gate: "human" }),
      node("build.shell", "build", { phase: "exterior", materials: "catalog" }),
      node("review.shell", "review", { lock: "shell", shellDiff: "off", inspection: {} }),
      ...rooms.instances,
    ],
    edges: [edge("plan.shell", "build.shell", "MACRO_GUIDES"), ...paired("build.shell", "review.shell"), ...rooms.edges],
  });
};

export const plannedImportedGraph = () => {
  const rooms = plannedRooms("base.shell", "imported");
  return readWorkflowGraph({
    instances: [node("base.shell", "base", { source: "imported_shell" }), ...rooms.instances],
    edges: rooms.edges,
  });
};

export const strictPhotoGraph = () => readWorkflowGraph({
  instances: [
    node("ref.photo", "reference", { mode: "strict" }),
    node("plan.brief", "brief", {}),
    node("palette.roles", "palette", {}),
    node("plan.macro", "layout", { scope: "exterior", guides: "authored", gate: "human" }),
    node("build.shell", "build", { phase: "exterior", materials: "roles" }),
    node("review.g2", "review", { lock: "shell", shellDiff: "off", inspection: {} }),
  ],
  edges: [
    ...["plan.brief", "plan.macro", "review.g2"].map(id => edge("ref.photo", id, "REFERENCE_PACK")),
    edge("plan.brief", "palette.roles", "SEMANTIC_PLAN"),
    edge("palette.roles", "plan.macro", "ROLE_PALETTE"), edge("palette.roles", "build.shell", "ROLE_PALETTE"),
    edge("plan.macro", "build.shell", "MACRO_GUIDES"), ...paired("build.shell", "review.g2"),
    edge("review.g2", "plan.macro", "INSPECTION_REPORT"),
  ],
});
