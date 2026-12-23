import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isProjectWorkflowMode, type ProjectWorkflowMode } from "./referenceAssets.ts";
import { storedSourceFormats, type StoredSourceFormat } from "./sourceFormat.ts";
import {
  canonicalJsonBytes, checkRecordRawLength, compareBytes, isDirectoryRecordType, parseCanonicalJson, sameRecordRef, type RecordRef,
} from "./v6Records.ts";

type XYZ = [number, number, number];
type Rotation = 0 | 90 | 180 | 270;

/** External site metadata. The envelope is an inclusive design-coordinate box. */
export type SiteLink = {
  version: 1;
  siteId: string;
  unitId: string;
  frame: {
    worldOrigin: XYZ;
    rotation: Rotation;
    [field: string]: unknown;
  };
  envelope: {
    min: XYZ;
    max: XYZ;
    [field: string]: unknown;
  };
  contextHash: string;
  planRev: number;
  sourceHash: string | null;
  terrainDigest: string;
  [field: string]: unknown;
};

function invalid(field: string): never {
  throw new TypeError(`Invalid site.json ${field}.`);
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}

function assertXYZ(value: unknown, field: string): asserts value is XYZ {
  if (!Array.isArray(value) || value.length !== 3 ||
      ![value[0], value[1], value[2]].every(Number.isSafeInteger)) invalid(field);
}

function assertHash(value: unknown, field: string): void {
  if (typeof value !== "string" || value.length !== 64 || /[^0-9a-f]/.test(value)) invalid(field);
}

function rotateXZ([x, y, z]: XYZ, rotation: Rotation): XYZ {
  switch (rotation) {
    case 0: return [x, y, z];
    case 90: return [-z, y, x];
    case 180: return [-x, y, -z];
    case 270: return [z, y, -x];
  }
}

function assertReversibleEnvelope(min: XYZ, max: XYZ, worldOrigin: XYZ, rotation: Rotation): void {
  if (min.some((coordinate, axis) => coordinate > max[axis])) invalid("envelope bounds");

  // A quarter turn permutes and negates axes. The two endpoints still cover
  // both extrema on every axis, even when they trade places.
  for (const endpoint of [min, max]) {
    const reversible = rotateXZ(endpoint, rotation).every((coordinate, axis) => {
      const world = coordinate + worldOrigin[axis];
      return Number.isSafeInteger(world) && world - worldOrigin[axis] === coordinate;
    });
    if (!reversible) invalid("envelope coordinates in frame");
  }
}

function assertSiteLink(value: unknown): asserts value is SiteLink {
  const { version, siteId, unitId, contextHash, planRev, sourceHash, terrainDigest,
    frame: frameValue, envelope: envelopeValue } = object(value, "SiteLink");
  if (version !== 1) invalid("version");
  if (typeof siteId !== "string" || !siteId.length) invalid("siteId");
  if (typeof unitId !== "string" || !unitId.length) invalid("unitId");
  const { worldOrigin, rotation } = object(frameValue, "frame");
  assertXYZ(worldOrigin, "frame.worldOrigin");
  if (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270) invalid("frame.rotation");
  const { min, max } = object(envelopeValue, "envelope");
  assertXYZ(min, "envelope.min");
  assertXYZ(max, "envelope.max");
  assertReversibleEnvelope(min, max, worldOrigin, rotation);
  assertHash(contextHash, "contextHash");
  if (typeof planRev !== "number" || !Number.isSafeInteger(planRev) || planRev < 0) invalid("planRev");
  if (sourceHash !== null) assertHash(sourceHash, "sourceHash");
  assertHash(terrainDigest, "terrainDigest");
}

function assertFiniteJsonNumbers(value: unknown): void {
  // JSON.parse can turn a number such as 1e400 into Infinity, which has no
  // lossless representation in the canonical JSON used by v6.
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "number" && !Number.isFinite(item)) invalid("non-finite JSON number");
    if (typeof item === "object" && item !== null && !seen.has(item)) {
      seen.add(item);
      for (const child of Object.values(item)) pending.push(child);
    }
  }
}

/** Validate parsed site.json and return an independent copy, including extension fields. */
export function validateSiteLink(value: unknown): SiteLink {
  assertSiteLink(value);
  assertFiniteJsonNumbers(value);
  return structuredClone(value);
}

export const V6_PROJECT_MANIFEST_TYPE = 1;

/** The field identifies the logical role. Its type identifies the record family. */
const projectReferenceTypes = {
  baseRoot: 2,
  currentRoot: 2,
  segments: 9,
  checkpoints: 9,
  workflowRefs: 9,
  baseParts: 10,
  parts: 10,
  baseWorkflowIndex: 10,
  workflowIndex: 10,
  recipes: 10,
  assets: 10,
  originals: 9,
  attachments: 9,
  inspection: 10,
  referenceAssets: 10,
  workflowRun: 10,
  workflowHistory: 10,
  skillSnapshots: 10,
  evidence: 10,
  sideRefs: 9,
  siteLink: 10, // VSSJSN01 side JSON table for site.json
  contextBundle: 10, // VSSBIN01 side byte table for context.vpage
} as const;

type ProjectReferenceRole = keyof typeof projectReferenceTypes;
const projectReferenceRoles = Object.keys(projectReferenceTypes) as ProjectReferenceRole[];

type ManifestJson = null | boolean | number | string | readonly ManifestJson[] | { readonly [key: string]: ManifestJson };

type ProjectManifestFields = Readonly<{
  format: "VOXPROJ6";
  version: 6;
  sourceProjectId: string;
  /** The pinned write revision of the source, independent of the exported history counters. */
  sourceRevision: number;
  title: string;
  size: Readonly<{ width: number; height: number; length: number }>;
  /** Signed geometric origin in X, Y, Z order. */
  origin: Readonly<XYZ>;
  expandable: boolean;
  baseId: string;
  baseRoot: RecordRef;
  currentRoot: RecordRef;
  sourceFormat?: StoredSourceFormat;
  workflowMode?: ProjectWorkflowMode;
  /** Optional JSON. Unrecognized entries are opaque. All other unknown manifest fields are mandatory. */
  extensions?: Readonly<Record<string, ManifestJson>>;
  optionalRefs?: readonly RecordRef[];
}>;

type FullHistory = Readonly<{
  mode: "full";
  baseTitle: string;
  headEditId: string | null;
  latestEditId: string | null;
  cursor: number;
  latestVersion: number;
  /** Count of steps after the cursor on the retained path. */
  redo: number;
  revision: number;
  blockRevision: number;
  segments?: RecordRef;
  checkpoints?: RecordRef;
  /** Type-9 table giving the full type-10 addresses for workflow hashes used by steps. */
  workflowRefs?: RecordRef;
  baseParts?: RecordRef;
  baseWorkflowIndex?: RecordRef;
}>;

type CurrentHistory = Readonly<{
  mode: "current";
  headEditId: null;
  latestEditId: null;
  cursor: 0;
  latestVersion: 0;
  redo: 0;
  revision: 0;
  blockRevision: 0;
}> & Readonly<Partial<Record<"baseTitle" | "segments" | "checkpoints" | "workflowRefs" | "baseParts" | "baseWorkflowIndex", never>>>;

type EffectiveRecordRefs = Readonly<Partial<Record<Exclude<ProjectReferenceRole, keyof ProjectManifestFields | keyof FullHistory>, RecordRef>>>;

export type V6ProjectManifest = ProjectManifestFields & EffectiveRecordRefs & (FullHistory | CurrentHistory);

export const V6_BASE_RECIPE_EXTENSION = "voxelStudio.baseRecipe";
export const V6_DISPLAY_TITLE_EXTENSION = "voxelStudio.displayTitle";
export const V6_TITLE_CONTEXT_EXTENSION = "voxelStudio.titleContext";

export type V6BaseRecipeItem = Readonly<{ marker: string; recipe: RecordRef & { type: 10 } }>;

/** The single verified current-only recipe and the immutable base it belongs to. */
export type V6BaseRecipe = V6BaseRecipeItem & Readonly<{
  baseId: string;
  baseRoot: RecordRef;
  origin: Readonly<XYZ>;
  baseTitle: string;
  baseParts?: RecordRef;
  baseWorkflowIndex?: RecordRef;
}>;

export type V6ProjectManifestDependency = Readonly<{ role: ProjectReferenceRole | "optionalRefs"; ref: RecordRef }>;

const requiredManifestFields = [
  "format", "version", "mode", "sourceProjectId", "sourceRevision", "title", "size", "origin", "expandable", "baseId",
  "headEditId", "latestEditId", "cursor", "latestVersion", "redo", "revision", "blockRevision", "baseRoot", "currentRoot",
] as const;
const fullOnlyFields = ["baseTitle", "segments", "checkpoints", "workflowRefs", "baseParts", "baseWorkflowIndex"] as const;
const manifestFields = new Set<string>([
  ...requiredManifestFields, ...projectReferenceRoles, ...fullOnlyFields, "sourceFormat", "workflowMode", "extensions", "optionalRefs",
]);
const dimensions = ["width", "height", "length"] as const;
const sizeFields = new Set<string>(dimensions);
const referenceFields = new Set(["type", "hash", "rawBytes"]);
const baseRecipeFields = new Set(["marker", "recipe", "baseId", "baseRoot", "origin", "baseTitle", "baseParts", "baseWorkflowIndex"]);
const displayTitleFields = new Set(["title", "cursor", "headEditId", "currentRoot"]);
const titleContextFields = new Set(["count", "sha256"]);
const titleContextDomain = new TextEncoder().encode("VSTITLECONTEXT1\0");
const maxOpaqueIdLength = 512;
const maxGeneratedHistoryIdLength = maxOpaqueIdLength + 1 + String(Number.MAX_SAFE_INTEGER).length;

function invalidManifest(field: string): never {
  throw new TypeError(`Invalid v6 project manifest ${field}`);
}

function manifestObject(value: unknown, field: string, allowed?: ReadonlySet<string>): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) invalidManifest(field);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) invalidManifest(field);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || (allowed && !allowed.has(key))) invalidManifest(`${field}.${String(key)}`);
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) invalidManifest(`${field}.${key}`);
  }
  return value as Record<string, unknown>;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isManifestText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !!value.trim() && !value.includes("\0");
}

function assertManifestText(value: unknown, field: string, limit: number): asserts value is string {
  if (!isManifestText(value, limit)) invalidManifest(field);
}

function hasHistoryIdShape(value: unknown): value is string {
  if (!isManifestText(value, maxGeneratedHistoryIdLength)) return false;
  if (value.length <= maxOpaqueIdLength) return true;

  // S1 appends a decimal counter to the project namespace. Keep the opaque ID limit on the prefix.
  const separator = value.lastIndexOf(":");
  const suffix = value.slice(separator + 1);
  const counter = Number(suffix);
  return separator >= 1 && isCount(counter) && String(counter) === suffix &&
    isManifestText(value.slice(0, separator), maxOpaqueIdLength);
}

/** The v6 history ID grammar, with lengths measured in UTF-16 code units. */
export function isV6HistoryId(value: unknown): value is string {
  return hasHistoryIdShape(value) && !/[\uD800-\uDFFF]/u.test(value);
}

function assertHistoryId(value: unknown, field: string): asserts value is string {
  if (isV6HistoryId(value)) return;
  // Preserve the canonical JSON diagnostic for IDs whose only defect is invalid Unicode.
  if (hasHistoryIdShape(value)) throw new TypeError("Invalid Unicode in v6 JSON");
  invalidManifest(field);
}

function checkManifestGeometry(size: unknown, origin: unknown): void {
  const axes = manifestObject(size, "size", sizeFields);
  if (!Array.isArray(origin) || origin.length !== 3) invalidManifest("origin");
  for (const [index, dimension] of dimensions.entries()) {
    const axis = axes[dimension];
    const coordinate: unknown = origin[index];
    if (!isCount(axis) || axis === 0) invalidManifest(`size.${dimension}`);
    if (typeof coordinate !== "number" || !Number.isSafeInteger(coordinate) ||
        !Number.isSafeInteger(coordinate + (axis - 1))) invalidManifest(`origin[${index}]`);
  }
}

function checkManifestRef(value: unknown, field: string, expectedType?: number): RecordRef {
  const { type, hash, rawBytes } = manifestObject(value, field, referenceFields);
  if (typeof type !== "number" || isDirectoryRecordType(type) || type === V6_PROJECT_MANIFEST_TYPE ||
      (expectedType !== undefined && type !== expectedType)) invalidManifest(`${field}.type`);
  if (typeof hash !== "string" || hash.length !== 64 || /[^0-9a-f]/u.test(hash)) invalidManifest(`${field}.hash`);
  if (!isCount(rawBytes) || (expectedType !== undefined && rawBytes === 0)) invalidManifest(`${field}.rawBytes`);
  checkRecordRawLength(type, rawBytes);
  return { type, hash, rawBytes };
}

/** Project the portable base fields for an exact item address. This does not check collection membership. */
export function baseRecipeBinding(manifest: V6ProjectManifest, { marker, recipe }: V6BaseRecipeItem): V6BaseRecipe {
  const { baseId, baseRoot, origin } = manifest;
  const baseTitle = manifest.mode === "full" ? manifest.baseTitle : manifest.title;
  const baseParts = manifest.mode === "full" ? manifest.baseParts : manifest.parts;
  const baseWorkflowIndex = manifest.mode === "full" ? manifest.baseWorkflowIndex : manifest.workflowIndex;
  return { marker, recipe, baseId, baseRoot, origin, baseTitle,
    ...(baseParts && { baseParts }), ...(baseWorkflowIndex && { baseWorkflowIndex }) };
}

/** Check the declaration's shape and base binding. The file verifier checks item membership separately. */
export function readV6BaseRecipe(manifest: V6ProjectManifest): V6BaseRecipe | undefined {
  const { extensions } = manifest;
  if (!extensions || !Object.hasOwn(extensions, V6_BASE_RECIPE_EXTENSION)) return;
  if (manifest.mode !== "full" || !manifest.recipes) invalidManifest("base recipe requires a full recipe collection");
  const field = V6_BASE_RECIPE_EXTENSION;
  const declaration = manifestObject(extensions[field], field, baseRecipeFields);
  const { marker } = declaration;
  if (typeof marker !== "string" || marker.length !== 72 || !/^program-[0-9a-f]{64}$/u.test(marker)) {
    invalidManifest(`${field}.marker`);
  }
  const ref = checkManifestRef(declaration.recipe, `${field}.recipe`, 10);
  const binding = baseRecipeBinding(manifest, { marker, recipe: { ...ref, type: 10 } });
  if (compareBytes(canonicalJsonBytes(declaration), canonicalJsonBytes(binding)) !== 0) invalidManifest("base recipe binding");
  return binding;
}

/** Carry an authenticated current-only recipe from the exact base of a full export pin. */
export function withV6BaseRecipe(manifest: Extract<V6ProjectManifest, { mode: "full" }>,
  item: V6BaseRecipeItem): Extract<V6ProjectManifest, { mode: "full" }> {
  const prior = readV6BaseRecipe(manifest);
  if (prior && (prior.marker !== item.marker || !sameRecordRef(prior.recipe, item.recipe))) {
    invalidManifest("conflicting base recipe declarations");
  }
  const result = { ...manifest, extensions: { ...manifest.extensions, [V6_BASE_RECIPE_EXTENSION]: baseRecipeBinding(manifest, item) } };
  readV6BaseRecipe(result);
  return result;
}

/** Read the display title bound to this cursor. Full history still verifies manifest.title as the timeline title. */
export function readV6DisplayTitle(manifest: V6ProjectManifest): string {
  const { extensions, title, cursor, headEditId, currentRoot } = manifest;
  const field = V6_DISPLAY_TITLE_EXTENSION;
  if (!extensions || !Object.hasOwn(extensions, field)) return title;
  if (manifest.mode !== "full") invalidManifest(field + " requires full mode");
  const binding = manifestObject(extensions[field], field, displayTitleFields);
  assertManifestText(binding.title, field + ".title", 1024);
  const root = checkManifestRef(binding.currentRoot, field + ".currentRoot", projectReferenceTypes.currentRoot);
  if (binding.title === title || binding.cursor !== cursor || binding.headEditId !== headEditId ||
      !sameRecordRef(root, currentRoot)) invalidManifest(field + " binding");
  return binding.title;
}

function readV6TitleContext(manifest: V6ProjectManifest) {
  const { extensions } = manifest;
  const field = V6_TITLE_CONTEXT_EXTENSION;
  if (!extensions || !Object.hasOwn(extensions, field)) return;
  if (manifest.mode !== "full") invalidManifest(field + " requires full mode");
  const { count, sha256 } = manifestObject(extensions[field], field, titleContextFields);
  if (!isCount(count) || count === 0 || count > manifest.latestVersion) invalidManifest(field + ".count");
  if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(sha256)) invalidManifest(field + ".sha256");
  return { count, sha256 };
}

function createTitleContextDigest() {
  const digest = sha256.create().update(titleContextDomain);
  let count = 0, positionOfLast = 0;
  return {
    add(position: number, step: RecordRef, priorTimelineTitle: string, titleBefore: string): void {
      if (!isCount(position) || position <= positionOfLast) invalidManifest("title context position order");
      assertManifestText(priorTimelineTitle, "prior timeline title", 1024);
      assertManifestText(titleBefore, "title before", 1024);
      if (priorTimelineTitle === titleBefore) invalidManifest("title context requires a discontinuity");
      const ref = checkManifestRef(step, "title context step", 6);
      // Canonical JSON array values are self-delimiting. Hash the arrays in retained path order.
      digest.update(canonicalJsonBytes([position, ref, priorTimelineTitle, titleBefore]));
      positionOfLast = position;
      count++;
    },
    declaration() { return { count, sha256: bytesToHex(digest.clone().digest()) }; },
    get lastPosition() { return positionOfLast; },
  };
}

/** Add actual discontinuities of an authenticated retained path, including redo, in ascending order. */
export function createV6TitleBinding() {
  const context = createTitleContextDigest();
  type FullManifest = Extract<V6ProjectManifest, { mode: "full" }>;
  return {
    add: context.add,
    /** Attach declarations to the full manifest projected from that same pin. */
    apply(manifest: FullManifest, displayTitle: string): FullManifest {
      assertManifestText(displayTitle, "display title", 1024);
      const { title, cursor, headEditId, currentRoot, latestVersion, extensions } = manifest;
      if (manifest.mode !== "full" || context.lastPosition > latestVersion) invalidManifest("full title binding path");
      if (extensions && (Object.hasOwn(extensions, V6_DISPLAY_TITLE_EXTENSION) ||
          Object.hasOwn(extensions, V6_TITLE_CONTEXT_EXTENSION))) invalidManifest("existing title binding");
      if (displayTitle === title && context.lastPosition === 0) return manifest;
      return { ...manifest, extensions: { ...extensions,
        ...(displayTitle !== title && { [V6_DISPLAY_TITLE_EXTENSION]: { title: displayTitle, cursor, headEditId, currentRoot } }),
        ...(context.lastPosition > 0 && { [V6_TITLE_CONTEXT_EXTENSION]: context.declaration() }),
      } };
    },
  };
}

/** Accumulate only observed discontinuities and check the declaration after replaying all retained steps. */
export function createV6TitleContextVerifier(manifest: V6ProjectManifest) {
  const declared = readV6TitleContext(manifest);
  if (!declared) return;
  const context = createTitleContextDigest();
  return {
    add: context.add,
    finish() {
      const actual = context.declaration();
      if (actual.count !== declared.count) invalidManifest("title context count mismatch");
      if (actual.sha256 !== declared.sha256) invalidManifest("title context digest mismatch");
    },
  };
}

function checkDirectRefs(fields: Record<string, unknown>): void {
  const seen = new Map<string, RecordRef>();
  const check = (value: unknown, field: string, expectedType?: number) => {
    const ref = checkManifestRef(value, field, expectedType);
    const prior = seen.get(ref.hash);
    if (prior && !sameRecordRef(prior, ref)) invalidManifest(`${field} address`);
    seen.set(ref.hash, ref);
  };
  for (const role of projectReferenceRoles) {
    if (Object.hasOwn(fields, role)) check(fields[role], role, projectReferenceTypes[role]);
  }
  if (Object.hasOwn(fields, "optionalRefs")) {
    if (!Array.isArray(fields.optionalRefs)) invalidManifest("optionalRefs");
    for (const [index, ref] of fields.optionalRefs.entries()) check(ref, `optionalRefs[${index}]`);
  }
}

function checkEditId(id: unknown, present: boolean, field: string, baseId: string): void {
  if (!present) {
    if (id !== null) invalidManifest(field);
    return;
  }
  assertHistoryId(id, field);
  if (id === baseId) invalidManifest(field);
}

function checkBaseState(manifest: V6ProjectManifest): void {
  if (manifest.cursor !== 0) return;
  if (!sameRecordRef(manifest.baseRoot, manifest.currentRoot)) invalidManifest("base/current root at cursor zero");
  if (manifest.mode === "current") return;
  if (manifest.baseTitle !== manifest.title) invalidManifest("base/current title at cursor zero");
  for (const [base, current] of [[manifest.baseParts, manifest.parts], [manifest.baseWorkflowIndex, manifest.workflowIndex]]) {
    if (base === undefined && current === undefined) continue;
    if (!base || !current || !sameRecordRef(base, current)) invalidManifest("base/current metadata at cursor zero");
  }
}

function checkHistory(fields: Record<string, unknown>, baseId: string): void {
  const { mode, cursor, latestVersion, redo, revision, blockRevision, headEditId, latestEditId } = fields;
  if (!isCount(cursor) || !isCount(latestVersion) || cursor > latestVersion || redo !== latestVersion - cursor) {
    invalidManifest("cursor/latestVersion/redo counts");
  }
  // A redo tail requires a navigation after the retained steps were appended.
  if (!isCount(revision) || revision - Number(redo > 0) < latestVersion || !isCount(blockRevision) || blockRevision > revision) {
    invalidManifest("revision/blockRevision counts");
  }
  checkEditId(headEditId, cursor > 0, "headEditId", baseId);
  checkEditId(latestEditId, latestVersion > 0, "latestEditId", baseId);
  if ((headEditId === latestEditId) !== (cursor === latestVersion)) invalidManifest("head/latest edit identity");

  if (mode === "full") {
    assertManifestText(fields.baseTitle, "baseTitle", 1024);
    if (Object.hasOwn(fields, "segments") !== (latestVersion > 0)) invalidManifest("segments for latestVersion");
    if (latestVersion === 0 && Object.hasOwn(fields, "workflowRefs")) invalidManifest("workflowRefs without history");
  } else if (latestVersion !== 0 || revision !== 0 || fullOnlyFields.some(field => Object.hasOwn(fields, field))) {
    invalidManifest("current mode with history");
  }
}

function assertProjectManifest(value: unknown): asserts value is V6ProjectManifest {
  const fields = manifestObject(value, "fields", manifestFields);
  for (const key of requiredManifestFields) if (!Object.hasOwn(fields, key)) invalidManifest(`missing ${key}`);
  const { format, version, mode, sourceProjectId, sourceRevision, title, size, origin, expandable, baseId } = fields;
  if (format !== "VOXPROJ6" || version !== 6) invalidManifest("format/version");
  if (mode !== "full" && mode !== "current") invalidManifest("mode");
  assertManifestText(sourceProjectId, "sourceProjectId", maxOpaqueIdLength);
  assertHistoryId(baseId, "baseId");
  assertManifestText(title, "title", 1024);
  if (!isCount(sourceRevision)) invalidManifest("sourceRevision");
  if (typeof expandable !== "boolean") invalidManifest("expandable");
  checkManifestGeometry(size, origin);
  checkHistory(fields, baseId);
  if (Object.hasOwn(fields, "workflowMode") && !isProjectWorkflowMode(fields.workflowMode)) invalidManifest("workflowMode");
  if (Object.hasOwn(fields, "sourceFormat") && (!Object.hasOwn(fields, "originals") ||
      !storedSourceFormats.includes(fields.sourceFormat as StoredSourceFormat))) invalidManifest("sourceFormat");
  if (Object.hasOwn(fields, "extensions")) manifestObject(fields.extensions, "extensions");
  checkDirectRefs(fields);
  checkBaseState(value as V6ProjectManifest);
  readV6BaseRecipe(value as V6ProjectManifest);
  readV6DisplayTitle(value as V6ProjectManifest);
  readV6TitleContext(value as V6ProjectManifest);
}

/** Encode only the canonical raw payload of the type-1 project manifest record. */
export function encodeProjectManifest(manifest: V6ProjectManifest): Uint8Array {
  assertProjectManifest(manifest);
  const raw = canonicalJsonBytes(manifest);
  checkRecordRawLength(V6_PROJECT_MANIFEST_TYPE, raw.byteLength);
  return raw;
}

/** Decode the type-1 payload after the container has checked its record address. */
export function decodeProjectManifest(raw: Uint8Array): V6ProjectManifest {
  if (!(raw instanceof Uint8Array)) invalidManifest("raw bytes");
  checkRecordRawLength(V6_PROJECT_MANIFEST_TYPE, raw.byteLength);
  const manifest = parseCanonicalJson(raw);
  assertProjectManifest(manifest);
  return manifest;
}

/** Includes both roles when the same address is used more than once. */
export function projectManifestDependencies(manifest: V6ProjectManifest): V6ProjectManifestDependency[] {
  const dependencies: V6ProjectManifestDependency[] = [];
  for (const role of projectReferenceRoles) {
    const ref = manifest[role];
    if (ref !== undefined) dependencies.push({ role, ref });
  }
  for (const ref of manifest.optionalRefs ?? []) dependencies.push({ role: "optionalRefs", ref });
  return dependencies;
}

/** A reader that cannot retain opaque extension data and records must propagate this reason. */
export function projectManifestReadonlyReason({ extensions, optionalRefs }: V6ProjectManifest): string | null {
  return (extensions && Object.keys(extensions).some(key =>
    key !== V6_BASE_RECIPE_EXTENSION && key !== V6_DISPLAY_TITLE_EXTENSION && key !== V6_TITLE_CONTEXT_EXTENSION)) || optionalRefs?.length
    ? "Unsupported v6 project manifest extensions"
    : null;
}
