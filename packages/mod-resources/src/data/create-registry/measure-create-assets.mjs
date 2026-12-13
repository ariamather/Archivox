import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatBlockState, readBlockResources } from "../../index.ts";
import { verifyCreateArchive } from "../../create-registry.ts";
import { blockPreviewGeometry, blockPreviewStatus } from "../../models.ts";

const [jarPath, registryPath, out = fileURLToPath(new URL(".", import.meta.url))] = process.argv.slice(2);
if (!jarPath || !registryPath) throw new Error("Pass the exact Create 6.0.8 JAR and the raw Forge registry JSON.");
const bytes = await readFile(jarPath);
if (!await verifyCreateArchive(bytes)) throw new Error("JAR differs from the verified Forge registry input.");
const registry = JSON.parse(await readFile(registryPath, "utf8"));
const catalog = readBlockResources(bytes);
if (catalog.length !== 643 || Object.keys(registry).length !== 643 || !catalog.every(({ id }) => Object.hasOwn(registry, id))) {
  throw new Error("The resource and runtime registry ID sets must match.");
}

const textures = [];
const textureIDs = new Map();
const examples = {};
for (const { id, preview } of catalog) {
  const state = formatBlockState(id, registry[id].defaults);
  if (blockPreviewStatus(preview, state) !== "model") continue;
  const geometry = blockPreviewGeometry(preview, state);
  const faces = [];
  for (const { min, max, faces: boxFaces } of geometry.boxes) {
    for (const [index, face] of boxFaces.entries()) {
      if (index === 3 || !face?.texture) continue;
      const normal = Math.floor(index / 2);
      const plane = [0, 1, 2].filter(axis => axis !== normal);
      const size = (max[plane[0]] - min[plane[0]]) * (max[plane[1]] - min[plane[1]]);
      if (size <= 0) continue;
      const corners = [[0,0],[0,1],[1,0],[1,1]].map(([u,v]) => {
        const corner = [...min];
        if (u) corner[plane[0]] = max[plane[0]];
        if (v) corner[plane[1]] = max[plane[1]];
        return face.uv(corner);
      });
      const us = corners.map(point => point[0]), vs = corners.map(point => point[1]);
      const bounds = [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)];
      if (!bounds.every(n => Number.isFinite(n) && n >= 0 && n <= 1)) continue;
      let texture = textureIDs.get(face.texture);
      if (texture === undefined) {
        texture = textures.length;
        textureIDs.set(face.texture, texture);
        textures.push(Buffer.from(face.texture).toString("base64"));
      }
      faces.push({ top: index === 2, size, texture, bounds });
    }
  }
  const box = geometry.boxes[0];
  const full = geometry.boxes.length === 1 && box.min.every(x=>x===0) && box.max.every(x=>x===1) && faces.length === 5;
  if (faces.length) examples[id] = { faces, full };
}

const result = spawnSync("python3", [fileURLToPath(new URL("./sample-textures.py", import.meta.url))],
  { input: JSON.stringify({ textures, examples }), encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
if (result.status !== 0) throw new Error(result.stderr || "Texture sample process failed.");
function jsonRows(rows) {
  return "{\n" + Object.entries(rows).map(([id,value]) => "  " + JSON.stringify(id) + ": " + JSON.stringify(value)).join(",\n") + "\n}\n";
}
const rows = Object.fromEntries(Object.keys(registry).sort().map(id => [id, { states: registry[id].states, defaults: registry[id].defaults }]));
await writeFile(join(out,"create-1.20.1-6.0.8.json"),jsonRows(rows));
await writeFile(join(out,"create-color.json"),jsonRows(JSON.parse(result.stdout)));
