import { useState } from "react";
import { assembleGuidance, guidanceBytes, guidanceLimits, validateGuidance,
  type GuidanceNodeDraft } from "../../../packages/core/src/skills/guidance.ts";
import type { WorkflowInstanceId, WorkflowTypeId } from "../../../packages/core/src/workflowModules/types.ts";
import { errorText } from "./workflowBoardModel.ts";
import type { WorkflowGuidanceModel } from "./useWorkflowGuidance.ts";
import { SkillMounts } from "./skills/SkillMounts.tsx";
import "./workflow-guidance.css";

const encoder = new TextEncoder();

export function WorkflowNodeGuidancePanel({ nodeId, typeId, model }: {
  nodeId: WorkflowInstanceId; typeId: WorkflowTypeId; model: WorkflowGuidanceModel;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [problem, setProblem] = useState("");
  const { state, edits } = model;
  if (model.problem) return <div className="workflow-problem" role="alert">{model.problem}
    <button type="button" onClick={() => void model.reload().catch(() => {})}>重新读取配置</button>
  </div>;
  if (!state) return <p role="status">正在读取节点配置…</p>;
  const edit = edits.get(nodeId);
  const saved = model.savedDraft(nodeId, typeId);
  const draft = edit?.draft ?? saved;
  const conflict = !!edit && edit.revision !== state.guidanceRevision;
  const blobs = { ...edit?.blobs, ...state.blobs };
  const instructionBytes = encoder.encode(draft.additionalInstructions).length;
  let totalBytes = 0, invalid = "";
  try {
    const guidance = assembleGuidance(nodeId, draft, blobs);
    totalBytes = guidanceBytes(guidance);
    validateGuidance(guidance);
  } catch (error) { invalid = errorText(error); }

  function update(next: GuidanceNodeDraft) {
    setNotice("");
    setProblem("");
    model.change(nodeId, next);
  }

  async function save() {
    setBusy(true);
    setNotice("");
    setProblem("");
    try { await model.save(nodeId); setNotice("节点配置已保存。"); }
    catch (error) { setProblem(errorText(error)); }
    finally { setBusy(false); }
  }

  return <section className="workflow-guidance-editor" aria-label={`${nodeId} 节点配置`}>
    <fieldset disabled={busy}>
      <label className="workflow-field"><span>附加指令</span>
        <textarea rows={4} value={draft.additionalInstructions} placeholder="填写此节点需要遵守的项目要求"
          onChange={event => update({ ...draft, additionalInstructions: event.target.value })} />
      </label>
      <small className="workflow-byte-meter" data-invalid={instructionBytes > guidanceLimits.instructionBytes}>
        {instructionBytes} / {guidanceLimits.instructionBytes} 字节 · UTF-8
      </small>
      <SkillMounts pins={draft.skills} library={state.library} blobs={blobs} change={skills => update({ ...draft, skills })}
        validate={skills => validateGuidance(assembleGuidance(nodeId, { ...draft, skills }, blobs))}
        saveSkill={model.saveSkill} deleteSkill={model.deleteSkill} />
      <div className="workflow-guidance-total">
        <strong>配置总量</strong><span data-invalid={totalBytes > guidanceLimits.guidanceBytes}>
          {(totalBytes / 1024).toFixed(1)} / {(guidanceLimits.guidanceBytes / 1024).toFixed(1)} KiB</span>
        <progress aria-label="节点配置总量" value={Math.min(totalBytes, guidanceLimits.guidanceBytes)} max={guidanceLimits.guidanceBytes}
          title={`${totalBytes} / ${guidanceLimits.guidanceBytes} 字节`} />
      </div>
      <p>新建工作流或明确重跑此节点时会采用已保存的配置。</p>
      {conflict && <div className="workflow-guidance-conflict" role="alert">
        <p>工程配置已在其它位置保存。可以保留本地编辑再保存，或丢弃编辑并读取最新配置。</p>
        <details><summary>查看最新保存的配置</summary><pre>{JSON.stringify(saved, null, 2)}</pre></details>
        <button type="button" onClick={() => { model.rebase(nodeId); setProblem(""); setNotice("已保留本地编辑，请再次保存。"); }}>保留编辑并使用最新修订</button>
      </div>}
      {invalid && <p className="workflow-problem" role="alert">{invalid}</p>}
      <div className="workflow-guidance-actions">
        <button type="button" className="workflow-primary" disabled={!edit || conflict || !!invalid} onClick={() => void save()}>保存节点配置</button>
        <button type="button" disabled={!edit} onClick={() => { model.discard(nodeId); setProblem(""); setNotice("已丢弃本地编辑。"); }}>丢弃编辑</button>
      </div>
    </fieldset>
    {problem && <p className="workflow-problem" role="alert">{problem}</p>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
