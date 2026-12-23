import { useState } from "react";
import { isBuiltinSkillId } from "../../../../packages/core/src/skills/builtins.ts";
import { guidanceLimits, type GuidancePin, type GuidanceSkill } from "../../../../packages/core/src/skills/guidance.ts";
import { SkillLibraryButton, SkillPreview } from "./SkillLibraryDialog.tsx";
import type { GuidanceState, SkillInput } from "./storage.ts";

const pinFor = ({ skillId, contentHash, name }: GuidanceSkill): GuidancePin => ({ skillId, contentHash, name });

export function SkillMounts({ pins, library, blobs, change, validate, saveSkill, deleteSkill }: {
  pins: GuidancePin[]; library: GuidanceState["library"]; blobs: GuidanceState["blobs"];
  change: (pins: GuidancePin[]) => void; validate: (pins: GuidancePin[]) => void;
  saveSkill: (input: SkillInput) => Promise<void>; deleteSkill: (id: string) => Promise<void>;
}) {
  const [problem, setProblem] = useState("");
  const [restoring, setRestoring] = useState(false);
  const byId = new Map(library.map(skill => [skill.skillId, skill]));

  function mount(next: GuidancePin[], report: (message: string) => void = setProblem) {
    try {
      validate(next);
      change(next);
      report("");
    } catch (error) { report(error instanceof Error ? error.message : String(error)); }
  }

  function move(index: number, offset: number) {
    const next = [...pins];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    change(next);
    setProblem("");
  }

  async function restore(pin: GuidancePin, blob: GuidanceSkill) {
    setRestoring(true);
    setProblem("");
    try {
      await saveSkill({ skillId: pin.skillId, name: pin.name, description: blob.description, content: blob.content });
    } catch (error) { setProblem(error instanceof Error ? error.message : String(error)); }
    finally { setRestoring(false); }
  }

  const libraryFull = library.filter(skill => !isBuiltinSkillId(skill.skillId)).length >= guidanceLimits.librarySkills;
  return <fieldset className="skill-mounts" disabled={restoring}>
    <legend>挂载技能 · {pins.length}/{guidanceLimits.mountedSkills}</legend>
    {pins.length === 0 ? <p>尚未挂载技能。</p> : <ol className="skill-pin-list">{pins.map((pin, i) => {
      const latest = byId.get(pin.skillId), blob = blobs[pin.contentHash];
      const builtin = isBuiltinSkillId(pin.skillId);
      const updated = !builtin && latest && latest.contentHash !== pin.contentHash;
      return <li key={pin.skillId}>
        <strong>{pin.name}</strong> <code title={pin.contentHash}>{pin.contentHash.slice(0, 8)}</code>
        {builtin && <small> · 内置</small>}
        {updated && <small> · 库中有新版本</small>}{!builtin && !latest && <small> · 已从技能库删除</small>}
        {blob && <SkillPreview skill={blob} />}
        <div className="skill-library-actions">
          <button type="button" disabled={i === 0} aria-label={`上移 ${pin.name}`} onClick={() => move(i, -1)}>上移</button>
          <button type="button" disabled={i === pins.length - 1} aria-label={`下移 ${pin.name}`} onClick={() => move(i, 1)}>下移</button>
          <button type="button" aria-label={`卸载 ${pin.name}`} onClick={() => {
            change(pins.filter(skill => skill !== pin));
            setProblem("");
          }}>卸载</button>
          {updated && <button type="button" onClick={() => mount(pins.map(skill => skill === pin ? pinFor(latest) : skill))}>同步库版本</button>}
          {!builtin && !latest && blob && <button type="button" disabled={libraryFull}
            onClick={() => void restore(pin, blob)}>恢复到技能库</button>}
        </div>
      </li>;
    })}</ol>}
    <div><SkillLibraryButton label="打开技能库" library={library} saveSkill={saveSkill} deleteSkill={deleteSkill} skillAction={(skill, showError) => {
      const mounted = pins.some(pin => pin.skillId === skill.skillId);
      return <button type="button" disabled={mounted || pins.length >= guidanceLimits.mountedSkills}
        onClick={() => mount([...pins, pinFor(skill)], showError)}>{mounted ? "已挂载" : "挂载到此节点"}</button>;
    }} /></div>
    {problem && <p className="skill-library-problem" role="alert">{problem}</p>}
  </fieldset>;
}
