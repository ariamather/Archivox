import { useEffect, useInsertionEffect, useRef, useState } from "react";
import type { Position, SceneBlock, SceneQueryHandle } from "../../../packages/core/src/index";
import { RedstoneTrial, isCircuitWalkInput, isCurrentCircuitQuery, redstoneState, scanCircuit, type CircuitSound } from "./redstone";
import { parseBlockState } from "../../../packages/mod-resources/src/blockstates";
import { noteFrequency } from "../../../packages/schematic/src/note-instruments";
import { redstoneCellKey } from "./agentNavigationRedstone";
import type { PerfSceneToken } from "./perf";
import type { Size } from "./scene";

type CircuitInput = readonly SceneBlock[] | SceneQueryHandle;
type CircuitState = { input: CircuitInput; enabled: boolean; running: boolean; held: boolean; tps: number;
  trial?: RedstoneTrial; foot?: string; walked?: string };
let audio: AudioContext | undefined;

function playLocalSound(sound: CircuitSound) {
  if (typeof AudioContext !== "function") return;
  try {
    audio ??= new AudioContext();
    const oscillator = audio.createOscillator();
    const envelope = audio.createGain();
    const start = audio.currentTime;
    const duration = sound.kind === "bell" ? 0.65 : sound.kind === "fuse" ? 0.3 : 0.23;
    if (sound.kind === "note") {
      oscillator.type = /bass|guitar|banjo|didgeridoo|pling|xylophone/.test(sound.instrument) ? "triangle"
        : /drum|snare|hat|creeper|trumpet/.test(sound.instrument) ? "square" : "sine";
      oscillator.frequency.setValueAtTime(noteFrequency(sound.note, sound.instrument), start);
    } else {
      oscillator.type = sound.kind === "bell" ? "sine" : "sawtooth";
      oscillator.frequency.setValueAtTime(sound.kind === "bell" ? 620 : sound.kind === "fuse" ? 160 : 90, start);
      if (sound.kind !== "bell") oscillator.frequency.exponentialRampToValueAtTime(38, start + duration);
    }
    envelope.gain.setValueAtTime(0.05, start);
    envelope.gain.exponentialRampToValueAtTime(0.001, start + duration);
    oscillator.connect(envelope).connect(audio.destination);
    void audio.resume().catch(() => {});
    oscillator.start(start);
    oscillator.stop(start + duration + 0.01);
  } catch { /* The device can block audio without changing the trial. */ }
}

function playCircuitSounds(trial: RedstoneTrial) {
  for (const sound of trial.drainSounds().slice(0, 6)) playLocalSound(sound);
}

function readCircuitInteger(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Expected an integer between ${min} and ${max}.`);
  }
  return value;
}

function circuitCell(value: unknown) {
  if (!value || typeof value !== "object") throw new Error("An action cell needs x, y and z.");
  const { x, y, z } = value as Record<string, unknown>;
  return { x: readCircuitInteger(x, 0, Number.MAX_SAFE_INTEGER), y: readCircuitInteger(y, 0, Number.MAX_SAFE_INTEGER),
    z: readCircuitInteger(z, 0, Number.MAX_SAFE_INTEGER) };
}

export function useCircuit(input: CircuitInput, size?: Size, auto = false, daylight = 15, queryHasCandidates = false, queryCold = false,
  perfToken?: PerfSceneToken) {
  const query = "forEachBlock" in input ? input : undefined;
  const scan = "forEachBlock" in input ? undefined : scanCircuit(input);
  const hasCandidates = scan?.hasCandidates ?? queryHasCandidates;
  const revision = query?.token.blockRevision;
  const projectId = query?.token.projectId;
  const [, refresh] = useState(0);
  const state = useRef<CircuitState>({ input, enabled: false, running: false, held: false, tps: 20 });
  const [prepared, setPrepared] = useState<CircuitState>();
  const yielding = useRef<RedstoneTrial | undefined>(undefined);
  const repaint = () => refresh(value => value + 1);
  const newTrial = () => {
    if (!hasCandidates || query && !isCurrentCircuitQuery(query)) return;
    const simulation = new RedstoneTrial(input, { perfToken, inside: size && (({ x, y, z }) =>
      x >= 0 && y >= 0 && z >= 0 && x < size.width && y < size.height && z < size.length) });
    simulation.setDaylight(daylight);
    simulation.advanceGameTicks(1);
    return simulation;
  };
  function isCurrentInput() {
    const current = state.current.input;
    return !("forEachBlock" in current) || isCurrentCircuitQuery(current);
  }
  const scene = useRef({ revision, projectId });
  let nextState = state.current;
  if (state.current.input !== input) {
    // Keep the prepared trial with React's render state until this input commits.
    if (prepared?.input === input) nextState = prepared;
    else {
      const changed = !query || queryCold || scene.current.projectId !== projectId || scene.current.revision !== revision || !isCurrentInput();
      const next = changed && (state.current.enabled || auto) ? newTrial() : undefined;
      nextState = changed ? { ...state.current, input, enabled: Boolean(next), running: Boolean(next && !state.current.held),
        trial: next, foot: undefined, walked: undefined } : { ...state.current, input };
      setPrepared(nextState);
    }
  }
  const { trial, running, enabled, tps } = nextState;
  useInsertionEffect(() => {
    if (state.current.input === input) return;
    // The viewport's layout effects and the live trial must see the same committed input.
    if (query && trial === state.current.trial) trial?.rebindQuery(query);
    scene.current = { revision, projectId };
    state.current = nextState;
  });
  useEffect(() => {
    if (!auto || !hasCandidates || state.current.trial) return;
    load(!state.current.held);
  }, [auto, hasCandidates, projectId, revision, query ? undefined : input]);
  useEffect(() => {
    if (!trial || state.current.trial !== trial || !isCurrentInput()) return;
    trial.setDaylight(daylight);
    repaint();
  }, [trial, daylight]);
  useEffect(() => {
    if (!running || !trial) return;
    let last = performance.now(), carry = 0;
    const timer = window.setInterval(() => {
      const now = performance.now();
      if (state.current.running && state.current.trial === trial && yielding.current !== trial && isCurrentInput()) {
        carry += (now - last) * tps / 1000;
        const ticks = Math.min(tps * 2, Math.floor(carry));
        carry -= Math.floor(carry);
        if (!ticks) { last = now; return; }
        trial.advanceGameTicks(ticks);
        playCircuitSounds(trial);
        repaint();
      }
      last = now;
    }, 1000 / 30);
    return () => clearInterval(timer);
  }, [trial, running, tps]);

  const preview = trial?.previewViewport() ?? (query ? undefined : input as readonly SceneBlock[]);
  function load(run: boolean) {
    if (!isCurrentInput()) return;
    const next = newTrial();
    if (!next && !state.current.trial) return;
    state.current.trial = next;
    state.current.enabled = Boolean(next);
    state.current.running = Boolean(next && run);
    state.current.foot = undefined;
    state.current.walked = undefined;
    repaint();
  }
  function enable(value: boolean) {
    if (value) { load(!state.current.held); return; }
    state.current.trial = undefined;
    state.current.enabled = false;
    state.current.running = false;
    state.current.foot = undefined;
    state.current.walked = undefined;
    repaint();
  }
  function setRunning(value: boolean) {
    state.current.held = !value;
    state.current.running = Boolean(value && state.current.trial);
    repaint();
  }

  async function command(args: Record<string, unknown>) {
    const action = args.action;
    if (typeof action !== "string" || !["start", "pause", "step", "reset", "use", "status"].includes(action)) throw new Error("Unknown redstone action.");
    const cell = action === "use" ? circuitCell(args.cell) : undefined;
    const cells = args.cells ?? [];
    if (!Array.isArray(cells) || cells.length > 256) throw new Error("Inspect at most 256 redstone cells.");
    const positions = cells.map(circuitCell);
    const speed = args.tps === undefined ? state.current.tps : readCircuitInteger(args.tps, 1, 200);
    const steps = action === "step" ? readCircuitInteger(args.ticks ?? 2, 1, 72000) : 0;
    if (!isCurrentInput()) throw new Error("The active redstone trial changed.");
    if (yielding.current && action !== "reset" && action !== "status") throw new Error("Wait for the current redstone step.");
    if (action === "pause") state.current.held = true;
    if (action === "start") state.current.held = false;
    if (!state.current.trial || action === "reset") load(!state.current.held);
    state.current.tps = speed;
    const simulation = state.current.trial;
    let used: boolean | undefined;
    if (action === "start" || action === "pause") setRunning(action === "start");
    if (action === "step" && simulation) {
      yielding.current = simulation;
      try {
        for (let elapsed = 0; elapsed < steps; elapsed += 240) {
          if (elapsed) await new Promise<void>(resolve => setTimeout(resolve, 0));
          if (state.current.trial !== simulation || !isCurrentInput()) throw new Error("The active redstone trial changed.");
          simulation.advanceGameTicks(Math.min(240, steps - elapsed));
        }
      } finally {
        if (yielding.current === simulation) yielding.current = undefined;
      }
    }
    if (cell) {
      used = simulation?.use(cell, args.remove === true) ?? false;
      if (simulation && used) {
        if (!state.current.running) simulation.advanceGameTicks(1);
      }
    }
    if (simulation) playCircuitSounds(simulation);
    repaint();
    const wire = (state?: string | null) => state?.replace(/^minecraft:/u, "") ?? null;
    const running = state.current.running;
    return { status: { mode: simulation ? running ? "running" : "paused" : "off", running, tps: speed,
      tick: simulation?.gameTick ?? 0, components: simulation?.nodes.size ?? 0, damaged: simulation?.damaged ?? false },
      ...(used !== undefined && { used }), active: simulation?.snapshot().map(component => ({ ...component, state: wire(component.state) })) ?? [],
      cells: positions.map(cell => {
        const noteBlock = simulation?.noteAt(cell), sensor = simulation?.sensorAt(cell), fuseTicks = simulation?.fuseTicksAt(cell);
        return { cell, state: wire(simulation?.stateAt(cell)), items: simulation?.itemsAt(cell) ?? 0,
          ...(noteBlock && { noteBlock }), ...(sensor && { sensor }), ...(fuseTicks !== undefined && { fuseTicks }) };
      }),
      note: "The trial is local to this viewing session. Reset restores the placed states.",
      ...(simulation && simulation.unsupported.size > 0 && { unsupported: [...simulation.unsupported].slice(0, 100) }),
    };
  }

  function walkOver(position?: Position) {
    if (!isCurrentInput()) return;
    const cell = position && { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
    const key = cell && redstoneCellKey(cell);
    const moved = key !== state.current.walked;
    if (moved) {
      state.current.walked = key;
      if (cell) state.current.trial?.stepAt(cell);
    }
    const old = state.current.foot;
    const current = state.current.input;
    const stepBlock = cell && hasCandidates && "forEachBlock" in current && current.blockAt(cell.x, cell.y, cell.z);
    const next = key && (scan?.stepCells.has(key) || stepBlock && isCircuitWalkInput(stepBlock.state)) ? key : undefined;
    if (old === next) {
      if (moved && cell && state.current.trial) repaint();
      return;
    }
    if (old) state.current.trial?.hold(old, false);
    if (next && !state.current.enabled) enable(true);
    if (next) state.current.trial?.hold(next, true);
    state.current.foot = next;
    repaint();
  }

  return { trial, preview, running, enabled, setRunning, enable, command,
    walkOver, useWalkCell(position: Position) { if (isCurrentInput()) void command({ action: "use", cell: position }); },
    step() {
      const trial = state.current.trial;
      if (trial && isCurrentInput()) { trial.step(); playCircuitSounds(trial); }
      repaint();
    },
    toggle(key: string) {
      const trial = state.current.trial;
      if (trial && isCurrentInput()) { trial.trigger(key); playCircuitSounds(trial); }
      repaint();
    },
    reset() { load(!state.current.held); },
  };
}
export function CircuitPanel({circuit,focused,saveNote,readOnly}:{readOnly?: boolean;circuit:ReturnType<typeof useCircuit>;focused?:SceneBlock;saveNote:(pitch:number)=>void}){
  const {trial}=circuit;
  const point=focused && [focused.x,focused.y,focused.z].join(",");
  const node=point && trial?.nodes.get(point);
  const notes=focused && parseBlockState(focused.state);
  const pitch=Number(notes?.properties.note ?? 0);
  return <details className="details-disclosure circuit-panel"><summary>红石试运行</summary>
    <p>试运行开关、电路与活塞。前进一刻相当于 2 游戏刻。</p>
    <label><input type="checkbox" checked={circuit.enabled} onChange={e=>circuit.enable(e.target.checked)} /> 启用试运行</label>
    {trial && <><p aria-live="off">第 {trial.tick} 刻 · {trial.nodes.size} 个元件</p>
      <button type="button" onClick={()=>circuit.setRunning(!circuit.running)}>{circuit.running?"暂停":"连续运行"}</button>
      <button type="button" disabled={circuit.running} onClick={circuit.step}>前进一刻</button>
      <button type="button" onClick={circuit.reset}>重置电路</button>
      {node && <p>当前元件信号 {trial.levels.get(node.key) ?? 0} / 15 {node.kind==="source" && <button type="button" onClick={()=>circuit.toggle(node.key)}>触发开关</button>}</p>}
      {trial.unsupported.size>0 && <p>此试运行未模拟 {[...trial.unsupported].join("、")}。</p>}
      <p>试运行结束后可在游戏里核对电路的时序和实体交互。</p>
    </>}
    {notes?.id==="minecraft:note_block" && <label>保存音高 <select disabled={readOnly} aria-label="音符盒音高" value={pitch} onChange={e=>saveNote(Number(e.target.value))}>
      {Array.from({length:25},(_,i)=><option key={i} value={i}>{i}</option>)}</select></label>}
  </details>;
}
export { redstoneState };
