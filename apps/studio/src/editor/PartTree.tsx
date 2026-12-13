import { useMemo } from "react";
import type { ScenePart } from "../../../../packages/core/src/index";
import { partHierarchy } from "../partHierarchy";
import type { WorkflowOverlayItem } from "../workflowGuideOverlay.ts";
type Props = { parts: readonly ScenePart[]; current?: string; selectionDisabled?: boolean; hidden: readonly string[]; isolated?: string;
  select: (part:ScenePart)=>void; toggle:(id:string)=>void; isolate:(id?:string)=>void;
  workflowGuides?: readonly WorkflowOverlayItem[]; workflowGuideId?: string; selectWorkflowGuide?: (id: string) => void };
export function PartTree({parts,current,selectionDisabled,hidden,isolated,select,toggle,isolate,
  workflowGuides, workflowGuideId, selectWorkflowGuide}:Props) {
  const tree = useMemo(() => {
    const {ordered,parentOf}=partHierarchy(parts);
    const children = new Map<string, ScenePart[]>();
    for(const part of ordered) {
      const key=parentOf(part)?.id ?? "";
      if(!children.has(key)) children.set(key,[]);
      children.get(key)!.push(part);
    }
    return children;
  },[parts]);
  function row(part: ScenePart): React.ReactNode {return <li key={part.id}>
    <div><button type="button" disabled={selectionDisabled} aria-pressed={part.id===current} onClick={()=>select(part)}>{part.name}</button>
    <button type="button" aria-label={`只看 ${part.name}`} aria-pressed={part.id===isolated} onClick={()=>isolate(part.id===isolated?undefined:part.id)}>只看</button>
    <button type="button" aria-label={`隐藏 ${part.name}`} aria-pressed={hidden.includes(part.id)} onClick={()=>toggle(part.id)}>{hidden.includes(part.id)?"显示":"隐藏"}</button></div>
    {part.note && <small>{part.note}</small>}
    {tree.has(part.id) && <ul>{branch(part.id)}</ul>}</li>;}
  function branch(id: string): React.ReactNode {
    const parts = tree.get(id) ?? [];
    const groups = new Map<string, ScenePart[]>();
    for (const part of parts) {
      if (!part.group) continue;
      const items = groups.get(part.group) ?? [];
      items.push(part);
      groups.set(part.group, items);
    }
    return parts.map(part => {
      if (!part.group) return row(part);
      const group = groups.get(part.group);
      return group?.[0] === part ? <li key={"group:" + part.group}><small>{part.group}</small><ul>{group.map(row)}</ul></li> : null;
    });
  }
  return <>
    {parts.length > 0 && <section className="panel-section named-parts"><h2>命名部件</h2><ul className="part-tree">{branch("")}</ul></section>}
    {Boolean(workflowGuides?.length) && <section className="panel-section workflow-guide-tree" aria-label="工作流导引框">
      <h2>工作流导引框</h2>
      <ul className="part-tree">{workflowGuides?.map(({ id, label, kind, boxes }) => <li key={id} data-workflow-guide={id}>
        <button type="button" aria-pressed={id === workflowGuideId} onClick={() => selectWorkflowGuide?.(id)}>{kind === "permit" ? `开洞许可 · ${label}` : label}</button>
        {boxes[0] && <small>{[boxes[0].min, boxes[0].max].map(({ x, y, z }) => `${x}, ${y}, ${z}`).join(" → ")}
          {boxes.length > 1 && ` · ${boxes.length} 个范围`}</small>}
      </li>)}</ul>
    </section>}
  </>;
}
