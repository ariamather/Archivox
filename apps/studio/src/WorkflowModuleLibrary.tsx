import type { WorkflowGraph } from "../../../packages/core/src/workflowGraph.ts";

import type { NodeInstance } from "../../../packages/core/src/workflowModules/index.ts";
import { instanceTitle } from "./workflowBoardModel.ts";
import { modulePorts, portStyles } from "./workflowCanvasGraph.ts";
import { workflowModuleRegistry } from "../../../packages/core/src/workflowModules/index.ts";

const buildPhases = [["whole", "build.whole"], ["exterior", "build.shell"], ["interior", "build.interior"]] as const;
const semanticModules: NodeInstance[] = [
  { id: "base.shell", typeId: "base", config: { source: "imported_shell" } },
  { id: "ref.photo", typeId: "reference", config: { mode: "strict" } },
  { id: "ref.style", typeId: "reference", config: { mode: "style" } },
  { id: "plan.brief", typeId: "brief", config: {} },
  { id: "palette.roles", typeId: "palette", config: {} },
  { id: "plan.plot", typeId: "layout", config: { scope: "exterior", guides: "plot", gate: "human" } },
  { id: "plan.macro", typeId: "layout", config: { scope: "exterior", guides: "authored", gate: "human" } },
  ...(["macro", "shell", "imported"] as const).map((basis): NodeInstance<"layout"> =>
    ({ id: "plan.rooms", typeId: "layout", config: { scope: "interior", guides: "authored", basis, gate: "human" } })),
  ...buildPhases.flatMap(([phase, id]) => (["catalog", "roles"] as const).map((materials): NodeInstance<"build"> =>
    ({ id, typeId: "build", config: { phase, materials } }))),
  { id: "review.finish", typeId: "review", config: { lock: "none", shellDiff: "off", inspection: {} } },
  { id: "review.shell", typeId: "review", config: { lock: "shell", shellDiff: "off", inspection: {} } },
  { id: "review.interior", typeId: "review", config: { lock: "none", shellDiff: "review", inspection: {} } },
];
const groups = [...new Set(Object.values(workflowModuleRegistry).map(module => module.libraryGroup))];

function libraryDetail(instance: NodeInstance) {
  if (instance.typeId === "build" && instance.config.materials === "roles") return " · 角色材料";
  if (instance.typeId !== "layout" || instance.config.scope !== "interior") return "";
  return { macro: " · 预规划", imported: " · 导入建筑", shell: "" }[instance.config.basis ?? "shell"];
}

export function WorkflowModuleLibrary({ graph, select, close }: {
  graph: WorkflowGraph; select: (instance: NodeInstance, present: boolean) => void; close: () => void;
}) {
  const rows = [...graph.instances.map(instance => ({ instance, present: true })),
    ...semanticModules.map(instance => ({ instance, present: false }))];
  return <section className="workflow-module-library" aria-label="工作流模块库" onKeyDown={event => {
    if (event.key === "Escape") close();
  }}>
    <header><strong>工作流模块库</strong><button type="button" onClick={close}>关闭模块库</button></header>
    {groups.map(title => <section key={title}><h3>{title}</h3>{rows.filter(row => workflowModuleRegistry[row.instance.typeId].libraryGroup === title).map(({ instance, present }) => {
      const { id } = instance;
      const { inputs, outputs } = modulePorts(instance);
      const ports = { inputs: inputs.map(port => port.type), outputs };
      const labels = (direction: "inputs" | "outputs") => ports[direction].map(type => portStyles[type].label).join(" / ") || "无";
      const action = present ? "定位" : "加入";
      const label = instanceTitle(instance) + libraryDetail(instance);
      return <div className="workflow-module-row" key={JSON.stringify([id, instance.config, present])}>
        <div><strong>{label}</strong><small>输入 {labels("inputs")}<br />输出 {labels("outputs")}</small></div>
        <button type="button" aria-label={action + " " + label} onClick={() => select(instance, present)}>{action}</button>
      </div>;
    })}</section>)}
  </section>;
}
