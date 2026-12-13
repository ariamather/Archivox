import { useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
import type { SceneBlock } from "../../../../packages/core/src/index.ts";
import { perf, type PerfSceneToken } from "../perf.ts";
import { emptyScene, type PageScene } from "../projectSceneProjection.ts";
import { overlayPageScene } from "./viewportPageScene.ts";

type ViewportModule = typeof import("../BuildViewport");
let viewportImport: Promise<ViewportModule> | undefined;

export function loadViewport() {
  return viewportImport ??= import("../BuildViewport").catch(error => {
    viewportImport = undefined;
    throw error;
  });
}

export function preloadViewport() {
  void loadViewport().catch(() => {});
}

export function useViewportModule() {
  const [viewport, setViewport] = useState<{ module?: ViewportModule; error?: string }>({});
  useEffect(() => {
    let active = true;
    // Commit the workbench before mounting the renderer and building its geometry.
    void loadViewport().then(module => {
      if (active) setViewport({ module });
    }, error => {
      if (active) setViewport({ error: error instanceof Error ? error.message : String(error) });
    });
    return () => { active = false; };
  }, []);
  return viewport;
}

const noChanges: readonly SceneBlock[] = [];

export function useViewportScene(resetKey: string, source: PageScene = emptyScene, changes = noChanges, token?: PerfSceneToken) {
  const committed = useRef<{ resetKey: string; scene: PageScene }>(undefined);
  const scene = useMemo(() => overlayPageScene(source, changes,
    committed.current?.resetKey === resetKey ? committed.current.scene : undefined), [source, changes, resetKey]);
  useInsertionEffect(() => {
    // Consumers submit in layout effects. Publish this frame's telemetry before those effects.
    committed.current = { resetKey, scene };
    if (token) perf?.bind(scene.query, token);
  }, [resetKey, scene, token]);
  return scene;
}
