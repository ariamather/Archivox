import { useId, useLayoutEffect, useRef } from "react";
import type { ProjectOmissions } from "../../../../packages/project-file/src/v6Project.ts";
import { projectOmissionWarnings } from "../projectStore/projectExport.ts";

export function ProjectHistoryExportDialog({ omissions, failure, onConfirm, onCancel }: {
  omissions?: ProjectOmissions;
  failure?: { description: string; budget: boolean };
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const title = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    if (element?.open === false) element.showModal();
    cancel.current?.focus({ preventScroll: true });
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} className="modal export-modal" aria-labelledby={title}
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <header><h2 id={title}>{failure ? failure.budget ? "完整历史超过工程包容量" : "无法导出完整历史" : "仅导出当前历史位置"}</h2>
      <button type="button" className="icon-button" aria-label="关闭" onClick={onCancel}>×</button></header>
    <div className="modal-content">
      {failure && <p role="alert">{failure.description}</p>}
      {omissions && <ul>{projectOmissionWarnings(omissions).map(warning => <li key={warning}>{warning}</li>)}</ul>}
      <p>将当前历史位置保存到新的工程包，原工程保留完整历史。</p>
      <div className="modal-actions modal-footer">
        <button type="button" ref={cancel} onClick={onCancel}>取消并继续编辑</button>
        <button type="button" className="primary" onClick={onConfirm}>仅导出当前最终建筑（不含旧历史）</button>
      </div>
    </div>
  </dialog>;
}
