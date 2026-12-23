import { useCallback, useEffect, useRef, useState } from "react";
import { getNativeBridge } from "./nativeBridge";
import { desktopResourceOperations, type DesktopResource } from "./resourceLibraryDesktop.ts";
import { vanillaKey, vanillaSize, vanillaUrl, type LibraryCommand, type LibraryResponse, type LibrarySnapshot } from "./resourceLibrary";

type LibraryRequest = "startup-read" | "startup-import" | "base-import" | "native-import";
const captureDownloadBudgetMs = 5000;

function hasDesktopSources(sources: DesktopResource[], current?: LibrarySnapshot | null) {
  const known = new Set(sources.map(source => source.key));
  const cached = current?.sources.filter(source => known.has(source.key)).map(source => source.key);
  return !sources.length || cached?.length === sources.length && sources.every(({ key }, index) => key === cached[index]);
}

export function useModCatalog() {
  const [catalog, setCatalog] = useState<LibrarySnapshot | null>(null);
  const [cacheNotice, setNotice] = useState("");
  const [startupError, setStartupError] = useState("");
  const [baseNotice, setBaseNotice] = useState("");
  const [initialMaterialsReady, setInitialMaterialsReady] = useState(false);
  const [pending, setPending] = useState(0);
  const [nativePending, setNativePending] = useState(false);
  const worker = useRef<Worker | null>(null);
  const download = useRef<AbortController | null>(null);
  const requests = useRef<(LibraryRequest | undefined)[]>([]);
  const nativeSources = useRef<DesktopResource[] | undefined>(undefined);
  const initial = useRef({
    catalog: null as LibrarySnapshot | null,
    ready: false,
    deadline: undefined as number | undefined,
    waiters: new Set<(catalog: LibrarySnapshot | null) => void>(),
  });

  const settleInitialMaterials = useCallback(() => {
    const state = initial.current;
    if (state.ready) return;
    state.ready = true;
    setInitialMaterialsReady(true);
    for (const resolve of state.waiters) resolve(state.catalog);
    state.waiters.clear();
  }, []);

  const readSettledCatalog = useCallback((signal?: AbortSignal): Promise<LibrarySnapshot | null> => {
    signal?.throwIfAborted();
    const state = initial.current;
    if (state.ready) return Promise.resolve(state.catalog);
    // Give the automatic download a bounded chance to complete. An expired transfer
    // must settle as fallback, so it cannot change materials between two captures.
    state.deadline ??= performance.now() + captureDownloadBudgetMs;
    return new Promise((resolve, reject) => {
      const finish = (catalog: LibrarySnapshot | null) => {
        cleanup();
        resolve(catalog);
      };
      const abort = () => {
        cleanup();
        reject(signal?.reason);
      };
      const cleanup = () => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        state.waiters.delete(finish);
      };
      const timeout = setTimeout(() => download.current?.abort(), Math.max(0, state.deadline! - performance.now()));
      state.waiters.add(finish);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }, []);

  const send = useCallback((command: LibraryCommand, request?: LibraryRequest) => {
    if (!worker.current) return;
    requests.current.push(request);
    setPending(count => count + 1);
    worker.current.postMessage(command);
  }, []);

  const syncDesktop = useCallback(async (sources: DesktopResource[], request?: LibraryRequest, signal?: AbortSignal) => {
    const bridge = getNativeBridge();
    const library = worker.current;
    if (!bridge || !library || signal?.aborted) return;
    if (hasDesktopSources(sources, initial.current.catalog)) {
      if (request) send({ type: "read" }, request);
      return;
    }
    const files = await desktopResourceOperations(bridge).files(sources, signal);
    if (worker.current === library && !signal?.aborted) send({ type: "import", files }, request ?? "native-import");
  }, [send]);

  const installBase = useCallback(async () => {
    if (!initial.current.catalog && !initial.current.ready) return;
    if (download.current || requests.current.includes("base-import")) return;
    const controller = new AbortController();
    download.current = controller;
    setBaseNotice("正在下载原版材质…");
    const deadline = !initial.current.ready ? initial.current.deadline : undefined;
    const timeout = setTimeout(() => controller.abort(), deadline === undefined ? 90000 : Math.max(0, deadline - performance.now()));
    try {
      const response = await fetch(vanillaUrl, { signal: controller.signal, credentials: "omit" });
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (blob.size !== vanillaSize) throw new Error();
      if (download.current !== controller) return;
      controller.signal.throwIfAborted();
      const bridge = getNativeBridge();
      if (bridge) await desktopResourceOperations(bridge).installOfficial(blob, controller.signal);
      send({ type: "import", official: true, files: [new File([blob], "1.20.1.jar")] }, "base-import");
      setBaseNotice("正在校验并索引原版材质…");
    } catch {
      if (download.current === controller) {
        setBaseNotice("未能取得原版材质。可重试下载，或导入本机 1.20.1 官方客户端 JAR。");
        settleInitialMaterials();
      }
    } finally {
      clearTimeout(timeout);
      if (download.current === controller) download.current = null;
    }
  }, [send, settleInitialMaterials]);

  useEffect(() => {
    const lifetime = new AbortController();
    const library = new Worker(new URL("./resourceLibrary.worker.ts", import.meta.url), { type: "module" });
    worker.current = library;
    const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("voxel-material-library") : null;
    if (channel) channel.onmessage = () => send({ type: "read" });
    library.onmessage = ({ data }: MessageEvent<LibraryResponse>) => {
      const request = requests.current.shift();
      setPending(count => Math.max(0, count - 1));
      if (!data.snapshot) {
        const message = data.error ?? "本机材质库读写失败。";
        // The same Worker parses Web and native archives. A rejected desktop
        // selection must not poison every future launch or resource import.
        if (bridge && data.rejectedKey && data.rejectedKey !== vanillaKey &&
            (request === "native-import" || request === "startup-import")) {
          void desktopResourceOperations(bridge).remove(data.rejectedKey).catch(error => setStartupError(String(error)));
        }
        if (request === "startup-import") {
          nativeSources.current = undefined;
          setStartupError(message);
          send({ type: "read" }, "startup-read");
        } else setNotice(message);
        if (request === "base-import") setBaseNotice("");
        if (request === "startup-read" || request === "base-import") settleInitialMaterials();
        return;
      }
      initial.current.catalog = data.snapshot;
      setCatalog(data.snapshot);
      setNotice("");
      if (data.changed) channel?.postMessage("refresh");
      const startup = request === "startup-read" || request === "startup-import" ? nativeSources.current : undefined;
      if (request === "startup-import") nativeSources.current = undefined;
      if (startup && request === "startup-read" && !hasDesktopSources(startup, data.snapshot)) {
        void syncDesktop(startup, "startup-import", lifetime.signal).catch(error => {
          if (worker.current !== library) return;
          setStartupError(String(error));
          settleInitialMaterials();
        });
      } else if (data.snapshot.sources.some(source => source.key === vanillaKey) &&
          (!startup || startup.some(source => source.key === vanillaKey))) {
        if (request === "startup-read") nativeSources.current = undefined;
        download.current?.abort(); download.current = null; setBaseNotice("");
        settleInitialMaterials();
      } else if (!initial.current.ready && (request === "startup-read" || request === "startup-import")) {
        if (navigator.onLine) void installBase();
        else settleInitialMaterials();
      }
    };
    library.onerror = () => {
      download.current?.abort();
      download.current = null;
      requests.current.length = 0;
      nativeSources.current = undefined;
      setPending(0); setNotice("材质库读取中断，请重新打开工作台。"); setBaseNotice("");
      settleInitialMaterials();
    };
    const bridge = getNativeBridge();
    void (bridge ? desktopResourceOperations(bridge).list("startup") : Promise.resolve(undefined)).then(sources => {
      if (worker.current !== library) return;
      nativeSources.current = sources;
      send({ type: "read" }, "startup-read");
    }, error => {
      if (worker.current !== library) return;
      setStartupError(String(error));
      send({ type: "read" }, "startup-read");
    });
    return () => {
      lifetime.abort();
      download.current?.abort(); download.current = null;
      requests.current.length = 0;
      worker.current = null; library.terminate(); channel?.close();
    };
  }, [send, installBase, settleInitialMaterials, syncDesktop]);

  const bridge = getNativeBridge();
  function nativeAction(action: () => Promise<void>) {
    setNativePending(true);
    setStartupError("");
    void action().catch(error => setStartupError(String(error))).finally(() => setNativePending(false));
  }

  return { catalog, initialMaterialsReady, readSettledCatalog, cacheNotice: cacheNotice || startupError, baseNotice,
    busy: pending > 0 || nativePending, installBase,
    pickNativeResources: bridge && (() => nativeAction(async () => syncDesktop(await desktopResourceOperations(bridge).list("pick")))),
    importFiles: (files: File[]) => { setStartupError(""); send({ type: "import", files }); },
    removeSource: (key: string) => {
      if (!bridge) { send({ type: "remove", key }); return; }
      nativeAction(async () => {
        await desktopResourceOperations(bridge).remove(key);
        send({ type: "remove", key });
      });
    } };
}
