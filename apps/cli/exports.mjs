import { open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { hash } from "node:crypto";
import { SceneHistory } from "../../packages/core/src/index.ts";
import { decodeProjectFile, encodeProjectFile } from "../../packages/project-file/src/index.ts";
import { encodeAgentExport, prepareJava1201Export } from "../../packages/schematic/src/agent-export.ts";
import { encodeBlueprint } from "../../packages/schematic/src/exchange.ts";
import { publishFile } from "./output.mjs";
import { readJson } from "./recipe.mjs";

export async function openBuild(path) {
  const folder = (await stat(path)).isDirectory();
  const bytes = await readFile(folder ? join(path, "candidate.voxelproj") : path);
  const projectFileHash = hash("sha256", bytes);
  let previous;
  if (folder) {
    try { previous = await readJson(join(path, "report.json")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (previous !== undefined && previous?.projectFileHash !== projectFileHash)
      throw new Error("Inspection report does not match candidate.voxelproj SHA-256");
  }
  const project = decodeProjectFile(bytes);
  const history = SceneHistory.fromSnapshot(project.snapshot);
  const candidateId = project.snapshot.entryMeta?.find(entry => entry.at === project.snapshot.cursor - 1)?.meta.marker;
  if (previous && candidateId && previous.candidateId !== candidateId)
    throw new Error("Inspection report does not match candidate.voxelproj");
  return { project, blocks: history.blocks(), scene: history.workflowState(), previous, projectFileHash, candidateId };
}

function printConversionWarnings({ warnings, replaced = {} }) {
  for (const warning of warnings) console.error(warning);
  if (Object.keys(replaced).length) console.error("Java 1.20.1 substitutions", replaced);
}

function targetBlocks(blocks) {
  const converted = prepareJava1201Export(blocks);
  printConversionWarnings(converted);
  return converted.blocks;
}

export async function exportBuilds(format, inputs, out, options) {
  if (!inputs.length || (format !== "flat-world" && inputs.length !== 1)) throw new Error("Select one build, or multiple builds for flat-world");
  if (format === "flat-world") {
    const { createZipSink, writeFlatWorld } = await import("../../packages/world-save/src/index.ts");
    const { createDirectorySink } = await import("../../packages/world-save/src/node.ts");
    const fronts = { "+z": "south", "-z": "north", "+x": "east", "-x": "west" };
    const stamps = [];
    for (const input of inputs) {
      const { blocks, project, scene } = await openBuild(input);
      stamps.push({ id: (stamps.length + 1) + ". " + project.title,
        blocks: targetBlocks(blocks), front: fronts[scene.macro?.front ?? "+z"] });
    }
    const spec = { levelName: options.title ?? "Voxel gallery", seed: BigInt(options.seed ?? 0), preset: options.preset ?? "raised63" };
    if (!out.toLowerCase().endsWith(".zip")) return writeFlatWorld(spec, stamps, createDirectorySink(out));
    return publishFile(out, async file => {
      const output = await open(file, "wx");
      try {
        const sink = createZipSink(basename(out).slice(0, -4), chunk => output.writeFile(chunk));
        await writeFlatWorld(spec, stamps, sink);
      } finally { await output.close(); }
    });
  }
  const { project, blocks } = await openBuild(inputs[0]);
  if (format === "voxelproj") return publishFile(out, file => writeFile(file, encodeProjectFile(project)));
  if (!["schem", "litematic", "nbt"].includes(format)) throw new Error("Unknown export format " + format);
  const doc = { size: project.size, blocks: [], warnings: [], dataVersion: 3465, offset: [0, 0, 0] };
  const result = format === "nbt" ? await encodeBlueprint(format, doc, targetBlocks(blocks), { title: project.title }) :
    await encodeAgentExport(format, doc, blocks, { title: project.title, revision: project.sourceRevision, version: "1.20.1" });
  await publishFile(out, file => writeFile(file, result.bytes));
  printConversionWarnings(result);
}
