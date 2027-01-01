import { open, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { historyToken } from "../../packages/core/src/historySteps.ts";
import { SCENE_PAGE_SIZE } from "../../packages/core/src/renderProtocol.ts";
import { choice } from "../../packages/core/src/workflowGeometry.ts";
import { blueprintMetadata, planBlueprint } from "../../packages/schematic/src/exchange.ts";
import { encodeTo } from "../../packages/schematic/src/preflight.ts";
import { publishFile } from "./output.mjs";
import { structureFingerprint } from "./pipeline.mjs";
import { openNodeProjectSource, verifyProjectReportBinding } from "./project-io.mjs";
import {
  projectCursorMarker, projectDetails, readProjectCursorRoot, readProjectScene, recoverNodeProject, rewriteNodeProject, withNodeProject,
} from "./project-v6.mjs";
import { readJson } from "./recipe.mjs";

export const blueprintFormats = ["schem", "litematic", "nbt", "mcpack"];
const flatPresets = ["auto", "raised63", "classic", "void"];
const fronts = { "+z": "south", "-z": "north", "+x": "east", "-x": "west" };

// A report without a marker uses the legacy fingerprint, whose rows are ordered by Y, Z, then X.
function* cursorRows(root, signal) {
  const pages = Array.from(root.pageKeys(), key => root.page(key)).sort((a, b) => a.py - b.py || a.pz - b.pz || a.px - b.px);
  for (let band = 0; band < pages.length;) {
    let end = band + 1;
    while (end < pages.length && pages[end].py === pages[band].py) end++;
    for (let y = 0; y < SCENE_PAGE_SIZE; y++) {
      for (let row = band; row < end;) {
        signal?.throwIfAborted();
        let rowEnd = row + 1;
        while (rowEnd < end && pages[rowEnd].pz === pages[row].pz) rowEnd++;
        for (let z = 0; z < SCENE_PAGE_SIZE; z++) {
          const start = (y * SCENE_PAGE_SIZE + z) * SCENE_PAGE_SIZE;
          for (let i = row; i < rowEnd; i++) {
            const page = pages[i];
            for (let x = start; x < start + SCENE_PAGE_SIZE; x++) {
              if (page.stateIdAt(x)) yield page.blockAt(x);
            }
          }
        }
        row = rowEnd;
      }
    }
    band = end;
  }
}

async function withBuild(path, signal, use) {
  const folder = (await stat(path)).isDirectory();
  let previous;
  if (folder) {
    try { previous = await readJson(join(path, "report.json")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  function checkReceipt({ sha256 }) {
    if (previous !== undefined && previous?.projectFileHash !== sha256) {
      throw new Error("Inspection report does not match candidate.voxelproj SHA-256");
    }
  }
  return withNodeProject(folder ? join(path, "candidate.voxelproj") : path,
    { signal, checkReceipt: previous === undefined ? undefined : checkReceipt },
    async (opened, source, receipt) => {
      const project = projectDetails(opened);
      const candidateId = projectCursorMarker(opened);
      let root, scene;
      if (previous !== undefined) {
        let boundId = candidateId;
        if (!boundId) {
          if (opened.version === 6) {
            root = await readProjectCursorRoot(opened, signal);
            boundId = structureFingerprint(cursorRows(root, signal), { ordered: true });
          } else {
            scene = await readProjectScene(opened, signal);
            boundId = structureFingerprint(scene.blocks);
          }
        }
        verifyProjectReportBinding(previous, receipt, { candidateId: boundId,
          projectId: project.sourceProjectId, revision: project.sourceRevision });
      }
      return use({ project, previous, candidateId, projectFileHash: receipt.sha256 }, { opened, source, receipt, root, scene });
    });
}

export function openBuild(path, { signal } = {}) {
  return withBuild(path, signal, async (build, { opened, root, scene }) => ({
    ...build, ...(scene ?? await readProjectScene(opened, signal, root)),
  }));
}

export function recoverBuild(input, out, { signal } = {}) {
  return withBuild(input, signal, (_, { opened, source, receipt }) => recoverNodeProject(out, opened.original, source, receipt, signal));
}

async function exportCursor(opened, root, signal) {
  if (opened.version === 6) {
    const { parts, workflow } = opened.history.current;
    return { root: root ?? await readProjectCursorRoot(opened, signal),
      parts: [...parts.values()], front: workflow.metadata.macro?.front };
  }
  const history = SceneHistory.fromSnapshot(opened.project.snapshot);
  return { root: history.capture(historyToken(opened.project.sourceProjectId, history.head)),
    parts: history.parts(), front: history.workflowRef().metadata.macro?.front };
}

async function originalMetadata(opened, signal) {
  if (opened.version === 5) {
    const { sourceFormat = "schem", source } = opened.project;
    if (source) return blueprintMetadata(sourceFormat, source, signal);
  } else {
    for await (const original of opened.assets.originals ?? []) {
      if (original.primary) return blueprintMetadata(original.format ?? "schem", original.bytes, signal);
    }
  }
  return { dataVersion: 3465, offset: opened.manifest?.origin ?? [0, 0, 0] };
}

async function exportBlueprint(format, input, out, { box, air, signal }) {
  if (box !== undefined) choice(box, "box", ["tight", "declared"]);
  if (air !== undefined) choice(air, "air", ["skip", "clear"]);
  return withBuild(input, signal, async ({ project, projectFileHash }, { opened, root, source }) => {
    const cursor = await exportCursor(opened, root, signal);
    const metadata = await originalMetadata(opened, signal);
    signal?.throwIfAborted();
    const pin = { ...metadata, size: project.size, title: project.title, parts: cursor.parts, root: cursor.root,
      revision: project.sourceRevision, fingerprint: projectFileHash };
    const plan = await planBlueprint(format, pin, { box, air });
    const receipt = await publishFile(out, async path => {
      const file = await open(path, "wx");
      try {
        return await encodeTo(plan, pin, {
          async write(chunk) { await file.writeFile(chunk); },
          finish: () => file.sync(),
          abort: () => file.close(),
        }, signal);
      } finally { await file.close(); }
    }, { signal, beforePublish: source.verifyUnchanged });
    return { ...receipt, path: basename(out) };
  });
}

async function exportWorld(inputs, out, options) {
  const { signal, preset = "auto" } = options;
  choice(preset, "preset", flatPresets);
  const { writeFlatWorld, writeSiteWorld } = await import("../../packages/world-save/src/index.ts");
  if (inputs.some(input => input.toLowerCase().endsWith(".voxelsite"))) {
    if (inputs.length !== 1 || preset !== "auto") throw new Error("Export one .voxelsite using its stored terrain preset.");
    const { openSiteArchive } = await import("../../packages/masterplan/src/siteArchive.ts");
    const { inspectSiteCirculation: circulation } = await import("@voxel/workflow-kernel/workflowInspection");
    const source = await openNodeProjectSource(inputs[0], { signal });
    try {
      const { frame } = await openSiteArchive(source, signal);
      const name = options.title ?? basename(inputs[0]).slice(0, -".voxelsite".length);
      const target = { kind: "new-world", id: frame.plan.id, name, levelName: name, seed: String(options.seed ?? 0) };
      return await publishWorld(out, signal, source.verifyUnchanged, sink =>
        writeSiteWorld({ ...frame, circulation }, target, sink, { signal }));
    } finally { await source.close(); }
  }
  const stamps = [], sources = [];
  for (const input of inputs) {
    await withBuild(input, signal, async ({ project }, { opened, root, source }) => {
      const cursor = await exportCursor(opened, root, signal);
      const id = (stamps.length + 1) + ". " + project.title;
      stamps.push({ id, root: cursor.root, front: fronts[cursor.front ?? "+z"] });
      sources.push(source.verifySnapshot);
    });
  }
  async function beforePublish() {
    for (const verify of sources) await verify();
    signal?.throwIfAborted();
  }
  const spec = { levelName: options.title ?? "Voxel gallery", seed: BigInt(options.seed ?? 0), preset, signal };
  return publishWorld(out, signal, beforePublish, sink => writeFlatWorld(spec, stamps, sink));
}

async function publishWorld(out, signal, beforePublish, write) {
  if (!out.toLowerCase().endsWith(".zip")) {
    const { createDirectorySink } = await import("../../packages/world-save/src/node.ts");
    const sink = createDirectorySink(out);
    return write({ ...sink, async close() {
      await beforePublish();
      await sink.close();
    } });
  }
  const { createZipSink } = await import("../../packages/world-save/src/index.ts");
  return publishFile(out, async path => {
    const file = await open(path, "wx");
    try {
      const sink = createZipSink(basename(out).slice(0, -4), chunk => file.writeFile(chunk, { signal }));
      return await write(sink);
    } finally { await file.close(); }
  }, { signal, beforePublish });
}

export async function exportBuilds(format, inputs, out, options = {}) {
  if (!inputs.length || (format !== "flat-world" && inputs.length !== 1)) throw new Error("Select one build, or multiple builds for flat-world");
  if (format === "voxelproj") {
    return withBuild(inputs[0], options.signal, (_, { opened, source }) =>
      rewriteNodeProject(out, opened, { source, signal: options.signal, mode: options.mode, warn: console.error }));
  }
  if (format === "flat-world") return exportWorld(inputs, out, options);
  if (blueprintFormats.includes(format)) return exportBlueprint(format, inputs[0], out, options);
  throw new Error("Unknown export format " + format);
}
