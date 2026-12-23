import { useEffect, useRef, useState, type FormEvent } from "react";
import type { NewWorld, XYZ } from "../../../../packages/masterplan/src/manifest.ts";
import type { SiteStore } from "../../../../packages/masterplan/src/siteStore.ts";
import { createMemoryZipSink, writeSiteWorld } from "../../../../packages/world-save/src/index.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { openDesktopWorldDirectory, worldExportMessage, worldHandoff } from "../worldDirectory.ts";
import { worldNameStem } from "../worldName.ts";
import { inspectSiteCirculation as circulation } from "@voxel/workflow-kernel/workflowInspection";
import { downloadBrowserBlob } from "../projectStore/streams.ts";

const rules = [
  ["keepInventory", "死亡后保留物品"],
  ["doDaylightCycle", "昼夜变化"],
  ["doWeatherCycle", "天气变化"],
  ["doMobSpawning", "生成生物"],
  ["mobGriefing", "生物可影响方块"],
] as const;

function readTarget(form: HTMLFormElement): NewWorld {
  const fields = new FormData(form);
  const value = (key: string) => String(fields.get(key) ?? "").trim();
  const levelName = value("levelName");
  const coordinates = ["x", "y", "z"].map(value);
  const customSpawn = coordinates.some(Boolean);
  if (customSpawn && coordinates.some((coordinate) => !coordinate)) throw new Error("请填写全部三个出生点坐标。");
  const gameRules: NonNullable<NewWorld["gameRules"]> = Object.fromEntries(rules.map(([key]) => [key, fields.has(key)]));
  gameRules.randomTickSpeed = Number(value("randomTickSpeed"));
  return { kind: "new-world", id: crypto.randomUUID(), name: levelName, levelName, seed: value("seed"),
    biome: value("biome"), gameRules, ...(customSpawn && { spawn: coordinates.map(Number) as XYZ }) };
}

export function NewWorldPanel({ store,verifyDelivery }: { store: SiteStore; verifyDelivery(): Promise<void> }) {
  const active = useRef<AbortController>(undefined);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const desktop = !!getNativeBridge();
  useEffect(() => () => { active.current?.abort(); }, [store]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) return;
    const job = new AbortController();
    const frame = store.frame;
    active.current = job;
    setRunning(true);
    setError("");
    setNotice("");
    try {
      const target = readTarget(event.currentTarget);
      await verifyDelivery();
      job.signal.throwIfAborted();
      const stem = worldNameStem(target.name);
      const archive = desktop ? undefined : createMemoryZipSink(stem);
      const out = archive ?? await openDesktopWorldDirectory(stem, job.signal);
      if (!out) { setNotice("已取消导出。"); return; }
      const report = await writeSiteWorld({ ...frame, circulation }, target, out, { signal: job.signal });
      job.signal.throwIfAborted();
      const name = archive ? `${stem}.zip` : stem;
      if (archive) downloadBrowserBlob(name, new Blob([archive.takeBytes()], { type: "application/zip" }));
      setNotice(`已导出 ${name}，写入 ${report.chunks} 个区块。`);
    } catch (cause) {
      if (job.signal.aborted) setNotice("已取消导出。");
      else setError(worldExportMessage(cause));
    } finally {
      active.current = undefined;
      setRunning(false);
    }
  }

  return <section className="site-world" aria-labelledby="site-world-title">
    <h3 id="site-world-title">导出新世界</h3>
    <form onSubmit={submit}>
      <p>{worldHandoff}</p>
      <p>布局 r{store.frame.siteRev} · {store.frame.plan.terrain.base.kind === "heightfield" ? "高度场与外沿" : "平地"} ·
        {store.frame.plan.terrain.ops.length} 处整地。精确快照和构建收据随世界导出。</p>
      <p>{desktop ? "选择新世界的父目录。新目录名由世界名称生成，重名时会停止导出。" :
        "下载新世界 ZIP 后请解压到新的存档目录。超过 128 MiB 时请用桌面版导出。"}</p>
      <fieldset disabled={running}>
        <label>世界名称 <input name="levelName" required maxLength={100} defaultValue="Archivox" /></label>
        <label>种子 <input name="seed" required defaultValue="0" pattern="-?[0-9]{1,19}" /></label>
        <label>群系 <select name="biome" defaultValue="minecraft:plains">
          <option value="minecraft:plains">平原</option>
          <option value="minecraft:desert">沙漠</option>
          <option value="minecraft:forest">森林</option>
          <option value="minecraft:taiga">针叶林</option>
          <option value="minecraft:snowy_plains">雪原</option>
        </select></label>
        <fieldset>
          <legend>出生点</legend>
          <p>留空时使用站点入口。没有入口时使用原点的地面。</p>
          <div className="site-row site-xyz">
            <label>X <input name="x" type="number" min={-29999983} max={29999983} step={1} /></label>
            <label>Y <input name="y" type="number" min={-64} max={319} step={1} /></label>
            <label>Z <input name="z" type="number" min={-29999983} max={29999983} step={1} /></label>
          </div>
        </fieldset>
        <fieldset>
          <legend>游戏规则</legend>
          {rules.map(([key, label]) => <label key={key}><input name={key} type="checkbox" /> {label}</label>)}
          <label>随机刻速度 <input name="randomTickSpeed" type="number" min={0} max={2147483647} step={1} required defaultValue={0} /></label>
        </fieldset>
        <button type="submit" className="primary">{desktop ? "选择父目录并导出" : "下载新世界 ZIP"}</button>
      </fieldset>
      {running && <button type="button" onClick={() => active.current?.abort()}>取消导出</button>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  </section>;
}
