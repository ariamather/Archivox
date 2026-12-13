import { useLayoutEffect, useRef, type ReactNode } from "react";
import type { WorkflowNodeStatus } from "../../../packages/core/src/workflow.ts";
import { instanceCommands, stageTitle, workflowStatusLabels } from "./workflowBoardModel.ts";
import { workflowInstanceFor, type WorkflowGraph } from "../../../packages/core/src/workflowGraph.ts";
import { WorkflowNodeCard } from "./WorkflowNodeCard.tsx";
import type { ReferenceAsset } from "../../../packages/project-file/src/referenceAssets.ts";
import sampleElevation from "./assets/workflow-reference-example.png";

export type ReferencePreview = { runId: string; photos: ReferenceAsset[]; p0: number };

export function ReferenceCard({ id, title, draft, strict, active, locked, status, preview, open, editorOpen, configuration }: {
  id: string; title: string;
  draft: boolean; strict: boolean; active: boolean; locked: boolean; status?: WorkflowNodeStatus;
  preview?: ReferencePreview; open: () => void; editorOpen?: boolean; configuration: ReactNode;
}) {
  const photos = preview?.photos ?? [];
  const state = status ?? (locked ? "succeeded" : strict ? "awaiting_review" : "ready");
  return <WorkflowNodeCard id={id} title={title} active={active} status={draft ? "preview" : state}
    badge={draft ? "创建前预览" : locked ? "已批准" : workflowStatusLabels[state]} onHeading={open}>
    <p className="workflow-node-meta">{strict && "人工审核 · "}{photos.length} 张照片{strict && ` · ${preview?.p0 ?? 0} 项 P0`}</p>
    {configuration}
    {draft && strict ? <figure className="workflow-reference-sample">
      <img src={sampleElevation} alt="带山墙、双柱门廊与阶梯的会堂正立面示意图" /><figcaption className="workflow-preview-count">模板示例 · 会堂正立面</figcaption>
    </figure> : photos.length > 0 ? <div className="workflow-reference-thumbnails">{photos.slice(0, 3).map(photo =>
      <img key={photo.refId} src={`data:${photo.mimeType};base64,${photo.base64}`} alt={photo.refId + " 缩略图"} />)}</div> :
      <p className="workflow-node-description">{strict ? "上传实景照片，标出需要复刻的构件。" : "连接施工或规划模块以提供风格参考。"}</p>}
    <div className="workflow-node-controls"><div className="workflow-node-actions">
      <button type="button" aria-expanded={strict || draft ? undefined : editorOpen} onClick={open}>
        {strict ? "查看参考证据" : draft ? "创建并上传风格参考" : editorOpen ? "收起风格参考" : "编辑风格参考"}
      </button>
    </div></div>
  </WorkflowNodeCard>;
}

export const replicationGateTitle = { G0: "参考证据", G1: "布局与机位审核", G2: "外观终验与提交" };

function drawerTitle(graph: WorkflowGraph, id: string, strict: boolean) {
  const instance = workflowInstanceFor(graph, id);
  const commands = instanceCommands(instance);
  if (strict || !graph.instances) {
    const gate = (Object.keys(replicationGateTitle) as (keyof typeof replicationGateTitle)[]).find(key => commands.includes(key));
    if (gate) return replicationGateTitle[gate];
  }
  return stageTitle(graph, id);
}

export function WorkflowReviewDrawer({ open, selectedNodeId, graph, strict, configure, selectView, close, configuration, children }: {
  open: boolean; selectedNodeId: string; graph: WorkflowGraph; strict: boolean; close: () => void; children: ReactNode;
  configure: boolean; selectView: (configure: boolean) => void; configuration: ReactNode;
}) {
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (content.current) content.current.scrollTop = 0; }, [open, selectedNodeId, configure]);
  return <section className="workflow-review-drawer" aria-label="节点审图抽屉" hidden={!open}>
    <header><strong>{selectedNodeId} · {drawerTitle(graph, selectedNodeId, strict)}</strong><button type="button" onClick={close}>收起审图</button></header>
    <div ref={content} className="workflow-review-drawer-content">
      <div className="workflow-drawer-views" role="group" aria-label="节点详情">
        <button type="button" aria-pressed={!configure} onClick={() => selectView(false)}>阶段与审图</button>
        <button type="button" aria-pressed={configure} onClick={() => selectView(true)}>节点配置</button>
      </div>
      {open && configure && configuration}
      <div hidden={configure}>{children}</div>
    </div>
  </section>;
}
