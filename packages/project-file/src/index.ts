import type { Position, SceneBlock, SceneHistorySnapshot } from "../../core/src/index.ts";
import type { InspectionSettings } from "./inspection.ts";
import type { ScopedProgramOptions } from "./programRecipe.ts";
import type { ProjectWorkflowMode, ReferenceAsset } from "./referenceAssets.ts";
import type { StoredSourceFormat } from "./sourceFormat.ts";
import { writeV6HistoryCheckpointSync, writeV6HistoryStepSync } from "./v6History.ts";
import { createV6MemoryAdapter } from "./v6Memory.ts";
import {
  iterateV6AssetBlocksSync, portableReferenceAssetSync, projectAssetsFromPortableSync, readV6ProjectAssetsSync,
  writeV6ProjectAssetsSync,
} from "./v6ProjectAssets.ts";
import { verifyV6ProjectHistorySync, writeV6ProjectNamedPartsSync, writeV6ProjectRootSync } from "./v6ProjectHistory.ts";

export { ProjectArchiveBudgetError, MAX_PROJECT_FILE_BYTES, maxArchiveBytes, maxInflatedBytes, entryLimits, maxHistoryBlockRows, maxHistorySteps,
  maxHistoryBytes, maxContainers, maxJsonDepth, maxParts, maxArchiveEntries, zipEndBytes, type EntryName } from "./archive.ts";
export type { StoredSourceFormat } from "./sourceFormat.ts";
export type { ProjectWorkflowMode, ReferenceAsset, ReferenceAssetMetadata } from "./referenceAssets.ts";
export { legacyV5HasOversizedBlockEntity, legacyV5Read, maxEntityBytes, maxRecipeCount, maxRecipeSourceCharacters,
  maxStateLength } from "./legacyV5Read.ts";
export type { OpenedLegacyV5Project } from "./legacyV5Read.ts";
export {
  DEFAULT_V6_FILE_LIMITS, WEB_V6_FILE_LIMITS, type ByteSink, type ByteSource, type FileLimits,
} from "./v6Container.ts";
export { recordRef, type Hash, type RecordReader, type RecordRef } from "./v6Records.ts";
export {
  encodeProjectManifest, V6_PROJECT_MANIFEST_TYPE, withV6BaseRecipe, type SiteLink, type V6BaseRecipe, type V6BaseRecipeItem,
  type V6ProjectManifest,
} from "./v6Manifest.ts";
export {
  readPageBundle, writePageBundle, type OpenedPageBundle, type PageBundle, type PageBundleBounds, type PageBundleOptions,
} from "./v6PageBundle.ts";
export {
  openProject, writeProject, type FileReceipt, type OpenedProject, type OpenedV6Project, type PinnedProject,
  type ProjectOmissions, type ProjectWriteMode,
} from "./v6Project.ts";
export type { ExternalProjectContext, ProjectSlots } from "./v6ProjectSlots.ts";
export type { VerifiedV6ProjectHistory } from "./v6ProjectHistory.ts";
export type { ReadV6ProjectAssets, V6ProjectArchiveItem, V6ProjectAttachment, V6ProjectOriginal } from "./v6ProjectAssets.ts";
export type { WorkflowRecordLookup } from "./v6Workflow.ts";
export type { ProjectFileMeasurement } from "./v6Memory.ts";
export { pinPortableProject, portableProjectFromOpened } from "./v6Portable.ts";

type Size = { width: number; height: number; length: number };

export type PortableAsset = {
  id: string;
  title: string;
  width: number;
  length: number;
  height?: number;
  blocks: SceneBlock[];
  version?: number;
  lineageId?: string;
  sourceId?: string;
  sourceProjectId?: string;
  sourceProjectTitle?: string;
  sourceVersion?: number;
  created?: number;
};

export type PortableProject = {
  sourceProjectId: string;
  /** Saved write revision of the source project at export time. */
  sourceRevision: number;
  title: string;
  size: Size;
  snapshot: SceneHistorySnapshot;
  source?: Uint8Array;
  sourceFormat?: StoredSourceFormat;
  inspection?: InspectionSettings;
  recipes?: PortableRecipe[];
  workflowMode?: ProjectWorkflowMode;
  referenceAssets?: ReferenceAsset[];
  assets: PortableAsset[];
};

type RecipeBox = { from: Position; to: Position };
export type PortableRecipe = {
  marker: string;
  recipe: { code: string; seed: number; parts: { name: string; bounds: RecipeBox; own?: RecipeBox; writes: number }[] } &
    ({ source: "program"; engine: "scoped_v2"; catalogHash: string; options: ScopedProgramOptions } |
      { source?: "gmv1"; engine?: never; catalogHash?: never; options?: never });
};

/** Bounded synchronous v6 adapter for callers with an already materialized portable project. */
export const { encodeProjectFile, decodeProjectFile, preflightProjectedProject } = createV6MemoryAdapter({
  writeV6ProjectRootSync,
  writeV6ProjectNamedPartsSync,
  writeV6HistoryStepSync,
  writeV6HistoryCheckpointSync,
  verifyV6ProjectHistorySync,
  writePortableAssets(project, mode, intern, options) {
    return writeV6ProjectAssetsSync(projectAssetsFromPortableSync(project, mode), intern, options);
  },
  writeCurrentRecipes(recipes, size, intern, options) {
    return writeV6ProjectAssetsSync({ mode: "current", size, recipes }, intern, options);
  },
  readV6ProjectAssetsSync,
  iterateV6AssetBlocksSync,
  portableReferenceAssetSync,
});
