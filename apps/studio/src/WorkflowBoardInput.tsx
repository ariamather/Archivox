import { workflowModuleRegistry } from "../../../packages/core/src/workflowModules/index.ts";
import { createWorkflowPlot } from "../../../packages/core/src/workflowPlanning.ts";
import { axes, fronts } from "../../../packages/core/src/workflowGeometry.ts";
import type { WorkflowDelivery } from "../../../packages/core/src/workflowInspection.ts";
import { workflowInputArtifact, workflowInputSource } from "./workflowRunGraph.ts";
import { useContext, useEffect, useState, type ComponentType, type ReactNode } from "react";
import type { PartBox, Position } from "../../../packages/core/src/parts.ts";
import type { InteriorLayoutSpec, MacroSpatialSpec, WorkflowFront, WorkflowGuide, WorkflowPreset, WorkflowRun,
  WorkflowSceneState, WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { boardLayout, errorText, layoutPermits, workflowGuideKey, workflowLayoutArtifact, workflowLayoutItems,
  type WorkflowBoardDraft, type WorkflowBoardStage } from "./workflowBoardModel.ts";
import { workflowArtifactWith } from "../../../packages/core/src/workflowRunArtifacts.ts";
import { starterInterior, starterMacro, starterMaterials, starterSemanticPlan } from "./workflowStarter.ts";
import { programLimits } from "@voxel/workflow-kernel/agentProgramsModel";
import { FloorSceneContext, type FloorScene } from "./WorkflowFloorPicker.tsx";
import { importedEnvelope, importedInterior, importedInteriorJobs, workflowBuildScopeAt } from "./workflowExecutionInterior.ts";
import { buildProjectBounds } from "../../../packages/agent-tools/src/build-edit.ts";
import type { WorkflowBoardBounds } from "./workflow/workflowBoardState.ts";
import { starterJobSource } from "./workflowStarterProgram.ts";
import { WalkFields, walkQuery } from "./WorkflowBoardWalk.tsx";

const kinds: Record<WorkflowGuide["kind"], string> = { mass: "体量", foundation: "地基", shell: "外壳", roof: "屋顶",
  floor: "楼板", room: "房间", corridor: "走廊", stair: "楼梯", mechanical: "机械", opening: "开口" };
const origin = { x: 0, y: 0, z: 0 };
const splitList = (value: string) => value.split(/[,，\n]/u).map(item => item.trim()).filter(Boolean);
const text = (data: FormData, field: string) => String(data.get(field) ?? "").trim();
const boxFields = { min: "最小坐标", max: "最大坐标" } satisfies Record<keyof PartBox, string>;
const guideTextFields = [
  { key: "parentId", label: "上级导引 ID" },
  { key: "storeyId", label: "所属楼层 ID" },
] as const;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="workflow-field"><span>{label}</span>{children}</label>;
}

function parseArray(data: FormData, field: string, label: string) {
  let value: unknown;
  try { value = JSON.parse(text(data, field)); } catch { throw new Error(label + "需要有效的 JSON 数组。"); }
  if (!Array.isArray(value)) throw new Error(label + "需要有效的 JSON 数组。");
  return value;
}

function JsonArray({ name, label, value, example }: { name: string; label: string; value: unknown[] | undefined; example: string }) {
  return <Field label={label + "（JSON）"}><textarea className="workflow-code" name={name} rows={3}
    defaultValue={JSON.stringify(value, null, 2)} spellCheck={false} aria-description={example} /></Field>;
}

function PointFields({ label, value, change }: { label: string; value: Position; change: (next: Position) => void }) {
  return <fieldset className="workflow-point"><legend>{label}</legend>{axes.map(axis => <Field key={axis} label={axis.toUpperCase()}>
    <input aria-label={label + " " + axis.toUpperCase()} type="number" step={1} required value={Number.isNaN(value[axis]) ? "" : value[axis]}
      onChange={event => change({ ...value, [axis]: event.target.valueAsNumber })} />
  </Field>)}</fieldset>;
}

function Boxes({ boxes, change }: { boxes: readonly PartBox[]; change: (boxes: PartBox[]) => void }) {
  return <div className="workflow-boxes">
    {boxes.map((box, index) => <div key={index}>
      <strong>范围 {index + 1}</strong>
      {(["min", "max"] as const).map(key => <PointFields key={key} label={boxFields[key] + " " + (index + 1)}
        value={box[key]} change={value => change(boxes.map((item, i) => i === index ? { ...item, [key]: value } : item))} />)}
      {boxes.length > 1 && <button type="button" onClick={() => change(boxes.filter((_, i) => i !== index))}>移除此范围</button>}
    </div>)}
    <button type="button" onClick={() => change([...boxes, { min: origin, max: origin }])}>添加范围</button>
  </div>;
}

const validBox = ({ min, max }: PartBox) => axes.every(axis =>
  Number.isSafeInteger(min[axis]) && Number.isSafeInteger(max[axis]) && min[axis] <= max[axis]);

function GuideFields({ guide, exterior, change }: { guide: WorkflowGuide; exterior: boolean; change: (guide: WorkflowGuide) => void }) {
  function optionalField<K extends "parentId" | "storeyId" | "front" | "openingIntent">(key: K, value: WorkflowGuide[K]) {
    change({ ...guide, [key]: value || undefined });
  }
  return <>
    <p>导引 ID <code>{guide.guideId}</code></p>
    <div className="workflow-field-grid">
      <Field label="导引名称"><input value={guide.name} required onChange={event => change({ ...guide, name: event.target.value })} /></Field>
      <Field label="导引用途"><select value={guide.kind} onChange={event => change({ ...guide, kind: event.target.value as WorkflowGuide["kind"] })}>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></Field>
      {guideTextFields.map(field => <Field key={field.key} label={field.label}>
        <input value={guide[field.key] ?? ""} onChange={event => optionalField(field.key, event.target.value)} />
      </Field>)}
      <Field label="导引朝向"><select value={guide.front ?? ""} onChange={event => optionalField("front", event.target.value as WorkflowFront)}>
        <option value="">随主体</option>{fronts.map(front => <option key={front}>{front}</option>)}</select></Field>
      <Field label="开放意图"><input value={guide.openingIntent ?? ""} title="围护密封自动豁免 open_gallery、balcony 和 courtyard"
        onChange={event => optionalField("openingIntent", event.target.value)} /></Field>
      {exterior && <label><input type="checkbox" checked={guide.symmetryIntent === true}
        onChange={event => change({ ...guide, symmetryIntent: event.target.checked })} /> 此导引要求立面对称</label>}
    </div>
    <Boxes boxes={guide.boxes} change={boxes => change({ ...guide, boxes })} />
  </>;
}

type InputProps = {
  instance: WorkflowBoardStage; id: string; run?: WorkflowRun;
  projectId: string; revision: number; shellMarker?: string; buildBounds?: WorkflowBoardBounds;
  preset: WorkflowPreset; scene: WorkflowSceneState; size: WorkflowSize; disabled: boolean;
  selected?: string; select: (id: string) => void; onDraft: (draft: WorkflowBoardDraft) => void;
  submit: (input: Record<string, unknown>) => void;
};

function InputForm({ id, disabled, legend, children, submit }: Pick<InputProps, "id" | "disabled"> & {
  legend: string; children: ReactNode; submit: (data: FormData) => void;
}) {
  const [problem, setProblem] = useState("");
  return <form id={id} className="workflow-input" onSubmit={event => {
    event.preventDefault();
    setProblem("");
    try { submit(new FormData(event.currentTarget)); } catch (error) { setProblem(errorText(error)); }
  }}><fieldset disabled={disabled}><legend>{legend}</legend>{children}
    {problem && <p role="alert" className="workflow-problem">{problem}</p>}
  </fieldset></form>;
}

function FrontField({ value, change }: { value: WorkflowFront; change: (front: WorkflowFront) => void }) {
  return <Field label="建筑朝向"><select value={value} onChange={event => change(event.target.value as WorkflowFront)}>
    {fronts.map(front => <option key={front}>{front}</option>)}</select></Field>;
}

function DeliveryFields({ delivery, planning = false }: { delivery?: WorkflowDelivery; planning?: boolean }) {
  const savedWalk = delivery?.kind === "walkable" ? delivery : undefined;
  const [walkable, setWalkable] = useState(Boolean(savedWalk));
  return <>
    <label><input type="checkbox" name="walkable" checked={walkable} onChange={event => setWalkable(event.target.checked)} /> 要求具名目的地可达</label>
    {walkable && <WalkFields planning={planning} initial={savedWalk} />}
  </>;
}

function deliveryInput(data: FormData, declareStructure: boolean) {
  if (data.has("walkable")) return { delivery: { kind: "walkable", ...walkQuery(data) } };
  return declareStructure ? { delivery: { kind: "structure" } } : {};
}

function PlotInput({ id, instance, run, size, disabled, submit }: InputProps) {
  const saved = run ? workflowArtifactWith(run, instance.id, "macro") : undefined;
  const macro = saved?.macro ?? createWorkflowPlot(size);
  const [front, setFront] = useState(macro.front);
  return <InputForm id={id} disabled={disabled} legend="地块规划" submit={data => {
    submit({ macro: createWorkflowPlot(size, { front, storeys: parseArray(data, "storeys", "楼层") }), ...deliveryInput(data, true) });
  }}>
    <p>plot · (0, 0, 0) → ({size.width - 1}, {size.height - 1}, {size.length - 1})</p>
    <FrontField value={front} change={setFront} />
    <DeliveryFields delivery={saved?.delivery} planning />
    <details><summary>高级参数 · 楼层</summary><Storeys value={macro.storeys} /></details>
  </InputForm>;
}

function Storeys({ value }: { value: MacroSpatialSpec["storeys"] }) {
  return <JsonArray name="storeys" label="楼层" value={value} example="字段 storeyId, floor, surfaceY, nextFloorBottomY" />;
}

type StageInputProps<K extends WorkflowBoardStage["typeId"]> = Omit<InputProps, "instance"> & {
  instance: Extract<WorkflowBoardStage, { typeId: K }>;
};

function initialLayout({ run, preset, instance, scene, size }: StageInputProps<"layout">, floor: FloorScene | null): WorkflowBoardDraft {
  const saved = workflowLayoutArtifact(run?.artifacts[instance.id]);
  const nodeId = instance.id;
  if (saved) return saved;
  if (instance.config.scope === "exterior") {
    try { return { nodeId, macro: starterMacro(size) }; }
    catch { return { nodeId, macro: { guides: [], front: "+z", storeys: [] } }; }
  }
  try {
    if (run?.shellSource === "imported_shell" && floor) {
      return { nodeId, interior: importedInterior(importedEnvelope(scene, floor.scene.query), "") };
    }
    return { nodeId, interior: starterInterior(scene, preset, run && workflowInputSource(run, nodeId, "MACRO_GUIDES")) };
  } catch {
    return { nodeId, interior: { baseMarker: scene.shellLock?.baseMarker ?? "", guides: [], entry: origin,
      portals: [], clearances: [], mechanicalAxes: [], permits: [] } };
  }
}

const interiorFields = [
  { name: "portals", label: "门户", example: "字段 portalId, from, to, position, facing" },
  { name: "clearances", label: "净空", example: "字段 guideId, boxes" },
  { name: "mechanicalAxes", label: "传动轴线", example: "字段 guideId, from, to" },
] as const;

const invalidBounds = (plan: MacroSpatialSpec | InteriorLayoutSpec) =>
  [...plan.guides, ...layoutPermits(plan)].some(item => !item.boxes.every(validBox));

function LayoutInput(props: StageInputProps<"layout">) {
  const { id, selected, select, disabled, onDraft, submit } = props;
  const floor = useContext(FloorSceneContext);
  const [draft, setDraft] = useState(() => initialLayout(props, floor));
  const { run, instance } = props;
  const imported = run?.shellSource === "imported_shell";
  const plansBeforeShell = Boolean(run && workflowInputSource(run, instance.id, "MACRO_GUIDES"));
  const definesShellBasis = imported || plansBeforeShell;
  const [newId, setNewId] = useState("");
  const saved = run?.artifacts[instance.id];
  const delivery = run && workflowArtifactWith(run, instance.id, "macro")?.delivery;
  const layout = boardLayout(draft);
  const permits = layoutPermits(layout);
  const items = workflowLayoutItems(layout);
  const active = items.find(item => item.id === selected) ?? items.find(item => item.kind === "guide");

  function update(next: WorkflowBoardDraft) {
    setDraft(next);
    if (!invalidBounds(boardLayout(next))) onDraft(next);
  }

  function updateGuides(guides: WorkflowGuide[]) {
    update("macro" in draft ? { ...draft, macro: { ...draft.macro, guides } } : { ...draft, interior: { ...draft.interior, guides } });
  }

  function submitLayout(data: FormData) {
    if (!layout.guides.length || layout.guides.some(item => !item.name.trim()) || invalidBounds(layout)) {
      throw new Error("请检查所有导引名称与坐标范围。最小坐标不得超过最大坐标。");
    }
    if ("macro" in draft) {
      const macro: MacroSpatialSpec = { ...draft.macro, storeys: parseArray(data, "storeys", "楼层"),
        bays: text(data, "bays") ? parseArray(data, "bays", "开间") : undefined };
      submit({ macro, ...deliveryInput(data, Boolean(delivery)) });
    } else {
      const interior: InteriorLayoutSpec = { ...draft.interior, portals: parseArray(data, "portals", "门户"),
        clearances: parseArray(data, "clearances", "净空"), mechanicalAxes: parseArray(data, "mechanicalAxes", "传动轴线"),
        permits: [...draft.interior.permits, ...(data.has("additionalPermits") ? parseArray(data, "additionalPermits", "新增开洞许可") : [])] };
      if (definesShellBasis && !saved) {
        const { baseMarker, ...plan } = interior;
        submit({ interior: plan });
      } else submit({ interior });
    }
  }

  return <InputForm id={id} disabled={disabled} legend="导引编辑" submit={submitLayout}>
      <p>坐标为世界格坐标，两端均包含。点选线框或在此选择导引，同一边上的导引可重复点击切换。</p>
      {"macro" in draft ? <div className="workflow-field-grid">
        <FrontField value={draft.macro.front} change={front => update({ ...draft, macro: { ...draft.macro, front } })} />
        <Field label="檐口高度 Y（可选）"><input type="number" value={draft.macro.eaveY ?? ""}
          onChange={event => update({ ...draft, macro: { ...draft.macro,
            eaveY: event.target.value ? event.target.valueAsNumber : undefined } })} /></Field>
      </div> : <PointFields label="入口坐标" value={draft.interior.entry} change={entry => update({ ...draft, interior: { ...draft.interior, entry } })} />}
      {"macro" in draft && props.preset !== "replication" && <DeliveryFields delivery={delivery} />}
      {active && <Field label="编辑导引或开洞许可"><select value={active.id} onChange={event => select(event.target.value)}>
        {items.map(item => <option key={item.id} value={item.id}>{item.label}{item.kind === "guide" && " · " + item.item.guideId}</option>)}
      </select></Field>}
      {active?.kind === "guide" && <>
        <GuideFields guide={active.item} exterior={"macro" in draft}
          change={next => updateGuides(layout.guides.map(item => item.guideId === active.item.guideId ? next : item))} />
        <button type="button" onClick={() => updateGuides(layout.guides.filter(item => item.guideId !== active.item.guideId))}>移除导引</button>
      </>}
      {active?.kind === "permit" && "interior" in draft && <>
        <p>宿主 <code>{active.item.hostPartId}</code> · {active.item.purpose}</p>
        <Boxes boxes={active.item.boxes} change={boxes => update({ ...draft, interior: { ...draft.interior,
          permits: permits.map(item => item.apertureId === active.item.apertureId ? { ...item, boxes } : item) } })} />
        <button type="button" onClick={() => update({ ...draft, interior: { ...draft.interior,
          permits: permits.filter(item => item.apertureId !== active.item.apertureId) } })}>移除开洞许可</button>
      </>}
      <div className="workflow-inline">
        <Field label="新增导引 ID"><input value={newId} maxLength={96} onChange={event => setNewId(event.target.value)} /></Field>
        <button type="button" disabled={!newId.trim() || layout.guides.some(item => item.guideId === newId.trim())} onClick={() => {
          const guideId = newId.trim();
          updateGuides([...layout.guides, { guideId, name: guideId, kind: "macro" in draft ? "mass" : "room",
            boxes: [{ min: origin, max: origin }] }]);
          select(workflowGuideKey(guideId));
          setNewId("");
        }}>添加导引</button>
      </div>
      <details><summary>高级参数 · 布局数据</summary>
        {"macro" in draft ? <>
          <Storeys value={draft.macro.storeys} />
          <JsonArray name="bays" label="开间（可选）" value={draft.macro.bays} example="字段 guideId, axis, stride, postWidth, exempt, symmetryIntent" />
        </> : <>
          <p>{plansBeforeShell ? "宏观规划依据" : "外壳标记"} <code>{draft.interior.baseMarker}</code></p>
          {interiorFields.map(field => <JsonArray key={field.name} {...field} value={draft.interior[field.name]} />)}
          {!definesShellBasis && <JsonArray name="additionalPermits" label="新增开洞许可" value={[]} example="字段 apertureId, hostPartId, purpose, baseMarker, boxes" />}
        </>}
      </details>
  </InputForm>;
}

function inputPlan({ run, preset, instance }: InputProps) {
  const planArtifact = run && (instance.typeId === "brief" ? run.artifacts[instance.id] :
    workflowInputArtifact(run, instance.id, "SEMANTIC_PLAN"));
  return planArtifact && "plan" in planArtifact ? planArtifact.plan : starterSemanticPlan(preset);
}

function BriefInput(props: InputProps) {
  const { id, disabled, submit } = props;
  const { brief, style, components, roles } = inputPlan(props);
  return <InputForm id={id} disabled={disabled} legend="建筑需求" submit={data => {
    submit({ plan: { brief: text(data, "brief"), style: text(data, "style"),
      components: splitList(text(data, "components")), roles: splitList(text(data, "roles")) } });
  }}>
    <Field label="建筑简述"><textarea name="brief" rows={3} defaultValue={brief} required /></Field>
    <Field label="风格"><input name="style" defaultValue={style} required /></Field>
    <Field label="构件（每行一项）"><textarea name="components" rows={3} defaultValue={components.join("\n")} required /></Field>
    <Field label="材质角色（每行一项）"><textarea name="roles" rows={3} defaultValue={roles.join("\n")} required /></Field>
  </InputForm>;
}

function BoundPaletteInput(props: InputProps) {
  const { id, run, disabled, submit } = props;
  const { roles } = inputPlan(props);
  const paletteArtifact = run?.artifacts[props.instance.id];
  const bindings = paletteArtifact && "palette" in paletteArtifact
    ? Object.fromEntries(paletteArtifact.palette.roles.map(role => [role.roleId, role.state])) : starterMaterials;
  return <InputForm id={id} disabled={disabled} legend="材质角色" submit={data => {
    submit({ bindings: Object.fromEntries(roles.map(role => [role, text(data, role)])) });
  }}>
    <p>从本机已导入的方块目录填入完整状态。</p>
    {roles.map(role => <Field key={role} label={role}><input name={role} defaultValue={bindings[role] ?? ""} spellCheck={false} required /></Field>)}
  </InputForm>;
}

function readBoardBindings(data: FormData) {
  const bindings = JSON.parse(text(data, "bindings")) as unknown;
  if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) throw new Error("请提交角色到方块状态的 JSON 对象。");
  return { bindings };
}

function hasLinkedBrief(run: WorkflowRun | undefined, id: string) {
  return !!run && workflowInputSource(run, id, "SEMANTIC_PLAN") !== undefined;
}

function savedBoardBindings(run: WorkflowRun | undefined, id: string) {
  const saved = run && workflowArtifactWith(run, id, "palette");
  return saved ? Object.fromEntries(saved.palette.roles.map(role => [role.roleId, role.state])) : { "@wall": "minecraft:stone" };
}

function PaletteInput(props: InputProps) {
  const { run, instance, id, disabled, submit } = props;
  if (hasLinkedBrief(run, instance.id)) return <BoundPaletteInput {...props} />;
  const saved = savedBoardBindings(run, instance.id);
  return <InputForm id={id} disabled={disabled} legend="材质角色" submit={data => submit(readBoardBindings(data))}>
    <Field label="材质绑定（JSON）"><textarea name="bindings" defaultValue={JSON.stringify(saved, null, 2)} rows={5} required /></Field>
  </InputForm>;
}

type ConstructionScope = Awaited<ReturnType<typeof workflowBuildScopeAt>>;
type BuildProps = StageInputProps<"build">;

function boardScopeBounds(size: WorkflowSize, bounds?: WorkflowBoardBounds) {
  return bounds ?? { projectBounds: buildProjectBounds(size) };
}

function useConstructionScope({ projectId, revision, shellMarker, size, run, scene, instance, buildBounds }: BuildProps, floor: FloorScene | null) {
  const [result, setResult] = useState<{ scope?: ConstructionScope; issue?: string }>();
  useEffect(() => {
    if (!run || !floor) return;
    const abort = new AbortController();
    setResult(undefined);
    const context = { projectId, revision, size, ...boardScopeBounds(size, buildBounds) };
    void workflowBuildScopeAt(run, instance.id, scene, context, floor.scene.query, shellMarker).then(
      scope => { if (!abort.signal.aborted) setResult({ scope }); },
      error => { if (!abort.signal.aborted) setResult({ issue: errorText(error) }); });
    return () => abort.abort();
  }, [projectId, revision, shellMarker, size, run, scene, instance.id, floor, buildBounds]);
  return result;
}

function ConstructionInput(props: BuildProps) {
  const floor = useContext(FloorSceneContext);
  const result = useConstructionScope(props, floor);
  if (!props.run) return <ConstructionJobs {...props} guides={createWorkflowPlot(props.size).guides} defaultGuideId="plot" />;
  if (!result?.scope) return <p role="status">{result?.issue ?? "正在读取施工范围…"}</p>;
  return <ConstructionJobs {...props} scene={result.scope.scene} guides={result.scope.guides}
    defaultGuideId={result.scope.defaultGuideId} imported={result.scope.shell?.source === "imported_shell"} />;
}

function localPartId(partId: string, prefix?: string) {
  return prefix && partId.startsWith(prefix) ? partId.slice(prefix.length) : partId;
}

function ConstructionJobs({ id, instance, run, scene, disabled, submit, guides, defaultGuideId, imported }: BuildProps & {
  guides: WorkflowGuide[]; defaultGuideId?: string; imported?: boolean;
}) {
  const { id: nodeId, config } = instance;
  const paletteArtifact = run && workflowInputArtifact(run, nodeId, "ROLE_PALETTE");
  const rooms = scene.interior;
  const examples = imported && rooms && paletteArtifact && "palette" in paletteArtifact ? importedInteriorJobs(rooms, paletteArtifact.palette) : [];
  function exampleCode(guideId: string) {
    const job = examples.find(example => example.guideId === guideId);
    return job && starterJobSource(job, scene).code;
  }
  const candidate = run?.artifacts[nodeId];
  const owners = candidate && "candidate" in candidate ? candidate.candidate.ownership : scene.ownership;
  const scopedParts = run?.nodes[nodeId]?.stalePartIds ?? [];
  const selectedPart = owners.find(owner => owner.partId === scopedParts[0]);
  const [guideId, setGuideId] = useState(selectedPart?.guideId ?? defaultGuideId ?? examples[0]?.guideId ?? guides[0]?.guideId ?? "");
  const [partId, setPartId] = useState(localPartId(selectedPart?.partId ?? "", config.partPrefix));
  const [multiple, setMultiple] = useState(scopedParts.length > 1);

  function submitForm(data: FormData) {
    const shared = { seed: Number(text(data, "seed")), replacePart: data.has("replacePart"), autoConnect: data.has("autoConnect") };
    if (multiple) {
      const jobs = parseArray(data, "jobs", "部件程序");
      if (!jobs.length) throw new Error("请填写至少一个部件程序。");
      submit({ ...shared, jobs });
    } else {
      const rotate = text(data, "rotate");
      const job = { code: text(data, "code"), ...(guideId !== defaultGuideId && { guideId }), partId: partId.trim() || guideId,
        ...(rotate && { rotate: Number(rotate) }) };
      submit({ ...shared, jobs: [job] });
    }
  }

  return <InputForm id={id} disabled={disabled} submit={submitForm} legend="施工程序">
    {defaultGuideId && <p>默认导引 · {defaultGuideId}</p>}
    <div className="workflow-field-grid">
      <Field label="施工范围"><select value={multiple ? "multiple" : "single"} onChange={event => setMultiple(event.target.value === "multiple")}>
        <option value="single">单个部件</option><option value="multiple">多个部件</option>
      </select></Field>
      <Field label="随机种子"><input type="number" name="seed" defaultValue={1} min={0} max={0xffffffff} step={1} required /></Field>
      {!multiple && <>
        <Field label="导引"><select aria-label="导引" value={guideId} onChange={event => { setGuideId(event.target.value); setPartId(""); }} required>
          {guides.map(guide => <option key={guide.guideId} value={guide.guideId}>{guide.name} · {guide.guideId}</option>)}</select></Field>
        <Field label="部件 ID"><input value={partId} required={defaultGuideId === "plot"} placeholder={guideId} onChange={event => setPartId(event.target.value)} /></Field>
        <Field label="绕 Y 轴旋转"><select name="rotate"><option value="">按程序设置</option>
          {[0, 1, 2, 3].map(turn => <option key={turn} value={turn}>{turn * 90}°</option>)}</select></Field>
      </>}
    </div>
    <label><input type="checkbox" name="replacePart" defaultChecked={(run?.nodes[nodeId]?.attempt ?? 0) > 0} /> 替换目标部件</label>
    <label><input type="checkbox" name="autoConnect" defaultChecked /> 自动连接</label>
    {multiple ? <details><summary>高级参数 · 部件程序</summary><JsonArray name="jobs" label="部件程序" value={scopedParts.map(id => {
      const guideId = owners.find(owner => owner.partId === id)?.guideId ?? id;
      return { partId: localPartId(id, config.partPrefix), guideId, code: exampleCode(guideId) ?? "" };
    })} example="字段 partId, guideId, code，可选 replacePart 或 rotate。" /></details> :
      <Field label="施工代码"><textarea className="workflow-code" name="code" rows={7} spellCheck={false}
        defaultValue={exampleCode(guideId)} maxLength={programLimits.maxSourceCharacters} required /></Field>}
  </InputForm>;
}

type EditorId = NonNullable<(typeof workflowModuleRegistry)[keyof typeof workflowModuleRegistry]["inputEditor"]>;
const inputPanels = {
  brief: BriefInput,
  palette: PaletteInput,
  layout: (props: StageInputProps<"layout">) => props.instance.config.guides === "plot" ? <PlotInput {...props} /> : <LayoutInput {...props} />,
  build: ConstructionInput,
} satisfies { [K in EditorId]: ComponentType<StageInputProps<K>> };

export function WorkflowBoardInput(props: InputProps) {
  const editor = workflowModuleRegistry[props.instance.typeId].inputEditor;
  if (!editor) return null;
  // Each module's editor ID equals its type ID. The mapped panel table checks that binding at definition time.
  const Panel = inputPanels[editor] as ComponentType<InputProps>;
  return <Panel {...props} />;
}
