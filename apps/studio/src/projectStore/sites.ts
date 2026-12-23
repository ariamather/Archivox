import { sameWorkflowValue } from "../../../../packages/core/src/workflowScene.ts";
import { editError } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { checkedSiteProposalResult, type SiteProposalCommit, type SiteProposalResult, type SiteProposalWrite } from "./siteProposal.ts";
import type { AgentOperationResult } from "./agentWrites.ts";
import { unitEvidenceError, wireSiteUnit, type SiteUnitWrite } from "./siteUnitEvidence.ts";
import { captureSiteRecords, readSiteRecords } from "../../../../packages/masterplan/src/siteArchive.ts";
import type { SiteStore } from "../../../../packages/masterplan/src/siteStore.ts";
import {
  createV6Sha256, decodeRecord, decodeRecordHeader, encodeRecordHeader, parseCanonicalJson, recordRef, sameRecordRef, V6_RECORD_HEADER_BYTES,
  V6_SITE_TYPE_MIN, V6_SITE_TYPE_MAX, type Hash, type RecordRef,
} from "../../../../packages/project-file/src/v6Records.ts";
import { fromBase64, getNativeBridge, type NativeBridge } from "../nativeBridge.ts";
import { perf } from "../perf.ts";
import { desktopRecords, getDesktopProjectRecordStore } from "./desktopAdapter.ts";
import { checkedRecord, openProjectLiveIdbDatabase, verifyWebUnitCommit } from "./idb.ts";
import {
  advanceRecordCounters, counterRequest, memberRange, projectRecordStores as s, readRow,
  recordCounters, recordTx, type RecordWork, type StoredMember, type StoredRecord,
} from "./idbPrimitives.ts";
import { isCounter, isIdentifier, MAX_PROJECT_RECORD_FRAME_BYTES, type Stage } from "./records.ts";

export const SITE_REV_CONFLICT = "SITE_REV_CONFLICT";

export class SiteRevisionConflict extends Error {
  readonly code = SITE_REV_CONFLICT;

  constructor() {
    super(SITE_REV_CONFLICT);
    this.name = "SiteRevisionConflict";
  }
}

export class SitePublicationUnconfirmed extends Error {
  constructor(cause: unknown) {
    super("无法确认总装发布结果，请载入已发布版本。", { cause });
  }
}

/** One retry budget and cancellation boundary for the entire UI action. */
export class SiteOperation {
  #retries = 0;
  #publishedRoot?: Hash;
  readonly id = perf?.nextId();
  readonly signal?: AbortSignal;
  readonly #verifyCurrent?: () => void;

  #unitCheckout?: Extract<SiteUnitWrite, { phase: "checkout" }>;
  #proposalResult?: Awaited<ReturnType<SiteProposalCommit["commit"]>>;
  #proposalSubmitted = false;
  readonly layout?: SiteProposalCommit & { eventId?: string; additions: readonly string[]; summary: Pick<SiteProposalResult, "units" | "changedFields"> };

  get unitCheckout() { return this.#unitCheckout; }

  bindUnitManifest(hash: Hash) {
    this.check();
    if (!this.#unitCheckout || this.#unitCheckout.manifestHash) unitEvidenceError();
    this.#unitCheckout = Object.freeze({ ...this.#unitCheckout, manifestHash: hash });
  }

  constructor(signal?: AbortSignal, verifyCurrent?: () => void, unitCheckout?: SiteOperation["unitCheckout"], layout?: SiteOperation["layout"]) {
    this.signal = signal;
    this.#unitCheckout = unitCheckout;
    this.#verifyCurrent = verifyCurrent;
    this.layout = layout;
  }

  get publishedRoot() { return this.#publishedRoot; }
  get proposalResult() { return this.#proposalResult; }
  get proposalSubmitted() { return this.#proposalSubmitted; }

  async commitProposal(head: Pick<Head, "id" | "siteRev" | "root">,
    grant: Omit<Extract<SiteProposalWrite, { native: unknown }>, "result" | "markSubmitted"> |
      Omit<Extract<SiteProposalWrite, { enqueue: unknown }>, "result" | "markSubmitted">) {
    const layout = this.layout!;
    this.check();
    const result = { ...layout.summary, siteId: head.id, baseRev: head.siteRev - 1,
      baseRoot: layout.baseRoot, siteRev: head.siteRev, root: head.root };
    const outcome = await layout.commit(Object.freeze({ ...grant, result, markSubmitted: () => { this.#proposalSubmitted = true; } }));
    this.#proposalResult = outcome;
    return sameWorkflowValue(checkedSiteProposalResult(outcome.saved), result) ? head.root : undefined;
  }

  confirmPublication(root: Hash) { this.#publishedRoot = root; }

  check() {
    this.signal?.throwIfAborted();
    this.#verifyCurrent?.();
  }

  retry() {
    this.check();
    if (this.#retries === 3) return false;
    this.#retries++;
    return true;
  }
}

export type SiteSummary = { id: string; name: string; siteRev: number; unitCount: number | null; updatedAt: number | null };
type SiteListing = Pick<SiteSummary, "id" | "siteRev"> & { name?: string | null; unitCount?: number | null; updatedAt?: number | null };
type Head = SiteListing & { root: Hash; creationProof?: string | null };
type StoredSite = Head & { key: string; purpose: "extension"; owner: string; count: number };
export type SiteCreation = { id: string; proof: string; opId: string; eventId?: string };
type Publication = SiteListing & { creation?: SiteCreation };
type RecordBody = { header: RecordRef; raw: Uint8Array };
type Capture = ReturnType<typeof captureSiteRecords>;
type Traffic = { records: number; bytes: number };
type ReadTraffic = Traffic & { conflicts: number };
const publishedSiteRoots = new WeakMap<SiteStore, { siteRev: number; root: Hash }>();

export function publishedSiteRoot(store: SiteStore) {
  const capture = publishedSiteRoots.get(store);
  return capture?.siteRev === store.frame.siteRev ? capture.root : undefined;
}

const siteKeyPrefix = "site:";
const siteKey = (id: string) => siteKeyPrefix + id;
const partBytes = 512 * 1024;

// Site metadata occupies the existing type-10 pool with a domain tag. Unit
// and frozen-content records keep their original v6 addresses on both backends.
const metadataTag = new TextEncoder().encode("VOXSITE1");

function storageBytes(type: number, raw: Uint8Array) {
  if (type < V6_SITE_TYPE_MIN || type > V6_SITE_TYPE_MAX) return { type, raw };
  const payload = new Uint8Array(metadataTag.length + 1 + raw.length);
  payload.set(metadataTag);
  payload[metadataTag.length] = type;
  payload.set(raw, metadataTag.length + 1);
  return { type: 10, raw: payload };
}

async function storeRecords(capture: Capture, operation: SiteOperation, traffic: Traffic,
  write: (record: RecordBody) => void | Promise<void>) {
  const seen = new Set<Hash>();
  return capture(async (type, source) => {
    operation.check();
    const { type: family, raw } = storageBytes(type, source);
    const header = recordRef(family, raw);
    if (!seen.has(header.hash)) {
      await write({ header, raw });
      seen.add(header.hash);
      traffic.records++;
      traffic.bytes += raw.byteLength;
    }
    // The Site layout describes the decoded payload. The pool addresses the tagged bytes.
    return family === type ? header : { hash: header.hash, type, rawBytes: source.length };
  });
}

async function openHead(head: Head, readRecordByHash: (hash: Hash) => Promise<RecordBody>) {
  const store = await readSiteRecords(head.root, {
    readRecordByHash,
    async readRecord(ref) {
      const { header, raw } = await readRecordByHash(ref.hash);
      if (!sameRecordRef(header, ref)) throw new Error("Site record address mismatch");
      return raw;
    },
  }, async hash => {
    const { header, raw } = await readRecordByHash(hash);
    if (header.type !== 10 || !metadataTag.every((byte, i) => byte === raw[i])) throw new Error("Invalid Site metadata");
    const payload = raw.subarray(metadataTag.length + 1);
    return { header: { hash, type: raw[metadataTag.length], rawBytes: payload.length }, raw: payload };
  });
  if (store.frame.plan.id !== head.id || store.frame.siteRev !== head.siteRev) throw new Error("Site head mismatch");
  return store;
}

export function siteDisplayName(id: string, name?: string | null) {
  return name ?? "未命名总装 · " + Array.from(id).slice(0, 12).join("");
}

function listing({ id, siteRev, name, unitCount, updatedAt }: SiteListing): SiteSummary {
  return { id, siteRev, name: siteDisplayName(id, name), unitCount: unitCount ?? null, updatedAt: updatedAt ?? null };
}

async function listWeb(db: IDBDatabase) {
  return recordTx<SiteSummary[]>(db, [s.retention], "readonly", (work, done) => {
    const rows = work.table(s.retention).getAll(IDBKeyRange.bound(siteKeyPrefix, "site;", false, true));
    work.after([rows], () => done(rows.result.map(listing)));
  });
}

async function readWeb(db: IDBDatabase, head: StoredSite, hash: Hash) {
  return recordTx<RecordBody>(db, [s.retention, s.memberships, s.records], "readonly", (work, done) => {
    const current = work.get<StoredSite>(s.retention, head.key);
    const member = work.get<StoredMember>(s.memberships, [head.owner, hash]);
    const row = work.get<StoredRecord>(s.records, hash);
    work.after([current, member, row], () => {
      if (current.result?.owner !== head.owner) throw new SiteRevisionConflict();
      const ref = member.result;
      if (!ref || ref.owner !== head.owner || ref.hash !== hash) throw new Error("Missing Site record " + hash);
      done({ header: ref, raw: checkedRecord(row.result, ref) });
    });
  });
}

type CheckoutIndex = { current: Hash };
type CheckoutFrame = { siteRev: number; units: { id: string; revision: number; project: RecordRef }[] };

function readCheckoutMetadata<T>(raw: Uint8Array, type: number) {
  if (raw[metadataTag.length] !== type || !metadataTag.every((byte, i) => raw[i] === byte)) unitEvidenceError();
  return parseCanonicalJson(raw.subarray(metadataTag.length + 1)) as T;
}

function compareCheckout(index: CheckoutIndex, before: CheckoutFrame, staged: CheckoutIndex, after: CheckoutFrame,
  proof: NonNullable<SiteOperation["unitCheckout"]>) {
  const stableIndex = ({ current, ...rest }: CheckoutIndex) => rest;
  const stableFrame = ({ siteRev, units, ...rest }: CheckoutFrame) => ({
    ...rest, units: units.map(unit => unit.id === proof.reservation.unitId ? { id: unit.id } : unit),
  });
  const old = before.units.find(unit => unit.id === proof.reservation.unitId);
  if (!old || old.revision !== proof.reservation.unitRevision || old.project.hash !== proof.reservation.originalManifestHash ||
      after.siteRev !== before.siteRev + 1 || !sameWorkflowValue(stableIndex(index), stableIndex(staged)) ||
      !sameWorkflowValue(stableFrame(before), stableFrame(after))) unitEvidenceError();
}

function checkWebCheckout(work: RecordWork, previous: StoredSite, records: readonly RecordBody[], root: Hash,
  proof: NonNullable<SiteOperation["unitCheckout"]>, publish: () => void) {
  const staged = (hash: Hash) => records.find(body => body.header.hash === hash)?.raw ?? unitEvidenceError();
  const index = readCheckoutMetadata<CheckoutIndex>(staged(root), 64);
  const next = readCheckoutMetadata<CheckoutFrame>(staged(index.current), 66);
  if (next.units.find(unit => unit.id === proof.reservation.unitId)?.project.hash !== proof.manifestHash) unitEvidenceError();
  const read = <T>(hash: Hash, kind: number, use: (value: T) => void) => {
    const membership = work.get<StoredMember>(s.memberships, [previous.owner, hash]);
    const raw = work.get<StoredRecord>(s.records, hash);
    work.after([membership, raw], () => {
      const ref = membership.result;
      if (!ref || ref.type !== 10 || ref.hash !== hash) unitEvidenceError();
      use(readCheckoutMetadata<T>(checkedRecord(raw.result, ref), kind));
    });
  };
  read<CheckoutIndex>(previous.root, 64, old => read<CheckoutFrame>(old.current, 66, before => {
    compareCheckout(old, before, index, next, proof);
    publish();
  }));
}

async function saveWeb(db: IDBDatabase, { creation, ...next }: Publication, expectedSiteRev: number | null, capture: Capture,
  inactive: string[], operation: SiteOperation, traffic: Traffic) {
  const records: RecordBody[] = [];
  const root = await storeRecords(capture, operation, traffic, body => { records.push(body); });
  const owner = crypto.randomUUID(), key = siteKey(next.id);
  operation.check();
  const head = { ...next, root, key, owner, creation };
  if (operation.layout) return operation.commitProposal(head, {
    verifyCurrent: () => operation.check(),
    enqueue(work, done) {
      const current = work.get<StoredSite>(s.retention, key);
      const slots = inactive.map(id => work.get<{ archiveKey: number }>(s.sides, ["workflowRuns", id]));
      const projects = operation.layout!.additions.map(id => work.get<unknown>(s.heads, id));
      work.after([current, ...slots, ...projects], () => {
        if (slots.some(slot => slot.result && slot.result.archiveKey !== 1)) {
          throw editError("workflow_active", "Archive the affected workflow before changing the Site layout.");
        }
        if (projects.some(project => project.result)) throw editError("invalid_arguments", "A new Unit cannot refer to an existing local project.");
        const previous = current.result;
        if (previous?.siteRev !== expectedSiteRev || previous?.root !== operation.layout!.baseRoot) throw new SiteRevisionConflict();
        publishWebSite(work, previous, records, operation, head, done);
      });
    },
  });
  const proof = operation.unitCheckout;
  const stores = [s.retention, s.memberships, s.records, s.counters, s.sides, ...(proof ? [s.heads, s.indexes] : [])];
  await recordTx<void>(db, stores, "readwrite", (work, done) => {
    const beforeWrite = () => {
      const current = work.get<StoredSite>(s.retention, key);
      const counters = counterRequest(work);
      const slots = inactive.map(id => work.get<{ archiveKey: number }>(s.sides, ["workflowRuns", id]));
      work.after([current, counters, ...slots], () => {
        if (slots.some(slot => slot.result && slot.result.archiveKey !== 1)) throw new Error("单元有活动工作流，请先归档再拆合。");
        const previous = current.result;
        if ((previous?.siteRev ?? null) !== expectedSiteRev) throw new SiteRevisionConflict();
        const publish = () => publishWebSite(work, previous, records, operation, head, () => {
          advanceRecordCounters(work, recordCounters(counters.result), { roots: true });
          done();
        });
        if (proof && previous) checkWebCheckout(work, previous, records, root, proof, publish);
        else publish();
      });
    };
    if (proof) verifyWebUnitCommit(work, proof, beforeWrite);
    else beforeWrite();
  });
  return root;
}

function publishWebSite(work: RecordWork, previous: StoredSite | undefined,
  records: RecordBody[], operation: SiteOperation, head: Omit<StoredSite, "purpose" | "count"> & { creation?: SiteCreation }, done: () => void) {
  const { creation, owner, ...next } = head;
  const existing = records.map(({ header }) => work.get<StoredRecord>(s.records, header.hash));
  work.after(existing, () => {
    operation.check();
    for (const [i, { header, raw }] of records.entries()) {
      const observed = existing[i].result;
      if (observed) checkedRecord(observed, header);
      else work.table(s.records).add({ ...header, raw, insertId: owner } satisfies StoredRecord);
      work.table(s.memberships).add({ ...header, owner } satisfies StoredMember);
    }
    if (previous) work.table(s.memberships).delete(memberRange(previous.owner));
    const creationProof = previous?.creationProof ?? creation?.proof;
    work.table(s.retention).put({ ...next, owner, count: records.length, purpose: "extension",
      updatedAt: Date.now(), ...(creationProof !== undefined && { creationProof }) } satisfies StoredSite);
    done();
  });
}

function callDesktop<T>(bridge: NativeBridge, action: string, args: Record<string, unknown> = {}) {
  return desktopRecords<T>(bridge, { op: "site", action, ...args }).catch((error: unknown) => {
    if (error === SITE_REV_CONFLICT) throw new SiteRevisionConflict();
    throw error;
  });
}

async function listDesktop(bridge: NativeBridge, operation: SiteOperation) {
  const sites: SiteSummary[] = [];
  let after: string | null = null;
  for (;;) {
    operation.check();
    const page: SiteListing[] = await callDesktop(bridge, "list", { after });
    operation.check();
    if (!page.length) return sites;
    sites.push(...page.map(listing));
    after = page.at(-1)!.id;
  }
}

async function readDesktop(bridge: NativeBridge, { id, siteRev }: Head, hash: Hash, operation: SiteOperation) {
  let frame: Uint8Array | undefined;
  let offset = 0;
  do {
    operation.check();
    const { total, data } = await callDesktop<{ total: number; data: string }>(bridge, "read", { id, siteRev, hash, offset });
    if (!isCounter(total, V6_RECORD_HEADER_BYTES, MAX_PROJECT_RECORD_FRAME_BYTES) ||
        (frame && total !== frame.length) || typeof data !== "string" || data.length > 4 * Math.ceil(partBytes / 3)) {
      throw new Error("Invalid Desktop Site record part");
    }
    const bytes = fromBase64(data);
    if (bytes.length !== Math.min(partBytes, total - offset)) throw new Error("Incomplete Desktop Site record part");
    frame ??= new Uint8Array(total);
    frame.set(bytes, offset);
    offset += bytes.length;
  } while (offset < frame.length);
  const header = decodeRecordHeader(frame.subarray(0, V6_RECORD_HEADER_BYTES));
  if (header.hash !== hash) throw new Error("Desktop Site record address mismatch");
  return { header, raw: decodeRecord(header, frame.subarray(V6_RECORD_HEADER_BYTES)) };
}

async function publishDesktop(bridge: NativeBridge, next: Pick<Head, "id" | "siteRev" | "root">, expectedSiteRev: number | null,
  lease: Stage, inactive: string[], creation?: SiteCreation, checkout?: SiteOperation["unitCheckout"], stageDigest?: Hash) {
  try {
    const reply = await callDesktop<unknown>(bridge, "publish", {
      update: { ...next, expectedSiteRev, lease, inactive, ...(creation && { creation }),
        ...(checkout && { siteUnit: { ...wireSiteUnit(checkout), stageDigest } }) },
    });
    if (reply !== null) throw new Error("Invalid Desktop Site publication acknowledgement");
  } catch (error) {
    // The native command returns string denials. A lost transport reply must be checked
    // using the submitted head, even after the initiating UI has been cancelled.
    if (typeof error === "string" || error instanceof SiteRevisionConflict) throw error;
    const head = await callDesktop<Head | null>(bridge, "head", { id: next.id }).catch(cause => {
      throw new SitePublicationUnconfirmed(new AggregateError([error, cause]));
    });
    if (head?.id === next.id && head.siteRev === next.siteRev && head.root === next.root &&
        (!creation || head.creationProof === creation.proof)) return;
    if (head && (head.id !== next.id || head.siteRev > next.siteRev)) throw new SitePublicationUnconfirmed(error);
    if (head && head.siteRev !== expectedSiteRev) throw new SiteRevisionConflict();
    throw error;
  }
}

function checkoutStageDigest(records: ReadonlySet<Hash>) {
  const hash = createV6Sha256();
  const encoder = new TextEncoder();
  for (const id of [...records].sort()) hash.update(encoder.encode(id));
  return hash.digestHex();
}

async function saveDesktop(bridge: NativeBridge, { id, siteRev, creation }: Publication, expectedSiteRev: number | null, capture: Capture,
  inactive: string[], operation: SiteOperation, traffic: Traffic) {
  const store = getDesktopProjectRecordStore();
  if (!store) throw new Error("Desktop project record route is unavailable");
  const scope = crypto.randomUUID();
  operation.check();
  const lease = await store.beginStage(scope, scope, Date.now() + 15 * 60_000);
  try {
    const members = (operation.unitCheckout || operation.layout) && new Set<Hash>();
    const root = await storeRecords(capture, operation, traffic, async ({ header, raw }) => {
      members?.add(header.hash);
      const frame = new Uint8Array(V6_RECORD_HEADER_BYTES + raw.length);
      frame.set(encodeRecordHeader({ ...header, codec: 0, storedBytes: raw.length }));
      frame.set(raw, V6_RECORD_HEADER_BYTES);
      await store.stage(lease, [frame], operation.signal);
    });
    operation.check();
    if (operation.layout) {
      const { baseRoot, eventId } = operation.layout;
      if (!eventId) throw editError("stale_guards", "The native layout event is missing or expired.");
      return await operation.commitProposal({ id, siteRev, root }, {
        verifyCurrent: () => operation.check(),
        native: { eventId, baseRoot, opId: operation.layout.opId, stageDigest: checkoutStageDigest(members!),
          update: { id, siteRev, root, expectedSiteRev: expectedSiteRev!, lease, inactive } },
      });
    }
    await publishDesktop(bridge, { id, siteRev, root }, expectedSiteRev, lease, inactive, creation, operation.unitCheckout,
      members && checkoutStageDigest(members));
    return root;
  } catch (error) {
    if (operation.layout) throw error;
    try { await store.cancelStage(lease); }
    catch (cause) {
      const errors = new AggregateError([error, cause], String(error) + " · Site stage cleanup: " + String(cause));
      if (!(error instanceof SitePublicationUnconfirmed)) throw errors;
      throw new SitePublicationUnconfirmed(errors);
    }
    throw error;
  } finally {
    if (operation.layout) await store.cancelStage(lease).catch(() => {});
  }
}

export async function listSites(operation = new SiteOperation()): Promise<SiteSummary[]> {
  operation.check();
  const bridge = getNativeBridge();
  if (bridge) return listDesktop(bridge, operation);
  const db = await openProjectLiveIdbDatabase();
  operation.check();
  const sites = await listWeb(db);
  operation.check();
  return sites;
}

async function readRawSiteHead(id: string, operation: SiteOperation) {
  if (!isIdentifier(id)) throw new Error("Invalid Site ID");
  operation.check();
  const bridge = getNativeBridge();
  const head = bridge ? await callDesktop<Head | null>(bridge, "head", { id })
    : await readRow<StoredSite>(await openProjectLiveIdbDatabase(), s.retention, siteKey(id));
  operation.check();
  if (head && head.id !== id) throw new Error("Site head mismatch");
  return head;
}

export async function readSiteUnitHead(id: string, operation: SiteOperation) {
  return readRawSiteHead(id, operation);
}

export async function readSiteHead(id: string, operation = new SiteOperation()): Promise<SiteSummary | null> {
  const head = await readRawSiteHead(id, operation);
  return head ? listing(head) : null;
}

export async function readSiteCreation(id: string, proof: string, operation: SiteOperation): Promise<SiteSummary | null> {
  const head = await readRawSiteHead(id, operation);
  if (!head) return null;
  if (head.creationProof !== proof) throw new Error("Site creation proof does not match");
  return listing(head);
}

export async function loadSite(id: string, operation = new SiteOperation()): Promise<SiteStore> {
  if (!isIdentifier(id)) throw new Error("Invalid Site ID");
  const started = performance.now(), traffic = { records: 0, bytes: 0, conflicts: 0 };
  try {
    return await loadFrame(id, operation, traffic);
  } finally {
    perf?.mark("site.load", { id, operationId: operation.id, duration: performance.now() - started, ...traffic });
  }
}

async function loadFrame(id: string, operation: SiteOperation, traffic: ReadTraffic) {
  operation.check();
  const bridge = getNativeBridge();
  const db = bridge ? undefined : await openProjectLiveIdbDatabase();
  let invalidated: SiteRevisionConflict | undefined, revision = -1;
  while (!invalidated || operation.retry()) {
    operation.check();
    const head = bridge ? await callDesktop<Head | null>(bridge, "head", { id })
      : await readRow<StoredSite>(db!, s.retention, siteKey(id));
    operation.check();
    if (invalidated && (!head || head.siteRev <= revision)) throw invalidated;
    if (!head) throw new Error("Unknown Site " + id);
    try {
      const opened = await openHead(head, async hash => {
        operation.check();
        const record = bridge ? await readDesktop(bridge, head, hash, operation)
          : await readWeb(db!, head as StoredSite, hash);
        traffic.records++;
        traffic.bytes += record.raw.byteLength;
        return record;
      });
      operation.check();
      publishedSiteRoots.set(opened, { siteRev: head.siteRev, root: head.root });
      return opened;
    } catch (error) {
      if (!(error instanceof SiteRevisionConflict)) throw error;
      traffic.conflicts++;
      invalidated = error;
      revision = head.siteRev;
    }
  }
  throw invalidated;
}

/** Compare and swap the latest Site head. Retry by loading it and reapplying the original Unit binding. */
export async function saveSite(store: SiteStore, expectedSiteRev: number | null, inactiveProjects: readonly string[] = [],
  operation = new SiteOperation(), creation?: SiteCreation): Promise<void> {
  operation.check();
  const inactive = [...new Set(inactiveProjects)];
  const { plan: { id, units }, siteRev, name } = store.frame;
  if (!isIdentifier(id) || inactive.some(key => !isIdentifier(key)) || !isCounter(siteRev) ||
      (expectedSiteRev !== null && (!isCounter(expectedSiteRev) || siteRev <= expectedSiteRev))) {
    throw new Error("Invalid Site persistence head");
  }
  if (creation && (creation.id !== id || expectedSiteRev !== null || siteRev !== 0 || !name || units.length ||
      !/^[0-9a-f]{64}$/.test(creation.proof))) throw new Error("Invalid Site creation proof");
  const proof = operation.unitCheckout;
  if (operation.layout && (creation || proof || expectedSiteRev === null || siteRev !== expectedSiteRev + 1)) {
    throw new Error("Invalid Site layout publication");
  }
  if (proof) {
    const selected = proof.reservation;
    const unit = store.frame.heads[selected.unitId];
    if (creation || inactive.length || proof.action !== "site.focus_unit" || !selected.importOpId ||
        selected.siteId !== id || selected.siteRev !== expectedSiteRev || siteRev !== selected.siteRev + 1 ||
        !unit || unit.project.manifestRef.hash !== proof.manifestHash || unit.revision !== selected.unitRevision + 1 || unit.project.manifest.sourceProjectId !== selected.targetId ||
        unit.project.manifest.sourceRevision !== proof.target.generation || unit.project.manifest.currentRoot.hash !== selected.originalRoot) {
      throw new Error("Invalid Unit checkout proof");
    }
  }
  const head = { id, siteRev, ...(name !== undefined && { name }), unitCount: units.length, creation };
  const capture = captureSiteRecords(store, { signal: operation.signal });
  const bridge = getNativeBridge();
  const started = performance.now(), traffic = { records: 0, bytes: 0 };
  let conflicts = 0;
  try {
    const root = bridge ? await saveDesktop(bridge, head, expectedSiteRev, capture, inactive, operation, traffic)
      : await saveWeb(await openProjectLiveIdbDatabase(), head, expectedSiteRev, capture, inactive, operation, traffic);
    if (root) {
      publishedSiteRoots.set(store, { siteRev, root });
      operation.confirmPublication(root);
    }
  } catch (error) {
    conflicts = Number(error instanceof SiteRevisionConflict);
    throw error;
  } finally {
    perf?.mark("site.save", { id, siteRev, operationId: operation.id, conflicts, duration: performance.now() - started, ...traffic });
  }
}
