import { useMemo, useLayoutEffect } from "react";
import { awaitCapture } from "../agentCapture.ts";

/** The startup catalog must also reach the layout publication used by the renderer. */
export function usePublishedRenderReadiness(initialMaterialsReady: boolean, readSettledCatalog: (signal?: AbortSignal) => Promise<unknown>) {
  const published = useMemo(() => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }, []);
  useLayoutEffect(() => {
    if (initialMaterialsReady) published.resolve();
  }, [initialMaterialsReady, published]);

  async function readyRender(signal?: AbortSignal) {
    await readSettledCatalog(signal);
    await awaitCapture(published.promise, signal);
  }

  return readyRender;
}
