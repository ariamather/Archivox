import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { isBuiltinSkillId } from "../../../../packages/core/src/skills/builtins.ts";
import { guidanceLimits, parseGuidanceFile, type GuidanceSkill } from "../../../../packages/core/src/skills/guidance.ts";
import type { SkillInput } from "./storage.ts";
import "./skill-library.css";

type SkillText = Pick<GuidanceSkill, "name" | "description" | "content"> & { skillId?: string };
const emptySkill = { name: "", description: "", content: "" };
const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).length;
type LibraryProps = {
  library: readonly GuidanceSkill[]; saveSkill: (skill: SkillInput) => Promise<void>; deleteSkill: (id: string) => Promise<void>;
  skillAction?: (skill: GuidanceSkill, showError: (message: string) => void) => ReactNode;
};

export function SkillLibraryButton({ label, library, saveSkill, deleteSkill, skillAction }: Omit<LibraryProps, "library"> & {
  label: string; library?: LibraryProps["library"];
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" onClick={() => setOpen(true)} disabled={!library}>{label}</button>
    {open && library && <SkillLibraryDialog library={library} saveSkill={saveSkill} deleteSkill={deleteSkill}
      skillAction={skillAction} close={() => setOpen(false)} />}
  </>;
}

export function SkillPreview({ skill }: { skill: Pick<SkillText, "description" | "content"> }) {
  return <details className="skill-preview"><summary>预览正文</summary>
    {skill.description && <p>{skill.description}</p>}
    <pre>{skill.content}</pre>
  </details>;
}

function SkillLibraryDialog({ library, close, saveSkill, deleteSkill, skillAction }: LibraryProps & { close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [editor, setEditor] = useState<SkillText>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [deleting, setDeleting] = useState<string>();
  const userCount = library.filter(skill => !isBuiltinSkillId(skill.skillId)).length;
  const full = userCount >= guidanceLimits.librarySkills;

  useLayoutEffect(() => { dialog.current?.showModal(); }, []);

  function edit(skill: SkillText) {
    const { name, description, content, skillId } = skill;
    setEditor({ name, description, content, ...(skillId && { skillId }) });
    setDeleting(undefined);
    setProblem("");
  }

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setProblem("");
    try { await work(); }
    catch (error) { setProblem(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  }

  async function importFile(files: FileList) {
    if (files.length !== 1) throw new Error("每次请选择一个 Markdown 或文本文件。");
    const file = files[0];
    if (!/\.(md|txt)$/iu.test(file.name)) throw new Error("只接受 .md 和 .txt 文件。");
    if (file.size > guidanceLimits.skillFileBytes) throw new Error("文件超过 64 KiB，未读取内容。");
    edit(parseGuidanceFile(file.name, new Uint8Array(await file.arrayBuffer())));
  }

  return <dialog ref={dialog} className="skill-library" aria-label="本机技能库" onClose={close}
    onCancel={event => { if (busy) event.preventDefault(); }} onKeyDown={event => event.stopPropagation()}>
    <header><h3>本机技能库 · {userCount}/{guidanceLimits.librarySkills}</h3>
      <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>关闭技能库</button></header>
    <fieldset disabled={busy}>
      <div className="skill-library-drop" onDragOver={event => event.preventDefault()} onDrop={event => {
        event.preventDefault();
        if (!busy && !full) void act(() => importFile(event.dataTransfer.files));
      }}>
        <button type="button" disabled={full} onClick={() => edit(emptySkill)}>新建技能</button>
        <button type="button" disabled={full} onClick={() => fileInput.current?.click()}>导入技能文件</button>
        <span>或拖入 .md / .txt · 最大 64 KiB</span>
        <input type="file" hidden ref={fileInput} accept=".md,.txt" aria-label="导入技能文件" onChange={event => {
          const input = event.currentTarget;
          const files = input.files;
          if (files?.length) void act(() => importFile(files));
          input.value = "";
        }} />
      </div>
      {editor && <fieldset className="skill-library-editor">
        <legend>{editor.skillId ? "编辑库中技能" : "新建技能"}</legend>
        <label>技能名称<input value={editor.name} onChange={event => setEditor({ ...editor, name: event.target.value })} /></label>
        <label>技能描述<input value={editor.description} onChange={event => setEditor({ ...editor, description: event.target.value })} /></label>
        <label>技能正文<textarea rows={5} value={editor.content} onChange={event => setEditor({ ...editor, content: event.target.value })} /></label>
        <small>{bytes(editor.content)} / {guidanceLimits.skillContentBytes} 字节</small>
        <div className="skill-library-actions">
          <button type="button" disabled={!editor.name.trim() || !editor.content.trim() || (!editor.skillId && full) ||
            bytes(editor.content) > guidanceLimits.skillContentBytes || bytes(editor.name) > guidanceLimits.skillNameBytes ||
            bytes(editor.description) > guidanceLimits.skillDescriptionBytes}
            onClick={() => void act(async () => {
              await saveSkill(editor);
              setEditor(undefined);
            })}>保存到技能库</button>
          <button type="button" onClick={() => setEditor(undefined)}>取消技能编辑</button>
        </div>
      </fieldset>}
      {problem && <p role="alert" className="skill-library-problem">{problem}</p>}
      {library.map(skill => <article className="skill-library-entry" key={skill.skillId} aria-label={skill.name}>
        <strong>{skill.name}</strong>{isBuiltinSkillId(skill.skillId) && <small> · 内置</small>}
        <SkillPreview skill={skill} />
        <div className="skill-library-actions">
          {skillAction?.(skill, setProblem)}
          <button type="button" disabled={isBuiltinSkillId(skill.skillId)} onClick={() => edit(skill)}>编辑技能</button>
          <button type="button" disabled={isBuiltinSkillId(skill.skillId)} onClick={() => setDeleting(skill.skillId)}>删除技能</button>
        </div>
        {deleting === skill.skillId && <div className="skill-library-actions">
          <p>已保存到节点的版本会继续保留。</p>
          <button type="button" onClick={() => void act(async () => {
            await deleteSkill(skill.skillId);
            if (editor?.skillId === skill.skillId) setEditor(undefined);
            setDeleting(undefined);
          })}>确认删除技能</button>
          <button type="button" onClick={() => setDeleting(undefined)}>取消删除</button>
        </div>}
      </article>)}
    </fieldset>
  </dialog>;
}
