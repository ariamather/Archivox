import type { SceneHistorySnapshot } from "../../core/src/index.ts";
import { exportWorkflowState } from "../../core/src/historySteps.ts";
import { encodeBlock } from "../../core/src/sceneValues.ts";
import type { PortableProject, PortableRecipe } from "./index.ts";
import { legacyV5Read, legacyV5ReadonlyReason } from "./legacyV5Read.ts";
import {
  openV6ContainerSync, SeenRecords, V6_PAGE_MAGIC, V6_PROJECT_MAGIC, V6_SITE_MAGIC, WEB_V6_FILE_LIMITS, writeV6ContainerSync, type FileLimits,
} from "./v6Container.ts";
import { decodeProjectManifest, encodeProjectManifest, V6_PROJECT_MANIFEST_TYPE, type V6ProjectManifest } from "./v6Manifest.ts";
import { materializeMemoryAssets, type MemoryAssetReaders, type MemoryProjectAssets } from "./v6MemoryAssets.ts";
import { writeMemoryHistory, type MemoryHistoryKernels, type MemoryIntern, type MemoryLookup,
  type MemoryRead } from "./v6MemoryHistory.ts";
import { assertPortableLegacyWritable, assertPortableRepresentable } from "./v6Portable.ts";
import { portableBudget, portableResidentBytes, type PortableBudget } from "./v6PortableBudget.ts";
import { portableLoss, retainPortableEdit } from "./v6PortableHistory.ts";
import type { ProjectWriteMode } from "./v6Project.ts";
import type { V6ProjectAssetRefs } from "./v6ProjectAssets.ts";
import { recordRef, sameRecordRef, sha256Hex, type DataRecord, type Hash, type RecordRef } from "./v6Records.ts";

type FullManifest = Extract<V6ProjectManifest, { mode: "full" }>;
type CurrentManifest = Extract<V6ProjectManifest, { mode: "current" }>;
type AssetReadOptions = { maxExpandedBytes: bigint; maxResidentBytes: number; hasRecipeMarker?: (marker: string) => boolean };
type AssetWriteOptions = AssetReadOptions & { current?: { retainRecipeMarker(marker: string): boolean } };

export interface V6MemoryKernels extends MemoryHistoryKernels, MemoryAssetReaders {
  writePortableAssets(project: PortableProject, mode: ProjectWriteMode, intern: MemoryIntern,
    options: AssetWriteOptions): V6ProjectAssetRefs;
  writeCurrentRecipes(recipes: readonly PortableRecipe[], size: PortableProject["size"], intern: MemoryIntern,
    options: AssetWriteOptions): V6ProjectAssetRefs;
  readV6ProjectAssetsSync(manifest: V6ProjectManifest, read: MemoryRead, options: AssetReadOptions): MemoryProjectAssets;
}

export type ProjectFileMeasurement = Readonly<{
  byteLength: bigint;
  sha256: Hash;
  /** Uncompressed data records, with each content address counted once. */
  expandedBytes: bigint;
  recordCount: number;
  manifestBytes: number;
}>;

function readProjectMagic(bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4) throw new TypeError("Invalid project file length");
  const magic = String.fromCharCode(...bytes.subarray(0, 8));
  if (magic === V6_PROJECT_MAGIC) return 6;
  if (magic.startsWith("PK\x03\x04")) return 5;
  if (magic === V6_SITE_MAGIC) throw new TypeError("VOXSITE1 is reserved");
  if (magic === V6_PAGE_MAGIC) throw new TypeError("VOXPAGE1 is a standalone page bundle");
  throw new TypeError("Unsupported project file magic");
}

export function decodeLegacyMemoryProject(bytes: Uint8Array): PortableProject {
  const project = legacyV5Read(bytes);
  assertPortableLegacyWritable(legacyV5ReadonlyReason(project));
  return project;
}

function trackRecords(read: MemoryRead, lookup: MemoryLookup, limits: FileLimits,
  observe: (ref: RecordRef, raw: Uint8Array) => void) {
  let remaining = limits.maxExpandedBytes;
  function charge(ref: RecordRef) {
    remaining -= BigInt(ref.rawBytes);
    if (remaining < 0n) throw new RangeError("V6 project logical expansion exceeds byte limit; use openProject or writeProject");
  }
  return {
    read(ref: RecordRef) {
      charge(ref);
      const raw = read(ref);
      observe(ref, raw);
      return raw;
    },
    lookup(hash: Hash) {
      const entry = lookup(hash);
      charge(entry.header);
      observe(entry.header, entry.raw);
      return entry;
    },
  };
}

function memoryRecords(budget: PortableBudget, maximum: number) {
  const entries = new Map<Hash, { header: RecordRef; raw: Uint8Array }>();
  function intern(type: number, raw: Uint8Array) {
    const header = recordRef(type, raw);
    const prior = entries.get(header.hash);
    if (prior) {
      if (!sameRecordRef(prior.header, header)) throw new TypeError("Conflicting v6 data record address");
      return prior.header;
    }
    if (entries.size >= maximum) throw new RangeError("V6 project record count exceeds limit; use writeProject");
    budget.charge(192 + raw.byteLength);
    entries.set(header.hash, { header, raw: new Uint8Array(raw) });
    return header;
  }
  function lookup(hash: Hash) {
    const entry = entries.get(hash);
    if (!entry) throw new TypeError(`Missing v6 data record ${hash}`);
    return entry;
  }
  function read(ref: RecordRef) {
    const { header, raw } = lookup(ref.hash);
    if (!sameRecordRef(header, ref)) throw new TypeError(`Invalid v6 data record reference ${ref.hash}`);
    return raw;
  }
  return { intern, lookup, read };
}

function currentManifest(full: FullManifest, fullHash: Hash): CurrentManifest {
  const { baseTitle, baseParts, baseWorkflowIndex, segments, checkpoints, workflowRefs, recipes, ...effective } = full;
  return { ...effective, mode: "current", baseId: `current:${fullHash}`, baseRoot: full.currentRoot,
    headEditId: null, latestEditId: null, cursor: 0, latestVersion: 0, redo: 0, revision: 0, blockRevision: 0 };
}

/** Compose the same record codecs with bounded, synchronous byte and record access. */
export function createV6MemoryAdapter(keys: V6MemoryKernels) {
  const limits = { ...WEB_V6_FILE_LIMITS, maxExpandedBytes: BigInt(portableResidentBytes) };
  const historyLimits = { maxExpandedBytes: portableResidentBytes, maxResidentBytes: portableResidentBytes,
    maxHistoryWorkingBytes: portableResidentBytes, maxStateBytes: portableResidentBytes };
  const assetLimits = { maxExpandedBytes: limits.maxExpandedBytes, maxResidentBytes: portableResidentBytes };

  function serialize(project: PortableProject, mode: ProjectWriteMode) {
    if (mode !== "full" && mode !== "current") throw new TypeError("Invalid project write mode");
    const budget = portableBudget();
    const { sourceProjectId, sourceRevision, title, size, snapshot, source, sourceFormat, workflowMode, assets,
      inspection, recipes, referenceAssets } = project;
    budget.value({ sourceProjectId, sourceRevision, title, size, snapshot, source, sourceFormat, workflowMode, assets,
      inspection, recipes, referenceAssets });
    const graph = memoryRecords(budget, limits.maxRecords);
    const history = writeMemoryHistory(project, graph.intern, keys, portableResidentBytes);
    const base: FullManifest = { format: V6_PROJECT_MAGIC, version: 6, mode: "full", sourceProjectId, sourceRevision,
      title, size, origin: [0, 0, 0], expandable: false, ...history };
    const emitted = new Map<Hash, DataRecord>();
    const currentRecipes = new Map<Hash, DataRecord | undefined>();
    let expandedBytes = 0n;
    const verifiedReads = trackRecords(graph.read, graph.lookup, limits, mode === "full" ? visit : () => {});
    const verified = keys.verifyV6ProjectHistorySync(base, verifiedReads.read, verifiedReads.lookup, historyLimits);
    const hasRecipeMarker = (marker: string) => verified.recipeMarkerVersion(marker) !== undefined;
    const refs = keys.writePortableAssets(project, "full", graph.intern, { ...assetLimits, hasRecipeMarker });
    const full: FullManifest = { ...base, ...refs, ...(sourceFormat !== undefined && { sourceFormat }),
      ...(workflowMode !== undefined && { workflowMode }) };
    const manifest = mode === "full" ? full : projectCurrent(full, project, verified.cursorRecipeMarker, stageCurrentRecipe);
    const reads = mode === "full" ? verifiedReads : trackRecords(graph.read, graph.lookup, limits, visit);
    if (mode === "current") keys.verifyV6ProjectHistorySync(manifest, reads.read, reads.lookup, historyLimits);
    keys.readV6ProjectAssetsSync(manifest, reads.read, { ...assetLimits, hasRecipeMarker });
    // The stream writer emits rewritten recipes after the other effective data, in recipe writer order.
    for (const [hash, record] of currentRecipes) {
      if (!record) throw new TypeError("Unreferenced v6 current recipe record");
      emit(hash, record.type, record.raw);
    }
    const raw = encodeProjectManifest(manifest);
    const manifestRef = graph.intern(V6_PROJECT_MANIFEST_TYPE, raw);
    reads.read(manifestRef);
    const bytes = writeV6ContainerSync({ magic: V6_PROJECT_MAGIC, records: emitted.values(), manifestHash: manifestRef.hash, limits });
    return { bytes, expandedBytes, recordCount: emitted.size, manifestBytes: raw.length };

    function stageCurrentRecipe(type: number, raw: Uint8Array) {
      const ref = graph.intern(type, raw);
      currentRecipes.set(ref.hash, undefined);
      return ref;
    }

    function visit(ref: RecordRef, raw: Uint8Array) {
      if (currentRecipes.has(ref.hash)) currentRecipes.set(ref.hash, { type: ref.type, raw });
      else emit(ref.hash, ref.type, raw);
    }

    function emit(hash: Hash, type: number, raw: Uint8Array) {
      if (emitted.has(hash)) return;
      emitted.set(hash, { type, raw });
      expandedBytes += BigInt(raw.length);
    }
  }

  function projectCurrent(full: FullManifest, project: PortableProject, cursorMarker: string | undefined, intern: MemoryIntern) {
    const hash = recordRef(V6_PROJECT_MANIFEST_TYPE, encodeProjectManifest(full)).hash;
    const current = currentManifest(full, hash);
    const chosen = project.recipes?.find(({ marker }) => marker === cursorMarker);
    if (!chosen) return current;
    const refs = keys.writeCurrentRecipes([chosen], current.size, intern,
      { ...assetLimits, current: { retainRecipeMarker: marker => marker === cursorMarker } });
    return { ...current, ...refs };
  }

  function decodeProjectFile(bytes: Uint8Array): PortableProject {
    if (readProjectMagic(bytes) === 5) return decodeLegacyMemoryProject(bytes);
    const opened = openV6ContainerSync(bytes, { magic: V6_PROJECT_MAGIC, verification: "full", limits });
    const seen = new SeenRecords();
    const { read, lookup } = trackRecords(opened.readRecord, opened.readRecordByHash, limits, ref => { seen.add(ref.hash); });
    const { header, raw } = lookup(opened.manifestHash);
    if (header.type !== V6_PROJECT_MANIFEST_TYPE) throw new TypeError("Invalid v6 project manifest record type");
    const manifest = decodeProjectManifest(raw);
    assertPortableRepresentable(manifest, opened.readonlyReason);
    const { sourceProjectId, sourceRevision, title, size, sourceFormat, workflowMode, cursor, revision, blockRevision } = manifest;
    if (manifest.mode === "full" && manifest.baseId !== `${sourceProjectId}:0`) portableLoss("the full history base identity");
    const snapshot: SceneHistorySnapshot = { formatVersion: 1, cursor, revision, base: [], edits: [] };
    const budget = portableBudget();
    let observedBase = false;
    const verified = keys.verifyV6ProjectHistorySync(manifest, read, lookup, { ...historyLimits,
      visitBase({ root, metadata }) {
        if (observedBase) throw new TypeError("Repeated v6 memory base point");
        observedBase = true;
        root.forEachBlock(block => {
          budget.charge(64 + 2 * block.state.length + 8 * (block.entity?.length ?? 0));
          snapshot.base.push(encodeBlock(block));
        });
        const parts = [...metadata.parts.values()];
        budget.value(parts);
        if (parts.length) snapshot.baseParts = structuredClone(parts);
        if (manifest.mode === "full" ? manifest.baseWorkflowIndex : manifest.workflowIndex) {
          budget.value(metadata.workflow);
          snapshot.baseWorkflow = exportWorkflowState(metadata.workflow);
        }
      },
      visitStep(step) {
        if (step.id !== `${sourceProjectId}:${step.version}`) portableLoss("a full history edit identity");
        retainPortableEdit(snapshot, step, budget);
      },
    });
    if (!observedBase || snapshot.edits.length !== manifest.latestVersion) throw new TypeError("Incomplete v6 memory history traversal");
    if (blockRevision !== verified.derivedBlockRevision) portableLoss("the block revision");
    const side = keys.readV6ProjectAssetsSync(manifest, read, { ...assetLimits,
      hasRecipeMarker: marker => verified.recipeMarkerVersion(marker) !== undefined });
    const stored = materializeMemoryAssets(side, sourceFormat, budget, portableLoss, keys);
    if (seen.count !== opened.recordCount) portableLoss("unreferenced v6 data records");
    return { sourceProjectId, sourceRevision, title, size, snapshot, ...stored, ...(sourceFormat !== undefined && { sourceFormat }),
      ...(workflowMode !== undefined && { workflowMode }) };
  }

  return {
    encodeProjectFile(project: PortableProject, mode: ProjectWriteMode = "full") { return serialize(project, mode).bytes; },
    decodeProjectFile,
    preflightProjectedProject(project: PortableProject, mode: ProjectWriteMode = "full"): ProjectFileMeasurement {
      const { bytes, ...measurement } = serialize(project, mode);
      return { ...measurement, byteLength: BigInt(bytes.length), sha256: sha256Hex(bytes) };
    },
  };
}
