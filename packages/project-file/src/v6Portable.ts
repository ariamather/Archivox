import { freezeHistoryValue } from "../../core/src/historySteps.ts";
import type { PortableAsset, PortableProject } from "./index.ts";
import { V6_PROJECT_MAGIC } from "./v6Container.ts";
import { decodeProjectManifest, encodeProjectManifest, readV6BaseRecipe, V6_PROJECT_MANIFEST_TYPE, type V6ProjectManifest } from "./v6Manifest.ts";
import { portableBudget, portableResidentBytes, type PortableBudget } from "./v6PortableBudget.ts";
import { portableLoss, readPortableHistory, writePortableHistory } from "./v6PortableHistory.ts";
import type { OpenedProject, OpenedV6Project, PinnedProject } from "./v6Project.ts";
import { iterateV6AssetBlocks, portableReferenceAsset, projectAssetsFromPortable, writeV6ProjectAssets } from "./v6ProjectAssets.ts";
import { verifyV6ProjectHistory } from "./v6ProjectHistory.ts";
import { MAX_V6_IO_BYTES, recordRef, sameRecordRef, type Hash, type RecordReader, type RecordRef } from "./v6Records.ts";

function portableRecords(budget: PortableBudget, signal?: AbortSignal) {
  const records = new Map<Hash, { header: RecordRef; raw: Uint8Array }>();
  let released = false;

  function intern(type: number, raw: Uint8Array) {
    signal?.throwIfAborted();
    const header = Object.freeze(recordRef(type, raw));
    if (!records.has(header.hash)) {
      budget.charge(192 + raw.byteLength);
      records.set(header.hash, { header, raw: new Uint8Array(raw) });
    }
    return header;
  }

  function get(hash: Hash) {
    if (released) throw new TypeError("Released PortableProject pin");
    const result = records.get(hash);
    if (!result) throw new TypeError(`Missing PortableProject record ${hash}`);
    return result;
  }

  return { intern, async readRecord(ref: RecordRef) {
    const { header, raw } = get(ref.hash);
    if (!sameRecordRef(ref, header)) throw new TypeError(`Invalid PortableProject record reference ${ref.hash}`);
    return raw.slice();
  }, async readRecordByHash(hash: Hash) {
    const { header, raw } = get(hash);
    return { header, raw: raw.slice() };
  }, release() {
    released = true;
    records.clear();
  } };
}

/** Pin a small DTO as a full v6 record graph. Keep the input stable until this promise settles.
 * Use writeProject with either mode and release the returned pin after the last write settles.
 */
export async function pinPortableProject(project: PortableProject, signal?: AbortSignal): Promise<PinnedProject> {
  signal?.throwIfAborted();
  const { sourceProjectId, sourceRevision, title, size, snapshot, source, sourceFormat, workflowMode,
    inspection, recipes, assets, referenceAssets } = project;
  const budget = portableBudget(signal);
  budget.value({ sourceProjectId, sourceRevision, title, size, snapshot, source, sourceFormat, workflowMode,
    inspection, recipes, assets, referenceAssets });
  const side = projectAssetsFromPortable(project, "full", signal);
  const { intern, readRecord, readRecordByHash, release } = portableRecords(budget, signal);
  try {
    const { history, hasRecipeMarker } = await writePortableHistory(project, intern, signal);
    const refs = await writeV6ProjectAssets(side, intern, { signal, hasRecipeMarker });
    const draft: V6ProjectManifest = { format: V6_PROJECT_MAGIC, version: 6, mode: "full", sourceProjectId, sourceRevision,
      title, size, origin: [0, 0, 0], expandable: false, ...history, ...refs,
      ...(sourceFormat !== undefined && { sourceFormat }), ...(workflowMode !== undefined && { workflowMode }) };
    const raw = encodeProjectManifest(draft);
    const manifest = freezeHistoryValue(decodeProjectManifest(raw));
    const manifestRef = intern(V6_PROJECT_MANIFEST_TYPE, raw);
    const verified = await verifyV6ProjectHistory(manifest, readRecord, readRecordByHash, { signal, maxStateBytes: portableResidentBytes });
    return Object.freeze({ manifest, manifestRef, readRecord, readRecordByHash, cursorRecipeMarker: verified.cursorRecipeMarker ?? null, release });
  } catch (error) {
    release();
    throw error;
  }
}

/** Check the metadata boundary of a verified v6 file before materializing any records. */
export function assertPortableRepresentable(manifest: V6ProjectManifest, readonlyReason: string | null): void {
  if (readonlyReason) portableLoss(readonlyReason);
  if (manifest.mode === "current" && manifest.recipes) portableLoss("the current recipe link without a retained history marker");
  if (readV6BaseRecipe(manifest)) portableLoss("the verified base recipe binding");
  if (Object.keys(manifest.extensions ?? {}).length || manifest.optionalRefs?.length) {
    portableLoss("v6 manifest extension declarations or optional records");
  }
  if (manifest.siteLink || manifest.contextBundle) portableLoss("site.json or context.vpage slots");
  if (manifest.attachments || manifest.sideRefs || manifest.workflowRun || manifest.workflowHistory || manifest.skillSnapshots || manifest.evidence) {
    portableLoss("attachments, workflow archives or evidence provenance");
  }
  if (manifest.expandable || manifest.origin.some(axis => axis !== 0)) portableLoss("the project origin or growth policy");
}

export function assertPortableLegacyWritable(readonlyReason: string | null): void {
  if (readonlyReason) portableLoss(`a read-only legacy v5 project (${readonlyReason})`, "Retrieve the file through OpenedProject.original.");
}

async function readSource(project: OpenedV6Project, budget: PortableBudget, signal?: AbortSignal) {
  const originals = project.assets.originals;
  if (!originals) return;
  let source;
  for await (const original of originals) {
    if (source !== undefined || original.id !== "source" || original.primary !== true ||
        original.name !== undefined || original.format !== project.manifest.sourceFormat) portableLoss("original file provenance");
    const { bytes } = original;
    if (bytes.length > BigInt(portableResidentBytes)) portableLoss("an oversized original file");
    const length = Number(bytes.length);
    budget.charge(length);
    source = new Uint8Array(length);
    for (let offset = 0; offset < length; offset += MAX_V6_IO_BYTES) {
      signal?.throwIfAborted();
      const count = Math.min(MAX_V6_IO_BYTES, length - offset);
      const chunk = await bytes.read(BigInt(offset), count);
      signal?.throwIfAborted();
      if (!(chunk instanceof Uint8Array) || chunk.length !== count) throw new TypeError("Invalid PortableProject original byte range");
      source.set(chunk, offset);
    }
  }
  if (source === undefined) portableLoss("an empty original file collection");
  return source;
}

async function readAssets(project: OpenedV6Project, budget: PortableBudget) {
  const assets: PortableAsset[] = [];
  for await (const { pages, pageCount, ...metadata } of project.assets.assets ?? []) {
    budget.value(metadata);
    const blocks: PortableAsset["blocks"] = [];
    for await (const block of iterateV6AssetBlocks({ ...metadata, pages, pageCount })) {
      budget.value(block);
      blocks.push(block);
    }
    assets.push({ ...metadata, blocks });
  }
  return assets;
}

/** Materialize DTO-representable content of an already verified project.
 * Current recipe links and base recipe bindings require the native record interface.
 * The caller keeps the original/pin alive during conversion and retains ownership of release.
 */
export async function portableProjectFromOpened(project: OpenedProject, signal?: AbortSignal): Promise<PortableProject> {
  signal?.throwIfAborted();
  if (project.version === 5) {
    assertPortableLegacyWritable(project.readonlyReason);
    return project.project;
  }
  assertPortableRepresentable(project.manifest, project.readonlyReason);
  if (project.baseRecipe) portableLoss("the verified base recipe binding");
  const { sourceProjectId, sourceRevision, title, size, sourceFormat, workflowMode } = project.manifest;
  const budget = portableBudget(signal);
  const read: RecordReader = async ref => {
    signal?.throwIfAborted();
    const bytes = await project.readRecord(ref);
    signal?.throwIfAborted();
    return bytes;
  };
  const source = await readSource(project, budget, signal);
  const snapshot = await readPortableHistory(project, read, budget, signal);
  const assets = await readAssets(project, budget);
  const recipes: NonNullable<PortableProject["recipes"]> = [];
  for await (const recipe of project.assets.recipes ?? []) {
    budget.value(recipe);
    recipes.push(recipe);
  }
  const referenceAssets: NonNullable<PortableProject["referenceAssets"]> = [];
  for await (const reference of project.assets.referenceAssets ?? []) {
    budget.charge(8 * Math.ceil(reference.byteLength / 3));
    referenceAssets.push(await portableReferenceAsset(reference, signal));
  }
  const { inspection } = project.assets;
  budget.value(inspection);
  signal?.throwIfAborted();
  return { sourceProjectId, sourceRevision, title, size: { ...size }, snapshot, assets,
    ...(source !== undefined && { source }), ...(sourceFormat !== undefined && { sourceFormat }),
    ...(workflowMode !== undefined && { workflowMode }), ...(inspection !== undefined && { inspection: structuredClone(inspection) }),
    ...(project.assets.recipes && { recipes }), ...(project.assets.referenceAssets && { referenceAssets }) };
}
