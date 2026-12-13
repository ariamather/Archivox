import type { WorkflowFront } from "../../../packages/core/src/workflow.ts";
import type { ReplicationDatum, ReplicationLayout, ReplicationReference, StrictReplicationPack }
  from "../../../packages/core/src/workflowReplicationTypes.ts";
import { replicationGeometryGuides, validateReplicationReferencePack } from "../../../packages/core/src/workflowReplicationValidation.ts";
import type { ReferenceAssetMetadata } from "../../../packages/project-file/src/referenceAssets.ts";
import { workflowReferenceFacing } from "./workflowReferenceFacing.ts";

export const replicationWholePanel = { x: 0, y: 0, width: 1, height: 1 } as const;
export const defaultReplicationDatum: ReplicationDatum = { origin: { x: 0, y: 0, z: 0 }, front: "+z", blocksPerMeter: 1 };

export function assetReference(asset: ReferenceAssetMetadata, front: WorkflowFront): ReplicationReference {
  const { refId, sha256, width, height, sourceUrl, crop } = asset;
  return { refId, sha256, width, height, source: sourceUrl ?? "asset:" + refId,
    facing: workflowReferenceFacing(front, asset.facing), ...(crop && { crop }) };
}

/** Call once at the start/advance boundary with the explicitly selected, already attached batch. */
export function prepareReplicationReferenceInput(assets: readonly ReferenceAssetMetadata[], options: {
  strict?: boolean;
  datum?: ReplicationDatum;
  checklist?: StrictReplicationPack["checklist"];
  calibrations?: StrictReplicationPack["calibrations"];
  overrides?: StrictReplicationPack["overrides"];
  budgets?: ReplicationLayout["budgets"];
} = {}) {
  const { strict = true, datum = defaultReplicationDatum, calibrations, overrides = [], budgets = [] } = options;
  const references = assets.map(asset => assetReference(asset, datum.front));
  const checklist = options.checklist?.map(({ geometry, ...item }) => ({
    ...item, label: item.label.trim(), ...(geometry && { geometry }),
    guideIds: [...new Set(geometry ? replicationGeometryGuides(geometry) : item.guideIds)],
  })) ?? references.map((ref, index) => ({
    checkId: `reference-appearance-${index + 1}`, refId: ref.refId, refBox: ref.crop ?? replicationWholePanel,
    label: "复现此参考图的外观（待评估）", priority: "P0", layer: "build",
    expected: { kind: "enum", value: "matches-reference" }, guideIds: [],
  }));
  const retained = calibrations?.filter(fit => references.some(ref => ref.refId === fit.camera.refId));
  const pack = validateReplicationReferencePack(strict ? { mode: "strict", datum, references, checklist, overrides,
    ...(retained?.length && { calibrations: retained }) } :
    { mode: "style", datum, references, checklist: styleCues(options.checklist, checklist), overrides: [] });
  return { operation: "reference" as const, pack, budgets };
}

function styleCues(declared: StrictReplicationPack["checklist"] | undefined, prepared: unknown[]) {
  return declared === undefined ? [] : prepared;
}
