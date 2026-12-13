import { useEffect, useMemo, useState } from "react";
import type { WorkflowProjectionContext } from "../../../../packages/core/src/workflowRunArtifacts.ts";
import type { WorkflowBoardSnapshot } from "./workflowBoardState.ts";

export function useWorkflowBoardProtocol(snapshot: WorkflowBoardSnapshot, open: boolean, setProblem: (text: string) => void): WorkflowProjectionContext {
  const { read, catalog: paletteCatalog, head: { generation, marker } } = snapshot;
  const run = read.row?.run;
  const { blockPreviews, templateDataVersion } = snapshot.floor;
  const source = useMemo(() => ({ paletteCatalog, blockPreviews, templateDataVersion }), [paletteCatalog, blockPreviews, templateDataVersion]);
  const [fingerprints, setFingerprints] = useState<{ source: typeof source; catalogHash: string; resourceFingerprint: string }>();
  const needsCatalog = open && Boolean(run);
  useEffect(() => {
    if (!needsCatalog) return;
    let active = true;
    async function identifyResources() {
      const [palette, inspection] = await Promise.all([import("@voxel/workflow-kernel/workflowPalette"), import("../workflowInspectionWorker.ts")]);
      const catalogHash = await palette.workflowCatalogFingerprint(source.paletteCatalog);
      const resourceFingerprint = await inspection.workflowInspectionResourceFingerprint(source.blockPreviews, source.templateDataVersion, catalogHash);
      if (active) setFingerprints({ source, catalogHash, resourceFingerprint });
    }
    void identifyResources().catch(() => { if (active) setProblem("无法核实当前材料与几何资源，请重新打开工作流。"); });
    return () => { active = false; };
  }, [needsCatalog, source]);
  const resources = fingerprints?.source === source ? fingerprints : undefined;
  const execution = read.row?.execution;
  return {
    revision: generation, baseMarker: marker, baseGeneration: execution?.generation, accepted: execution?.accepted,
    catalogHash: resources?.catalogHash, resourceFingerprint: resources?.resourceFingerprint,
  };
}
