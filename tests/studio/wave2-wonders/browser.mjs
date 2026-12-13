import { SceneHistory } from "../../../packages/core/src/index.ts";
import { encodeProjectFile, decodeProjectFile } from "../../../packages/project-file/src/index.ts";
import { runWorkflowCandidateWorker } from "/src/agentProgramsV2.ts";

function save(job, history, recipes) {
  return encodeProjectFile({ sourceProjectId: job.request.projectId, sourceRevision: history.version,
    size: job.request.scope.size, title: job.title, assets: [], snapshot: history.exportSnapshot(), recipes });
}

function reopen(bytes) {
  return SceneHistory.fromSnapshot(decodeProjectFile(bytes).snapshot);
}

function read(history) {
  return { blocks: history.blocks(), scene: history.workflowState(), version: history.version, marker: history.entryMeta(history.version)?.marker };
}

export function reopenInput(job) {
  const { request, baseEdit } = job;
  const history = new SceneHistory(request.scope.blocks, [], request.scene);
  if (!history.applyWorkflow([baseEdit], request.scene, { marker: request.baseMarker })) throw new Error("Baseline edit was not retained");
  const archive = save(job, history);
  const restored = reopen(archive);
  if (!restored.undo()) throw new Error("Baseline undo is unavailable");
  const previous = read(restored);
  if (!restored.redo()) throw new Error("Baseline redo is unavailable");
  const current = read(restored);
  return { archive, previous, current,
    request: { ...request, scope: { ...request.scope, blocks: current.blocks }, scene: current.scene,
      baseGeneration: current.version, baseMarker: current.marker } };
}

export function restoreBuild(job, baseArchive, candidate) {
  const history = reopen(baseArchive);
  const marker = "program-" + candidate.candidateId;
  const scene = { ...history.workflowState(), ownership: candidate.ownership };
  if (!history.applyWorkflow(candidate.changes, scene, { marker })) throw new Error("Candidate edit was not retained");
  const recipes = [{ marker, recipe: { code: job.request.code, seed: job.request.seed, parts: [] } }];
  const archive = save(job, history, recipes);
  const decoded = decodeProjectFile(archive);
  const restored = SceneHistory.fromSnapshot(decoded.snapshot);
  const initial = read(restored);
  if (!restored.undo()) throw new Error("Build undo is unavailable");
  const undone = read(restored);
  if (!restored.redo()) throw new Error("Build redo is unavailable");
  return { archive, recipes: decoded.recipes, initial, undone, redone: read(restored) };
}

export async function production(request) {
  const start = performance.now();
  try {
    const candidate = await runWorkflowCandidateWorker(request);
    return { ms: performance.now() - start, candidate };
  } catch (error) {
    return { ms: performance.now() - start, error: String(error) };
  }
}

export async function cancelProduction(request) {
  const controller = new AbortController();
  const pending = runWorkflowCandidateWorker({ ...request, code: "for (;;) {}" }, controller.signal);
  setTimeout(() => controller.abort(new Error("acceptance cancellation")), 25);
  try { await pending; }
  catch (error) { return String(error); }
  throw new Error("Cancelled construction resolved");
}

export function diagnostics({ requests, workerUrl, wasmLocation }) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerUrl, { type: "module" });
    const timer = setTimeout(() => finish(new Error("Diagnostic Web Worker timed out")), 15_000);
    function finish(error, value) {
      clearTimeout(timer);
      worker.terminate();
      if (error) reject(error);
      else resolve(value);
    }
    worker.onmessage = event => finish(null, event.data);
    worker.onerror = event => finish(new Error(event.message));
    worker.postMessage({ requests, wasmLocation });
  });
}

export function renderViews({ title, section, localBoxes, worldBoxes, underside }) {
  const canvas = Object.assign(document.createElement("canvas"), { width: 768, height: 576 });
  const ctx = canvas.getContext("2d");
  const scale = 18;
  function start(label) {
    ctx.fillStyle = "#f2f4f5";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "#172329";
    ctx.font = "bold 16px system-ui";
    ctx.fillText(title, 24, 33);
    ctx.font = "13px system-ui";
    ctx.fillText(label, 24, 55);
    ctx.beginPath();
    ctx.moveTo(24, 537);
    ctx.lineTo(24 + scale * 5, 537);
    ctx.strokeStyle = "#172329";
    ctx.stroke();
    ctx.fillText("5 blocks", 24, 555);
  }

  function colors(state, light) {
    const materials = [
      [/grass_block/u, [92, 132, 68]], [/deepslate_tile/u, [60, 66, 75]],
      [/deepslate/u, [55, 65, 77]], [/copper/u, [89, 157, 125]],
      [/quartz|white_concrete/u, [210, 209, 201]], [/terracotta/u, [171, 82, 63]],
      [/tuff/u, [115, 121, 105]], [/planks/u, [112, 76, 56]],
      [/blackstone/u, [28, 31, 37]], [/chest/u, [168, 117, 60]],
    ];
    const rgb = materials.find(([filter]) => filter.test(state))?.[1] ?? [136, 144, 152];
    return `rgb(${rgb.map(channel => Math.round(channel * light)).join(",")})`;
  }

  const cutAxis = section.axis === "x" ? "z" : "x";
  start(`Orthographic section · local ${cutAxis} = ${section.cut} · ${scale} px per block`);
  for (const { min, max, state } of localBoxes) {
    if (!(min[cutAxis] <= section.cut && max[cutAxis] > section.cut)) continue;
    const x = 384 + scale * min[section.axis], y = 439 - scale * max.y;
    const w = scale * (max[section.axis] - min[section.axis]), h = scale * (max.y - min.y);
    ctx.fillStyle = colors(state, 1);
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = "rgba(15,25,27,.28)";
    ctx.lineWidth = 0.65;
    ctx.strokeRect(x, y, w, h);
  }
  const sectionImage = canvas.toDataURL().split(",")[1];

  function oblique(below) {
    start(`Orthographic oblique · ${below ? "underside" : "above"} · ${scale} px per block`);
    const root2 = Math.sqrt(2), root6 = Math.sqrt(6);
    const sign = below ? -1 : 1;
    const facePolys = [];
    const axes = ["x", "y", "z"];
    for (const { min, max, state } of worldBoxes) {
      for (const axis of axes) {
        const high = axis !== "y" || !below;
        const [u, v] = axes.filter(other => other !== axis);
        const face = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([a, b]) => ({
          [axis]: (high ? max : min)[axis], [u]: (a ? max : min)[u], [v]: (b ? max : min)[v],
        }));
        const depth = face.reduce((sum, { x, y, z }) => sum + x + sign * y + z, 0) / 4;
        facePolys.push({ face, depth, state, light: axis === "x" ? 0.82 : axis === "y" ? 1 : 0.69 });
      }
    }
    for (const { face, state, light } of facePolys.sort((a, b) => a.depth - b.depth)) {
      ctx.beginPath();
      face.forEach(({ x, y, z }, i) => {
        const screenX = 384 + scale * (x - z) / root2;
        const screenY = (below ? 370 : 410) + scale * (sign * (x + z) - 2 * y) / root6;
        if (i === 0) ctx.moveTo(screenX, screenY);
        else ctx.lineTo(screenX, screenY);
      });
      ctx.closePath();
      ctx.fillStyle = colors(state, light);
      ctx.fill();
      ctx.strokeStyle = "rgba(14,22,23,.22)";
      ctx.lineWidth = 0.7;
      ctx.stroke();
    }
    return canvas.toDataURL().split(",")[1];
  }
  return { width: canvas.width, height: canvas.height, pixelsPerBlock: scale,
    images: { section: sectionImage, oblique: oblique(false), ...(underside && { underside: oblique(true) }) } };
}
