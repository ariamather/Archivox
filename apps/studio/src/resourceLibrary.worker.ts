import { maxArchiveBytes, readResourceLayer, resolveResourceLayers, type ResourceLayer } from "../../../packages/mod-resources/src/index.ts";
import { vanillaDigest, vanillaKey, vanillaSize, vanillaVersion, type LibraryCommand, type LibraryResponse, type LibrarySource } from "./resourceLibrary.ts";

type Stored = LibrarySource & { layer: ResourceLayer };
let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("archivox-2-mod-catalog", 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("catalogs");
      db.createObjectStore("sources", { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = undefined; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => { database = undefined; throw error; });
  return database;
}

async function commit(db: IDBDatabase, imports: Stored[], remove?: string) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(["sources", "catalogs"], "readwrite");
    const store = tx.objectStore("sources");
    const meta = tx.objectStore("catalogs");
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    if (remove !== undefined) { if (remove !== vanillaKey) store.delete(remove); return; }
    const sequence = meta.get("sequence");
    sequence.onsuccess = () => {
      let order = sequence.result ?? 0;
      for (const source of imports) {
        source.order = source.key === vanillaKey ? 0 : ++order;
        store.put(source);
      }
      meta.put(order, "sequence");
    };
  });
}

async function snapshot(db: IDBDatabase) {
  const records = await new Promise<Stored[]>((resolve, reject) => {
    const request = db.transaction("sources").objectStore("sources").getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  records.sort((a, b) => a.order - b.order);
  return {
    sources: records.map(({ key, file, count, assets, order }) => ({ key, file, count, assets, order })),
    blocks: resolveResourceLayers(records.map(row => row.layer)),
  };
}

async function handle(command: LibraryCommand): Promise<LibraryResponse> {
  const db = await openDatabase();
  if (command.type === "remove") await commit(db, [], command.key);
  if (command.type === "import") {
    const imports: Stored[] = [];
    for (const file of command.files) {
      if (file.size > maxArchiveBytes) throw new Error(file.name + " 超过单个文件 128 MiB 的上限。");
      const bytes = await file.arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const digest = [...hash].map(value => value.toString(16).padStart(2, "0")).join("");
      const vanilla = file.size === vanillaSize && digest === vanillaDigest;
      if (command.official && !vanilla) throw new Error("原版客户端校验失败，请重试或选择本机官方客户端 JAR。");
      const key = vanilla ? vanillaKey : "sha256:" + digest;
      let layer: ResourceLayer;
      try { layer = await readResourceLayer(new Uint8Array(bytes)); }
      catch (error) {
        return { rejectedKey: key, error: error instanceof Error ? error.message : "无效的材质资源。" };
      }
      imports.push({ key,
        file: vanilla ? "Minecraft Java " + vanillaVersion : file.name, count: layer.blocks.size, assets: Object.keys(layer.entries).length, layer, order: 0 });
    }
    await commit(db, imports);
  }
  return { snapshot: await snapshot(db), changed: command.type !== "read" };
}

let queue = Promise.resolve();
self.onmessage = (event: MessageEvent<LibraryCommand>) => {
  queue = queue.then(async () => {
    try { self.postMessage(await handle(event.data)); }
    catch (error) { self.postMessage({ error: error instanceof Error ? error.message : "本机材质库读写失败。" } satisfies LibraryResponse); }
  });
};
