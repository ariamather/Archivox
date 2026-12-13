import { useId, useLayoutEffect, useRef } from "react";
import { projectHistoryBudgetDescription, type ProjectHistoryBudgetItem } from "../../../../packages/project-file/src/historyExport.ts";

export function ProjectHistoryExportDialog({ exceeded, historyError, onConfirm, onCancel }: {
  historyError?: string;
  exceeded: readonly ProjectHistoryBudgetItem[];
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
    <header><h2 id={title}>{exportHeading(historyError)}</h2>
      <button type="button" className="icon-button" aria-label="关闭" onClick={onCancel}>×</button></header>
    <div className="modal-content">
      <p hidden={!historyError}>{historyError}</p>
      <ul>{exceeded.map(item => <li key={item.kind}>{projectHistoryBudgetDescription(item)}</li>)}</ul>
      <p>可导出当前历史位置看到的建筑。原工程保留完整历史，取消后可继续编辑。</p>
      <div className="modal-actions modal-footer">
        <button type="button" ref={cancel} onClick={onCancel}>取消并继续编辑</button>
        <button type="button" className="primary" onClick={onConfirm}>仅导出当前最终建筑（不含旧历史）</button>
      </div>
    </div>
  </dialog>;
}

function exportHeading(historyError?: string) {
  return historyError ? "无法导出完整历史" : "完整历史超过工程包容量";
}
