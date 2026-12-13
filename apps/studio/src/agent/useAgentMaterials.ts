import { usePublishedRenderReadiness } from "./renderReadiness.ts";
import { useCallback, useMemo, useRef } from "react";
import type { BuildBlockCatalog } from "../../../../packages/agent-tools/src/build-operations";
import { writableAgentCatalog } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import { defaultBlockProperties } from "../blockColors";
import { useModCatalog } from "../modCatalog";
import { vanillaKey, type LibrarySnapshot } from "../resourceLibrary";

function catalogPreviews(catalog: LibrarySnapshot | null) {
  return new Map(catalog?.blocks.flatMap(block =>
    block.preview ? [[block.id, { ...block.preview, defaults: block.agent?.defaults ?? defaultBlockProperties(block.id) }] as const] : []));
}

export function useAgentMaterials() {
  const { catalog, initialMaterialsReady, readSettledCatalog, ...libraryActions } = useModCatalog();
  const baseReady = catalog?.sources.some(source => source.key === vanillaKey) ?? false;
  const baseLoading = !initialMaterialsReady || libraryActions.baseNotice.startsWith("正在");
  const previousWritable = useRef<BuildBlockCatalog>(undefined);
  const blockCatalog = useMemo(() => writableAgentCatalog(catalog?.blocks, previousWritable.current), [catalog]);
  const previews = useMemo(() => catalogPreviews(catalog), [catalog]);
  const settle = useCallback(async (signal?: AbortSignal) => {
    const settled = await readSettledCatalog(signal);
    return {
      previews: settled === catalog ? previews : catalogPreviews(settled),
      baseMaterials: settled?.sources.some(source => source.key === vanillaKey) ? vanillaKey : "unavailable",
    };
  }, [readSettledCatalog, catalog, previews]);

  const readyRender = usePublishedRenderReadiness(initialMaterialsReady, readSettledCatalog);

  function publishCommitted() {
    const changed = previousWritable.current !== blockCatalog;
    previousWritable.current = blockCatalog;
    return changed;
  }

  return { catalog, blockCatalog, previews, settle, readyRender, baseReady, baseLoading, libraryActions, publishCommitted };
}
