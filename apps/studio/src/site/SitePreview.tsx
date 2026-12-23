import { useLayoutEffect, useMemo, useState } from "react";
import { normalizeFilterSpec } from "../../../../packages/core/src/renderProtocol.ts";
import { add, envelope, sub, type SiteFrame, type XYZ } from "../../../../packages/masterplan/src/index.ts";
import { pageSceneFromRoot } from "../projectSceneProjection.ts";
import { useViewportModule } from "../editor/viewportModel.ts";
import { perf } from "../perf.ts";
import type { ViewportMaterials } from "../BuildViewport.tsx";
import { reduceSiteLod, SITE_EXACT_CELL_LIMIT, trackSiteLodTarget, type SiteLodDetail, type SiteLodPressure } from "./lodPolicy.ts";
import { siteScene, siteTerrain } from "./siteScene.ts";

type Props = { frame: SiteFrame; selected?: string; select(id: string): void; materials: ViewportMaterials };
function relief(frame: SiteFrame) {
  const terrain = siteTerrain(frame);
  return terrain.regions.map((rect,key) => {
    const width = rect.maxX-rect.minX+1, length = rect.maxZ-rect.minZ+1;
    const canvas = document.createElement("canvas");
    const stride = Math.max(1,Math.ceil(Math.max(width,length)/384));
    canvas.width = Math.ceil(width/stride);
    canvas.height = Math.ceil(length/stride);
    const ctx = canvas.getContext("2d")!;
    for (let z=0; z<canvas.height; z++) for (let x=0; x<canvas.width; x++) {
      const y = terrain.column(rect.minX+x*stride,rect.minZ+z*stride).surfaceY;
      ctx.fillStyle = `hsl(${Math.max(30,130-y*.65)} 25% ${Math.min(90,55+y*.13)}%)`;
      ctx.fillRect(x,z,1,1);
    }
    return { key,rect,width,length,src:canvas.toDataURL() };
  });
}

function MapPlan({ frame, selected, select }: Props) {
  const { plan } = frame;
  const layers = useMemo(() => relief(frame), [frame]);
  const entries = [...plan.units, ...plan.instances];
  const { min,max } = envelope([...entries.flatMap(entry => entry.territory), ...layers.map(({ rect }) => ({
    min: [rect.minX,0,rect.minZ] as XYZ, max: [rect.maxX,0,rect.maxZ] as XYZ }))]);
  const [width,,length] = add(sub(max,min), [1,1,1]);
  const scale = Math.max(width, length) / 500;
  const pad = 36 * scale;
  const order = entries.slice().sort((a,b) => Number(a.id === selected) - Number(b.id === selected));
  return <svg className="site-map" aria-label="总装二维规划图" viewBox={[-pad,-pad,width+2*pad,length+2*pad].join(" ")}>
    {layers.map(({key,rect,width,length,src}) => <image key={key} href={src} x={rect.minX-min[0]} y={rect.minZ-min[2]}
      width={width} height={length} preserveAspectRatio="none" />)}
    {plan.parcels.map(({ id, rect }) => <rect key={id} x={rect.minX-min[0]} y={rect.minZ-min[2]}
      width={rect.maxX-rect.minX+1} height={rect.maxZ-rect.minZ+1} fill="#e7e1ce" fillOpacity=".5" stroke="#665d42" strokeWidth={scale} />)}
    {plan.keepouts.map(({id,rect}) => <rect key={id} x={rect.minX-min[0]} y={rect.minZ-min[2]}
      width={rect.maxX-rect.minX+1} height={rect.maxZ-rect.minZ+1} fill="#bf654e" fillOpacity=".4" />)}
    {order.map(entry => {
      const box = envelope(entry.territory);
      const x = (box.min[0]+box.max[0]+1)/2-min[0], z = (box.min[2]+box.max[2]+1)/2-min[2];
      return <g key={entry.id} role="button" tabIndex={0} aria-label={entry.name} onClick={() => select(entry.id)}
        onKeyDown={event => { if (event.key === "Enter") select(entry.id); }}>
        {entry.territory.map(({ min: lo, max: hi }, i) => <rect key={i} x={lo[0]-min[0]} y={lo[2]-min[2]}
          width={hi[0]-lo[0]+1} height={hi[2]-lo[2]+1} fill={selected === entry.id ? "#a6cec1" :
            "content" in entry ? "#d9d8ea" : entry.kind === "connector" ? "#f2d5ad" : "#dbe6e9"}
          fillOpacity=".86" stroke="#45635f" strokeWidth={scale * (selected === entry.id ? 2.4 : 1)} />)}
        <text textAnchor="middle" x={x} y={z} dy=".35em" fontSize={scale*12} fill="#263f3c">{entry.name}</text>
      </g>;
    })}
    {plan.ports.map(port => {
      const unit = plan.units.find(u => u.id === port.unitId)!;
      const [x,,z] = sub(add(unit.origin,port.box.min),min);
      return <circle key={port.id} cx={x+.5} cy={z+.5} r={scale*4} fill="#ca6735"><title>{port.id}</title></circle>;
    })}
  </svg>;
}

const filter = normalizeFilterSpec({ display: { showGrid: false, showGround: false } });

function VolumePreview({ frame, selected, select, materials }: Props) {
  const { module, error } = useViewportModule();
  const [target,move] = useState<XYZ>();
  const [detail,setDetail] = useState<SiteLodDetail>({ budget: SITE_EXACT_CELL_LIMIT });
  const scene = useMemo(() => siteScene(frame,selected), [frame,selected]);
  const tracker = useMemo(() => trackSiteLodTarget(scene.center,move), [scene]);
  useLayoutEffect(() => tracker.cancel, [tracker]);
  const projection = useMemo(() => {
    try {
      const { root,sitePages,tiles,limited,k } = scene.project(target,detail.budget,detail.level);
      const page = { ...pageSceneFromRoot(root), sitePages };
      const siteLod = { tiles, onTarget: tracker.move,
        onPressure(reason: SiteLodPressure) {
          const next = reduceSiteLod(detail,k,reason);
          if (!next) return false;
          perf?.count("siteLodReductions", 1, { pressure: reason, budget: next.budget, level: next.level ?? k });
          setDetail(next);
          return true;
        },
      };
      return { page, siteLod, limited, size:scene.size, resetKey:frame.plan.id, filter };
    } catch (error) { return { error: String(error) }; }
  }, [frame,scene,target,detail,tracker]);
  if ("error" in projection) return <p role="alert">{projection.error}</p>;
  if (!module) return <p>{error ?? "正在载入三维视图…"}</p>;
  return <>
    <module.BuildViewport materials={materials} scene={projection}
      interaction={{ tool: "inspect", onHit(hit) {
        if (!projection.page.query.blockAt(hit.x,hit.y,hit.z)) return;
        const p = add([hit.x,hit.y,hit.z], scene.origin);
        const owner = [...frame.plan.units,...frame.plan.instances].find(entry =>
          entry.territory.some(box => p.every((v,i) => v >= box.min[i] && v <= box.max[i])));
        if (owner) select(owner.id);
      } }} />
    <output className="site-caption">
      {(projection.limited || detail.level) && "已按预算缩减细节 · "}
      精确 {projection.page.query.blockCount.toLocaleString()} 格 · 远场 {projection.siteLod.tiles.size} 片
      {!!projection.siteLod.tiles.size && " · 代理仅供预览"}
    </output>
  </>;
}

export function SitePreview(props: Props) {
  const [volume, setVolume] = useState(false);
  const { plan } = props.frame;
  return <section className="site-preview">
    <div className="site-row">
      <button aria-pressed={!volume} onClick={() => setVolume(false)}>二维规划</button>
      <button aria-pressed={volume} onClick={() => setVolume(true)}>三维近场与远景</button>
      <span className="subtle">X 向东 · Z 向南 · {plan.units.length} 个单元</span>
    </div>
    <div className="site-drawing">
      {!plan.units.length && !plan.instances.length && !plan.parcels.length && plan.terrain.base.kind === "flat" ? <p>空白平地 · 新建单元或接入当前建筑</p>
        : volume ? <VolumePreview key={JSON.stringify([plan.id,props.frame.siteRev,props.selected])} {...props} /> : <MapPlan {...props} />}
    </div>
  </section>;
}
