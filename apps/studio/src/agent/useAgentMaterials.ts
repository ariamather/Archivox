import { usePublishedRenderReadiness } from "./renderReadiness.ts";
import { useCallback, useMemo, useRef } from "react";
import type { BuildBlockCatalog } from "../../../../packages/agent-tools/src/build-operations";
import { writableAgentCatalog } from "@voxel/workflow-kernel/agentMaterialsCatalog";
import type { BlockResource } from "../../../../packages/mod-resources/src/index.ts";
import { defaultBlockProperties } from "../blockColors";
import { useModCatalog } from "../modCatalog";
import { vanillaKey } from "../resourceLibrary";

function resourcePreviews(blocks?: readonly BlockResource[]) {
  return new Map(blocks?.flatMap(({ id, preview, agent }) =>
    preview ? [[id, { ...preview, defaults: agent?.defaults ?? defaultBlockProperties(id) }] as const] : []));
}

export function useAgentMaterials() {
  const { catalog, initialMaterialsReady, readSettledCatalog, ...libraryActions } = useModCatalog();
  const baseReady = catalog?.sources.some(source => source.key === vanillaKey) ?? false;
  const baseLoading = !initialMaterialsReady || libraryActions.baseNotice.startsWith("正在");
  const previousWritable = useRef<BuildBlockCatalog>(undefined);
  const blockCatalog = useMemo(() => writableAgentCatalog(catalog?.blocks, previousWritable.current), [catalog]);
  const previews = useMemo(() => resourcePreviews(catalog?.blocks), [catalog]);
  const settle = useCallback(async (signal?: AbortSignal) => {
    const settled = await readSettledCatalog(signal);
    return {
      previews: settled === catalog ? previews : resourcePreviews(settled?.blocks),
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
