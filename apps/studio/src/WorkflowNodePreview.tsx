import { useEffect, useRef, useState } from "react";
import type { PartBox, Position } from "../../../packages/core/src/parts.ts";
import type { InteriorLayoutSpec, MacroSpatialSpec, RolePaletteBinding, SemanticPlan, WorkflowArtifact, WorkflowGuide, WorkflowPreset,
  WorkflowSceneState, WorkflowSize } from "../../../packages/core/src/workflow.ts";
import { starterInterior, starterMacro, starterMaterials, starterSemanticPlan } from "./workflowStarter.ts";
import { boardLayout, workflowLayoutArtifact, workflowLayoutItems, type WorkflowBoardStage } from "./workflowBoardModel.ts";
import { getAgentBlockTone } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import type { WorkflowBuildingTarget } from "./workflow/workflowBoardState.ts";
import type { PaletteCatalog } from "./WorkflowPaletteStrip.tsx";
import "./workflow-node-preview.css";

const countLabel = (count: number, unit: string) => `${count.toLocaleString()} ${unit}`;

function PalettePreview({ roles, toneFor }: { roles: RolePaletteBinding["roles"]; toneFor: (state: string) => string | null }) {
  return <div className="workflow-palette-preview">
    <div className="workflow-swatches" aria-label="材质配色">
      {roles.slice(0, 8).map(role => {
        const color = role.state && toneFor(role.state);
        const label = `${role.roleId} · ${role.state || "未绑定"}${role.state && !color ? " · 无颜色数据" : ""}`;
        return <span key={role.roleId} className="workflow-swatch" style={{ backgroundColor: color ?? undefined }}
          data-missing-tone={!color || undefined} title={label} aria-label={label} />;
      })}
      {roles.length > 8 && <span className="workflow-preview-count">+{roles.length - 8}</span>}
    </div>
    <details>
      <summary>{countLabel(roles.length, "种材质角色")}</summary>
      <ul className="workflow-bindings workflow-preview-scroll">{roles.map(role => <li key={role.roleId}>
        <code>{role.roleId}</code> <span aria-hidden="true">→</span> <code>{role.state || "未绑定"}</code>{!role.writable && " · 只读"}
      </li>)}</ul>
    </details>
  </div>;
}

const guideColors: Record<WorkflowGuide["kind"], string> = {
  mass: "#547492", foundation: "#61726f", shell: "#46678e", roof: "#496b79", floor: "#3d817b",
  room: "#5276a4", corridor: "#258478", stair: "#a65d22", mechanical: "#825c92", opening: "#9b5429",
};

function boxFaces({ min, max }: PartBox): Position[][] {
  const point = (x: number, y: number, z: number) => ({ x, y, z });
  const x = max.x + 1, y = max.y + 1, z = max.z + 1;
  const top = [point(min.x, y, min.z), point(x, y, min.z), point(x, y, z), point(min.x, y, z)];
  return [
    [top[3], top[2], point(x, min.y, z), point(min.x, min.y, z)],
    [top[1], top[2], point(x, min.y, z), point(x, min.y, min.z)],
    top,
  ];
}

function GuideDiagram({ guides, interior, envelope }: { guides: readonly WorkflowGuide[]; interior: boolean; envelope: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const surface = canvas.current;
    const ctx = surface?.getContext("2d");
    if (!ctx) return;
    const { width, height } = ctx.canvas;
    ctx.clearRect(0, 0, width, height);
    const project = ({ x, y, z }: Position) => ({ x: (x - z) * .8, y: (x + z) * .38 - y * (interior ? 1.8 : 1) });
    const faces = guides.slice(0, 16).flatMap(guide => guide.boxes.slice(0, 6).map(box => ({
      area: (box.max.x - box.min.x + 1) * (box.max.z - box.min.z + 1),
      color: guideColors[guide.kind], faces: boxFaces(box).map(face => face.map(project)),
    })));
    if (!faces.length) return;
    const coords = faces.flatMap(item => item.faces.flat());
    const minX = Math.min(...coords.map(point => point.x)), maxX = Math.max(...coords.map(point => point.x));
    const minY = Math.min(...coords.map(point => point.y)), maxY = Math.max(...coords.map(point => point.y));
    const scale = Math.min((width - 24) / Math.max(1, maxX - minX), (height - 16) / Math.max(1, maxY - minY));
    const offsetX = width / 2 - (maxX + minX) * scale / 2, offsetY = height / 2 - (maxY + minY) * scale / 2;
    for (const item of faces.sort((a, b) => b.area - a.area)) {
      ctx.strokeStyle = item.color;
      ctx.fillStyle = item.color;
      ctx.lineWidth = 1.4;
      for (const face of item.faces) {
        ctx.beginPath();
        face.forEach(({ x, y }, index) => {
          if (index === 0) ctx.moveTo(offsetX + x * scale, offsetY + y * scale);
          else ctx.lineTo(offsetX + x * scale, offsetY + y * scale);
        });
        ctx.closePath();
        ctx.globalAlpha = .10;
        ctx.fill();
        ctx.globalAlpha = .68;
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;
  }, [guides, interior]);
  return <canvas className="workflow-guide-sketch" ref={canvas} width={240} height={92}
    role="img" aria-label={`${interior ? "室内" : "主体"}导引${envelope ? "包络预览" : "空间示意"}`} />;
}

function GuidePicker({ options, selected, showBuilding }: {
  options: { id: string; label: string }[];
  selected?: string; showBuilding: (id: string) => void;
}) {
  const [choice, setChoice] = useState(selected);
  const current = options.find(option => option.id === choice) ?? options[0];
  if (!current) return null;
  return <div className="workflow-guide-picker">
    <select aria-label="在三维中定位" value={current.id} onChange={event => setChoice(event.target.value)}>
      {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </select>
    <button type="button" title={current.label} onClick={() => showBuilding(current.id)}>在三维中查看导引</button>
  </div>;
}

function GuidePreview({ artifact, published, example, selectedGuide, showBuilding }: {
  artifact: { macro: MacroSpatialSpec } | { interior: InteriorLayoutSpec };
  published: boolean; example: boolean; selectedGuide?: string; showBuilding: (target: WorkflowBuildingTarget) => void;
}) {
  const layout = boardLayout(artifact);
  const options = published ? workflowLayoutItems(layout).filter(({ item }) => item.boxes.length > 0) : [];
  const envelope = layout.guides.some(guide => guide.loftProfile);
  return <div className="workflow-guide-preview">
    {layout.guides.length > 0 && <GuideDiagram guides={layout.guides} interior={"interior" in artifact} envelope={envelope} />}
    <p>{example && <span className="workflow-preview-count">模板示意 · </span>}
      {envelope && <span className="workflow-preview-count">包络预览 · </span>}
      {countLabel(layout.guides.length, "个导引")} · {"storeys" in layout ?
      `${countLabel(layout.storeys.length, "层")} · 朝向 ${layout.front}` :
      `${countLabel(layout.portals.length, "道门户")} · ${countLabel(layout.permits.length, "项开洞许可")}`}</p>
    <GuidePicker key={selectedGuide} options={options} selected={selectedGuide} showBuilding={guideId => showBuilding({ guideId })} />
  </div>;
}

function previewLayout(scope: "exterior" | "interior", size: WorkflowSize, scene: WorkflowSceneState, preset: WorkflowPreset) {
  try {
    const baseMarker = "preview";
    const partId = "upper-floor";
    if (scope === "exterior") return { macro: starterMacro(size) };
    const basis = scene.shellLock ? scene : { ...scene, macro: starterMacro(size), shellLock: { baseMarker, partIds: [partId] },
      ownership: [{ partId, guideId: partId, historyMarker: baseMarker, inputHash: "", engineVersion: "scoped_v2" as const, seed: 0, spans: [] }] };
    return { interior: starterInterior(basis, preset) };
  } catch { return undefined; }
}

export function WorkflowNodePreview({ artifact: saved, instance, preset, scene, size, catalog, showBuilding, availableIn3D, plan, selectedGuide, pendingCandidateId }: {
  artifact?: WorkflowArtifact; instance: WorkflowBoardStage; preset: WorkflowPreset; scene: WorkflowSceneState; size: WorkflowSize;
  catalog?: PaletteCatalog; showBuilding: (target?: WorkflowBuildingTarget) => void; availableIn3D: boolean;
  plan?: SemanticPlan; selectedGuide?: string; pendingCandidateId?: string;
}) {
  const artifact = saved?.nodeId === instance.id ? saved : undefined;
  if (artifact && "candidate" in artifact) {
    const { candidate } = artifact;
    const byPart = new Map(candidate.ownership.map(part => [part.partId, part.guideId]));
    const guideNames = new Map(scene.guides.map(guide => [guide.guideId, guide.name]));
    return <div className="workflow-candidate-preview">
      <div className="workflow-candidate-counts">
        <span><strong>{candidate.summary.added.toLocaleString()}</strong>新增</span>
        <span><strong>{candidate.summary.removed.toLocaleString()}</strong>移除</span>
        <span><strong>{candidate.summary.replaced.toLocaleString()}</strong>替换</span>
      </div>
      <details>
        <summary>{countLabel(candidate.affectedPartIds.length, "个部件")}</summary>
        <p>候选 <code title={candidate.candidateId}>{candidate.candidateId.slice(0, 12)}</code></p>
        <ul className="workflow-preview-scroll">{candidate.affectedPartIds.map(id => {
          const guide = byPart.get(id);
          const name = guide && (guideNames.get(guide) ?? guide);
          return <li key={id}><code>{id}</code>{name && name !== id && " · " + name}</li>;
        })}</ul>
      </details>
      {availableIn3D && <button type="button" onClick={() => showBuilding({ candidateId: pendingCandidateId })}>在三维中查看建筑</button>}
    </div>;
  }
  if (instance.typeId === "brief") {
    const plan = artifact && "plan" in artifact ? artifact.plan : starterSemanticPlan(preset);
    return <div className="workflow-node-description">
      <p><strong>{plan.style}</strong>{!artifact && <span className="workflow-preview-count"> · 模板示例</span>}</p>
      <p className="workflow-plan-brief" title={plan.brief}>{plan.brief}</p>
      <p className="workflow-preview-count">{countLabel(plan.components.length, "种构件")} · {countLabel(plan.roles.length, "种材质角色")}</p>
    </div>;
  }
  if (instance.typeId === "palette") {
    const roles = artifact && "palette" in artifact ? artifact.palette.roles : (plan ?? starterSemanticPlan(preset)).roles.map(roleId => ({
      roleId, state: starterMaterials[roleId] ?? "", writable: true, forms: {},
    }));
    return <>{!artifact && <p className="workflow-preview-count">模板材料 · 待绑定</p>}<PalettePreview roles={roles} toneFor={state => getAgentBlockTone(state, catalog)} /></>;
  }
  if (instance.typeId === "layout") {
    if (instance.config.guides === "plot" && !artifact) {
      const { width, height, length } = size;
      return <p>整块地 · {width} × {height} × {length} · plot</p>;
    }
    const layout = workflowLayoutArtifact(artifact) ?? previewLayout(instance.config.scope, size, scene, preset);
    return layout ? <GuidePreview artifact={layout} published={availableIn3D} example={!artifact} selectedGuide={selectedGuide} showBuilding={showBuilding} />
      : <p className="workflow-preview-count">等待空间规划</p>;
  }
  if (artifact && "base" in artifact) return <p>{countLabel(artifact.base.blockCount, "个方块")} · {countLabel(artifact.base.entityCount, "个方块实体")}</p>;
  return null;
}
