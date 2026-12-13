import { useId, type ReactNode, type Ref } from "react";
import type { WorkflowInstanceId } from "../../../packages/core/src/workflowGraph.ts";

export function WorkflowNodeCard({ id, title, status, badge, active, cardRef, onHeading, children }: {
  id: WorkflowInstanceId; title: string; status: string; badge: string; active: boolean;
  cardRef?: Ref<HTMLElement>; onHeading?: () => void; children: ReactNode;
}) {
  const heading = useId();
  return <article ref={cardRef} tabIndex={0} onClick={event => {
    if (!(event.target as Element).closest("button, input, select, textarea, details, label, a")) onHeading?.();
  }} onKeyDown={event => {
    if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      onHeading?.();
    }
  }} className="workflow-node" data-workflow-node={id}
    data-workflow-status={status} aria-labelledby={heading} aria-current={active ? "step" : undefined}>
    <div className="workflow-node-heading">
      <h3 id={heading}><code>{id}</code> {title}</h3><span>{badge}</span>
    </div>
    {children}
  </article>;
}
