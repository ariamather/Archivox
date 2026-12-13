import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PageScene } from "./projectSceneProjection";
import { collectSceneTemplates, type ReadyTemplates } from "./templateAppearanceResolver.ts";
export {
  prepareQueryTemplates, resolveTemplateAppearances, TemplateSnapshot, type TemplateResolution,
} from "./templateAppearanceResolver.ts";

export function useTemplateAppearances(scene: PageScene, dataVersion?: number) {
  const committed = useRef<ReadyTemplates>(undefined);
  const [settled, setSettled] = useState<ReadyTemplates>();
  const current = settled?.scene === scene && settled.dataVersion === dataVersion ? settled : undefined;
  // Reset stale state during render so React drops it before the next commit.
  if (settled && !current) setSettled(undefined);

  const baseline = committed.current;
  // React may call the memo initializer twice in StrictMode. Allocate the slot
  // there and capture once from the retained slot while the scene is borrowed.
  const capture = useMemo<{ work?: ReturnType<typeof collectSceneTemplates> }>(
    () => ({}), [scene, dataVersion, baseline],
  );
  const work = current ?? (capture.work ??= collectSceneTemplates(scene, dataVersion, baseline));

  useLayoutEffect(() => {
    if (work.ready) {
      // Only the scene and materials delivered by this commit become the next baseline.
      committed.current = work;
      return;
    }
    const controller = new AbortController();
    void work.resolve(controller.signal).then(result => {
      if (!controller.signal.aborted) setSettled(result);
    }, error => { if (!controller.signal.aborted) throw error; });
    return () => controller.abort();
  }, [work]);

  return {
    snapshot: work.snapshot,
    resolveTemplate: work.snapshot.resolveTemplate,
    templatesReady: work.ready,
    templateCount: work.ready ? work.count : 0,
    templateFailedCount: work.ready ? work.supported - work.count : 0,
  };
}
