import { readFile, readdir, stat } from "node:fs/promises";
import { hash } from "node:crypto";
import { join } from "node:path";
import { maxArchiveBytes, readResourceLayer, resolveResourceLayers } from "../../packages/mod-resources/src/index.ts";
import { listAgentMaterialBlocks, writableAgentCatalog } from "@voxel/workflow-kernel/agentMaterialsCatalog";

export async function resourceFiles(clientJar, mods = []) {
  const paths = clientJar ? [clientJar] : [];
  for (const item of [mods].flat()) {
    if ((await stat(item)).isDirectory()) {
      const names = (await readdir(item)).filter(name => /\.jar$/iu.test(name)).sort();
      for (const name of names) {
        const file = join(item, name);
        if ((await stat(file)).isFile()) paths.push(file);
      }
    } else paths.push(item);
  }
  for (const path of paths) {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxArchiveBytes) throw new Error("Invalid or oversized resource archive: " + path);
  }
  return paths;
}

async function readCatalog(mods, clientJar) {
  const layers = [];
  const archiveHashes = [];
  for (const file of await resourceFiles(clientJar, mods)) {
    try {
      const bytes = await readFile(file);
      archiveHashes.push(hash("sha256", bytes));
      layers.push(await readResourceLayer(bytes, { allowEmpty: file !== clientJar }));
    }
    catch (error) { throw new Error(file + ": " + error.message, { cause: error }); }
  }
  const resourceFingerprint = hash("sha256", archiveHashes.join(""));
  return { resourceFingerprint, resources: layers.length ? resolveResourceLayers(layers) : undefined };
}

export async function loadResources(mods, clientJar) {
  const { resources, resourceFingerprint } = await readCatalog(mods, clientJar);
  if (!resources) return { resourceFingerprint };
  return { resourceFingerprint, blockCatalog: writableAgentCatalog(resources),
    previews: new Map(resources.filter(row => row.preview).map(row => [row.id, row.preview])) };
}

export async function searchMaterials(args, view, mods, clientJar) {
  const { resources } = await readCatalog(mods, clientJar);
  const catalog = view === "resources" ? resources : writableAgentCatalog(resources);
  return { view, ...listAgentMaterialBlocks(args, catalog) };
}
