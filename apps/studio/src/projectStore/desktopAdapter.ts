import type { SiteUnitStage } from "./siteUnitEvidence.ts";
import type { SiteProposalProof } from "./siteProposal.ts";
import { byteView, compareBytes, sameRecordRef, V6_RECORD_HEADER_BYTES, type Hash, type RecordRef } from "../../../../packages/project-file/src/v6Records.ts";
import { V6_SIDE_DATA_TYPE } from "../../../../packages/project-file/src/v6SideRecords.ts";
import { fromBase64, getNativeBridge, toBase64, type NativeBridge } from "../nativeBridge.ts";
import type { ProjectCreationKey } from "../projectPersistenceProtocol.ts";
import type { ProjectSummary } from "../storage.ts";
import type { ProjectRecordDraftCopySourceProof } from "./edits.ts";
import type { ProjectLiveScope } from "./scope.ts";
import {
  assertProjectHead, assertProjectSeal, assertProjectStage, checkedRecordRef as readRef, decodeProjectCommitReceipt,
  decodeProjectRecordParts, encodeProjectCommit, encodeProjectCommitReceipt, encodeProjectRecordParts,
  hasFields as fields, isCounter as counter, isExpected, isHash, isIdentifier as identifier, isStoreSummary,
  MAX_PROJECT_RECORD_FRAME_BYTES, plainArray, projectHeadToken,
  type Commit, type Expected, type ProjectCommitReceipt, type ProjectCommitResult, type ProjectCreationReceipt,
  type ProjectHead, type ProjectRecordBaseRecipeKey, type ProjectRecordStore, type ProjectRecordStoreExtension,
  type ProjectRecovery, type Stage, type VerifiedProjectRecord,
} from "./records.ts";
import { matchesProjectRecordReply, type WithReaderPin } from "./commit.ts";

export type DesktopCommitSource = Readonly<{
  draftSource?: ProjectRecordDraftCopySourceProof["source"];
  siteUnit?: SiteUnitStage;
  siteProposal?: SiteProposalProof;
  snapshotSource?: { capture: string } | {
    capture: string; sourceRevision: number; mode: "full" | "current"; flattenedRecipes: readonly ProjectRecordBaseRecipeKey[];
    site?: { id: string; manifest: string };
  };
}>;

export function desktopRecords<T>(bridge: NativeBridge, request: { op: string } & Record<string, unknown>): Promise<T> {
  const args = { request: { ...request, version: 3 } };
  checkMessage(args);
  return bridge.invoke<T>("library_records", args);
}

const maxMessageBytes = 1024 ** 2;
const partBytes = 512 * 1024;
const maxBase64Length = 4 * Math.ceil(partBytes / 3);
const framePrefixBytes = 4;
const stagePageSize = 256;
const bridgeEncoder = new TextEncoder();
const decoder = new TextDecoder();
type BridgePosition = Readonly<{ transferId: string; seq: number; total: number | null; offset: number }>;
type ReadAddress = Readonly<{ op: "readPart"; ref: RecordRef } | { op: "readWorkflowPart"; hash: Hash }>;
export type DesktopProjectListing = Readonly<{ authority: "v2" | "v3"; summary: ProjectSummary }>;

type RecordsRequest =
  | { op: "listHeads"; after: string | null }
  | { op: "readHead"; projectId: string }
  | { op: "pin"; projectId: string; expected: Expected }
  | { op: "renewPin" | "release"; pin: string }
  | { op: "renewPin"; pin: string; successor: { projectId: string; expected: Expected; refsDigest: Hash } }
  | { op: "beginStage"; projectId: string; opId: string; expiresAt: number }
  | { op: "renewStage"; lease: Stage; expiresAt: number }
  | { op: "cancelStage"; lease: Stage }
  | { op: "seal"; lease: Stage; delta: Hash }
  | { op: "stageRefs"; lease: Stage; after: Hash | null }
  | { op: "collect"; maxRecords: number }
  | { op: "receipt"; projectId: string; opId: string }
  | { op: "creationReceipt"; key: Readonly<ProjectCreationKey> }
  | { op: "recover"; control: string; retainSuccessor?: true }
  | ({ op: "stagePart"; lease: Stage; data: string; total: number } & BridgePosition)
  | (ReadAddress & BridgePosition & { pin: string })
  | { op: "cancelTransfer"; transferId: string };

function invalidBridge(field: string): never {
  throw new TypeError(`Invalid desktop project record ${field}`);
}

function identity(value: unknown): asserts value is string {
  if (!identifier(value)) invalidBridge("identity");
}

function checkHash(value: unknown): asserts value is Hash {
  if (!isHash(value)) invalidBridge("hash");
}

function checkSummary(value: unknown): asserts value is ProjectSummary {
  if (!fields(value, ["id", "generation", "title", "size", "updated"],
    ["blockRevision", "expandable", "sourceFormat", "origin", "archived", "workflowMode"])) invalidBridge("listing summary");
  const { id, generation, blockRevision, ...summary } = value;
  identity(id);
  if (!counter(generation, 1) || Object.hasOwn(value, "blockRevision") && !counter(blockRevision) ||
      !isStoreSummary(summary)) invalidBridge("listing summary");
}

function listingRows(value: unknown, after: string | null): DesktopProjectListing[] {
  if (!plainArray(value)) invalidBridge("listing rows");
  let previous = after === null ? undefined : bridgeEncoder.encode(after);
  return value.map(row => {
    if (!fields(row, ["authority", "summary"]) || (row.authority !== "v2" && row.authority !== "v3")) invalidBridge("listing entry");
    checkSummary(row.summary);
    const id = bridgeEncoder.encode(row.summary.id);
    if (previous && compareBytes(previous, id) >= 0) invalidBridge("listing order");
    previous = id;
    return { authority: row.authority, summary: structuredClone(row.summary) };
  });
}

function listingPage(value: unknown, after: string | null) {
  if (!fields(value, ["entries", "next"])) invalidBridge("listing page");
  const entries = listingRows(value.entries, after);
  const { next } = value;
  if (next !== null) {
    identity(next);
    if (next !== entries.at(-1)?.summary.id) invalidBridge("listing cursor");
  }
  return { entries, next };
}

function checkCreationKey(value: unknown): asserts value is ProjectCreationKey {
  if (!fields(value, ["opId", "requestDigest"]) || typeof value.opId !== "string" || !value.opId ||
      value.opId.length > 128 || /[^A-Za-z0-9._:-]/u.test(value.opId)) invalidBridge("creation key");
  checkHash(value.requestDigest);
}

function stageSnapshot(lease: Stage): Stage {
  assertProjectStage(lease);
  return Object.freeze({ ...lease });
}

function boundStage(value: unknown, projectId: string, opId: string, expiresAt: number, stageId?: string): Stage {
  assertProjectStage(value);
  if (value.projectId !== projectId || value.opId !== opId || value.expiresAt !== expiresAt ||
      (stageId !== undefined && value.stageId !== stageId)) invalidBridge("stage binding");
  return Object.freeze({ ...value });
}

function checkMessage(value: unknown) {
  const json = JSON.stringify(value);
  if (json === undefined || json.length > maxMessageBytes || bridgeEncoder.encode(json).length > maxMessageBytes) {
    invalidBridge("IPC message size");
  }
}

function receipt(value: unknown): ProjectCommitReceipt {
  return decodeProjectCommitReceipt(encodeProjectCommitReceipt(value as ProjectCommitReceipt));
}

function boundReceipt(value: unknown, input: Commit): ProjectCommitReceipt {
  const saved = receipt(value);
  if (!matchesProjectRecordReply(input, saved)) invalidBridge("receipt binding");
  return saved;
}

function snapshotControl(input: Commit) {
  const control = decoder.decode(encodeProjectCommit(input));
  // Bind replies to the validated bytes actually sent, even if the caller changes its input during IPC.
  return { control, sent: JSON.parse(control) as Commit };
}

function commitResult(value: unknown, input: Commit): ProjectCommitResult {
  if (fields(value, ["status", "receipt"]) && (value.status === "committed" || value.status === "replayed")) {
    return { status: value.status, receipt: boundReceipt(value.receipt, input) };
  }
  if (fields(value, ["status", "current"]) && value.status === "conflict") {
    if (value.current !== null && !isExpected(value.current)) invalidBridge("expected head");
    return { status: "conflict", current: value.current };
  }
  if (fields(value, ["status", "message"]) && value.status === "invalid" && typeof value.message === "string") {
    return { status: "invalid", message: value.message };
  }
  if (fields(value, ["status"]) && value.status === "opIdReused") return { status: "opIdReused" };
  return invalidBridge("commit result");
}

function recoveryResult(value: unknown, input: Commit): ProjectRecovery {
  if (fields(value, ["status", "receipt"]) && value.status === "confirmed") {
    return { status: "confirmed", receipt: boundReceipt(value.receipt, input) };
  }
  if (fields(value, ["status"])) {
    const { status } = value;
    if (status === "superseded" || status === "uncommitted" || status === "opIdReused" || status === "unknown") return { status };
  }
  return invalidBridge("recovery result");
}

function splitSuccessorReply(value: unknown, retain: boolean) {
  const record = value as Record<string, unknown> | null;
  if (!record || typeof record !== "object") return { reply: value };
  const accepted = record.status === "committed" || record.status === "replayed" || record.status === "confirmed";
  if (!Object.hasOwn(record, "readerPin")) {
    if (retain && accepted) invalidBridge("missing successor pin");
    return { reply: value };
  }
  const { readerPin, ...reply } = record;
  if (!retain || !accepted || !fields(record, ["status", "receipt", "readerPin"]) ||
      typeof readerPin !== "string" || !/^[a-f0-9]{64}$/u.test(readerPin)) invalidBridge("successor pin result");
  return { reply, readerPin };
}

function stageRefPage(value: unknown, after: Hash | null) {
  if (!fields(value, ["refs", "done"]) || !plainArray(value.refs, stagePageSize) ||
      typeof value.done !== "boolean" || (!value.done && value.refs.length === 0)) invalidBridge("stage reference page");
  const refs: RecordRef[] = [];
  for (const row of value.refs) {
    const ref = readRef(row);
    if (after !== null && ref.hash <= after) invalidBridge("stage reference order");
    after = ref.hash;
    refs.push(ref);
  }
  return { refs, done: value.done, after };
}

const ackKeys = ["transferId", "seq", "total", "offset", "nextOffset"];

function checkAck(value: Record<string, unknown>, position: BridgePosition, total: number, length: number) {
  if (value.transferId !== position.transferId || value.seq !== position.seq || value.total !== total ||
      value.offset !== position.offset || Object.is(value.seq, -0) || Object.is(value.offset, -0) ||
      value.nextOffset !== position.offset + length || value.nextOffset > total) invalidBridge("part acknowledgement");
}

function readPart(value: unknown, position: BridgePosition) {
  if (!fields(value, [...ackKeys, "data"]) || !counter(value.total, V6_RECORD_HEADER_BYTES + framePrefixBytes) ||
      value.total > MAX_PROJECT_RECORD_FRAME_BYTES + framePrefixBytes || (position.total !== null && value.total !== position.total) ||
      typeof value.data !== "string" || !value.data.length || value.data.length > maxBase64Length) invalidBridge("read part");
  const bytes = fromBase64(value.data);
  if (!bytes.length || bytes.length > partBytes || toBase64(bytes) !== value.data) invalidBridge("read part base64");
  checkAck(value, position, value.total, bytes.length);
  return { bytes, total: value.total };
}

class DesktopProjectRecordStore implements ProjectRecordStore, ProjectRecordStoreExtension {
  readonly #bridge: NativeBridge;
  readonly #invoke: NativeBridge["invoke"];
  #closed = false;

  constructor(bridge: NativeBridge) {
    this.#bridge = bridge;
    this.#invoke = bridge.invoke;
  }

  isCurrent() {
    const bridge = getNativeBridge();
    this.#closed ||= bridge !== this.#bridge || bridge.invoke !== this.#invoke;
    return !this.#closed;
  }

  #checkCurrent(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!this.isCurrent()) throw new Error("Desktop project record session closed");
  }

  async #call(command: string, args: Record<string, unknown>, signal?: AbortSignal, retryPart = false) {
    this.#checkCurrent(signal);
    checkMessage(args);
    let value: unknown;
    try {
      value = await this.#invoke.call(this.#bridge, command, args);
    } catch (error) {
      // Native command denials reject with a string. A JS transport failure can lose an acknowledgement.
      if (!retryPart || !(error instanceof Error)) throw error;
      this.#checkCurrent(signal);
      value = await this.#invoke.call(this.#bridge, command, args);
    }
    this.#checkCurrent(signal);
    checkMessage(value);
    return value;
  }

  #records(request: RecordsRequest, signal?: AbortSignal) {
    const message = Object.freeze({ version: 3, ...request });
    const retryPart = request.op === "stagePart" || request.op === "readPart" || request.op === "readWorkflowPart";
    return this.#call("library_records", Object.freeze({ request: message }), signal, retryPart);
  }

  async #void(request: RecordsRequest, signal?: AbortSignal) {
    if (await this.#records(request, signal) !== null) invalidBridge("empty result");
  }

  async #transfer<T>(run: (transferId: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.#checkCurrent(signal);
    const transferId = crypto.randomUUID();
    try {
      return await run(transferId);
    } catch (error) {
      // Drain the outstanding part before cancellation so a late first part cannot recreate the transfer.
      await this.#void({ op: "cancelTransfer", transferId }).catch(() => {});
      throw error;
    }
  }

  async readHead(projectId: string, signal?: AbortSignal) {
    identity(projectId);
    const head = await this.#records({ op: "readHead", projectId }, signal);
    if (head === null) return null;
    assertProjectHead(head);
    if (head.id !== projectId) invalidBridge("head binding");
    return head;
  }

  async listHeads(signal?: AbortSignal): Promise<DesktopProjectListing[]> {
    const entries: DesktopProjectListing[] = [];
    for await (const entry of this.#listHeads(signal)) entries.push(entry);
    this.#checkCurrent(signal);
    return entries;
  }

  async listedAuthority(projectId: string, signal?: AbortSignal): Promise<DesktopProjectListing["authority"] | null> {
    identity(projectId);
    const sought = bridgeEncoder.encode(projectId);
    for await (const { summary, authority } of this.#listHeads(signal)) {
      this.#checkCurrent(signal);
      const order = compareBytes(bridgeEncoder.encode(summary.id), sought);
      if (order === 0) return authority;
      if (order > 0) break;
    }
    this.#checkCurrent(signal);
    return null;
  }

  async *#listHeads(signal?: AbortSignal): AsyncGenerator<DesktopProjectListing> {
    let after: string | null = null;
    do {
      const page = listingPage(await this.#records({ op: "listHeads", after }, signal), after);
      for (const entry of page.entries) {
        this.#checkCurrent(signal);
        yield entry;
      }
      after = page.next;
    } while (after !== null);
  }

  async pin(expected: Expected, projectId: string) {
    identity(projectId);
    if (!isExpected(expected)) invalidBridge("expected head");
    const pin = await this.#records({ op: "pin", projectId, expected: Object.freeze({ ...expected }) });
    identity(pin);
    return pin;
  }

  async renewPin(pin: string) {
    identity(pin);
    await this.#void({ op: "renewPin", pin });
  }

  async checkSuccessorPin(head: ProjectHead, pin: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.#void({ op: "renewPin", pin, successor: {
      projectId: head.id, expected: projectHeadToken(head), refsDigest: head.refsDigest,
    } }, signal);
  }

  async release(pin: string) {
    identity(pin);
    await this.#void({ op: "release", pin });
  }

  async beginStage(projectId: string, opId: string, expiresAt: number) {
    identity(projectId);
    identity(opId);
    if (!counter(expiresAt, 1)) invalidBridge("stage expiry");
    return boundStage(await this.#records({ op: "beginStage", projectId, opId, expiresAt }), projectId, opId, expiresAt);
  }

  async renewStage(lease: Stage, expiresAt: number) {
    lease = stageSnapshot(lease);
    if (!counter(expiresAt, 1) || expiresAt <= lease.expiresAt) invalidBridge("stage renewal");
    const renewed = await this.#records({ op: "renewStage", lease, expiresAt });
    return boundStage(renewed, lease.projectId, lease.opId, expiresAt, lease.stageId);
  }

  async cancelStage(lease: Stage) { await this.#void({ op: "cancelStage", lease: stageSnapshot(lease) }); }

  async #stageFrame(lease: Stage, frame: Uint8Array, signal?: AbortSignal) {
    this.#checkCurrent(signal);
    if (!(frame instanceof Uint8Array)) invalidBridge("stage frame");
    const total = frame.byteLength + framePrefixBytes;
    const parts = encodeProjectRecordParts([frame], partBytes);
    const first = await parts.next(); // Validate and snapshot the frame before issuing a native request.
    if (first.done) invalidBridge("stage frame");
    await this.#transfer(async transferId => {
      let seq = 0;
      let offset = 0;
      const send = async (part: Uint8Array) => {
        const position = { transferId, seq, total, offset };
        const ack = await this.#records({ op: "stagePart", lease, ...position, data: toBase64(part) }, signal);
        if (!fields(ack, ackKeys)) invalidBridge("stage acknowledgement");
        checkAck(ack, position, total, part.length);
        offset += part.length;
        seq++;
      };
      await send(first.value);
      for await (const part of parts) await send(part);
    }, signal);
  }

  async stage(lease: Stage, records: readonly Uint8Array[], signal?: AbortSignal) {
    this.#checkCurrent(signal);
    const snapshot = stageSnapshot(lease);
    for (const frame of records) await this.#stageFrame(snapshot, frame, signal);
  }

  async seal(lease: Stage, delta: Hash) {
    lease = stageSnapshot(lease);
    checkHash(delta);
    const seal = await this.#records({ op: "seal", lease, delta });
    assertProjectSeal(seal);
    if (seal.stageId !== lease.stageId || seal.delta !== delta) invalidBridge("seal binding");
    return seal;
  }

  readonly readStageRefs = (lease: Stage, signal?: AbortSignal): AsyncIterable<RecordRef> =>
    this.#readStageRefs(stageSnapshot(lease), signal);

  async *#readStageRefs(lease: Stage, signal?: AbortSignal) {
    let after: Hash | null = null;
    for (;;) {
      const reply = await this.#records({ op: "stageRefs", lease, after }, signal);
      const page = stageRefPage(reply, after);
      for (const ref of page.refs) {
        this.#checkCurrent(signal);
        yield ref;
      }
      if (page.done) return;
      after = page.after;
    }
  }

  async *#readParts(address: ReadAddress, pin: string, transferId: string, signal?: AbortSignal) {
    const prefix = new Uint8Array(framePrefixBytes);
    let seq = 0;
    let total: number | null = null;
    let offset = 0;
    do {
      const position = { transferId, seq, total, offset };
      const part = readPart(await this.#records({ ...address, pin, ...position }, signal), position);
      total = part.total;
      if (offset < prefix.length) {
        prefix.set(part.bytes.subarray(0, prefix.length - offset), offset);
        if (offset + part.bytes.length >= prefix.length && byteView(prefix).getUint32(0, true) !== total - prefix.length) {
          invalidBridge("read frame span");
        }
      }
      offset += part.bytes.length;
      seq++;
      yield part.bytes;
    } while (offset < total);
  }

  async #readFrame(address: ReadAddress, pin: string, signal?: AbortSignal) {
    return this.#transfer(async transferId => {
      let record: VerifiedProjectRecord | undefined;
      for await (const { ref, raw } of decodeProjectRecordParts(this.#readParts(address, pin, transferId, signal))) {
        if (record) invalidBridge("read transfer frame count");
        record = { ref, raw };
      }
      this.#checkCurrent(signal);
      if (!record) invalidBridge("missing read frame");
      const { ref, raw } = record;
      if (address.op === "readPart") {
        if (!sameRecordRef(ref, address.ref)) invalidBridge("read reference binding");
      } else if (ref.hash !== address.hash || ref.type !== V6_SIDE_DATA_TYPE) invalidBridge("workflow reference binding");
      return { ref, raw };
    }, signal);
  }

  async getRecords(refs: readonly RecordRef[], pin: string, signal?: AbortSignal) {
    this.#checkCurrent(signal);
    identity(pin);
    const result: Uint8Array[] = [];
    for (const ref of Array.from(refs, ref => readRef(ref))) result.push((await this.#readFrame({ op: "readPart", ref }, pin, signal)).raw);
    return result;
  }

  async getWorkflowRecord(hash: Hash, pin: string, signal?: AbortSignal): ReturnType<ProjectRecordStoreExtension["getWorkflowRecord"]> {
    checkHash(hash);
    identity(pin);
    const { ref, raw } = await this.#readFrame({ op: "readWorkflowPart", hash }, pin, signal);
    return { header: { ...ref, type: V6_SIDE_DATA_TYPE }, raw };
  }

  async collect(maxRecords: number) {
    if (!counter(maxRecords)) invalidBridge("collection limit");
    const removed = await this.#records({ op: "collect", maxRecords });
    if (!counter(removed) || removed > maxRecords) invalidBridge("collection count");
    return removed;
  }

  async receipt(projectId: string, opId: string, signal?: AbortSignal) {
    identity(projectId);
    identity(opId);
    const value = await this.#records({ op: "receipt", projectId, opId }, signal);
    if (value === null) return null;
    const saved = receipt(value);
    if (saved.projectId !== projectId || saved.opId !== opId) invalidBridge("receipt binding");
    return saved;
  }

  async creationReceipt(key: Readonly<ProjectCreationKey>, signal?: AbortSignal): Promise<ProjectCreationReceipt | Readonly<{ status: "opIdReused" }> | null> {
    checkCreationKey(key);
    key = Object.freeze({ ...key });
    const value = await this.#records({ op: "creationReceipt", key }, signal);
    if (value === null) return null;
    if (fields(value, ["status"]) && value.status === "opIdReused") return { status: "opIdReused" };
    if (!fields(value, ["opId", "requestDigest", "receipt"]) || value.opId !== key.opId ||
        value.requestDigest !== key.requestDigest) invalidBridge("creation receipt binding");
    const saved = receipt(value.receipt);
    if (saved.before !== null || saved.after?.generation !== 1 || saved.replayGuard !== null ||
        saved.createdProjectId !== undefined) invalidBridge("creation receipt effect");
    return { ...key, receipt: saved };
  }

  async commit(input: Commit, retain?: true, source?: DesktopCommitSource) {
    const { control, sent } = snapshotControl(input);
    const value = await this.#call("library_commit", { projectRecordCommit: control, ...(retain && { retainSuccessor: true }), ...source });
    return this.#pinnedReply(value, retain, reply => commitResult(reply, sent));
  }

  async recover(input: Commit, retain?: true) {
    const { control, sent } = snapshotControl(input);
    const value = await this.#records({ op: "recover", control, ...(retain && { retainSuccessor: true }) });
    return this.#pinnedReply(value, retain, reply => recoveryResult(reply, sent));
  }

  async #pinnedReply<T extends object>(value: unknown, retain: true | undefined, decode: (reply: unknown) => T): Promise<WithReaderPin<T>> {
    const { reply, readerPin } = splitSuccessorReply(value, !!retain);
    try {
      const result = decode(reply);
      return readerPin ? { ...result, readerPin } : result;
    } catch (error) {
      if (readerPin) await this.release(readerPin).catch(() => {});
      throw error;
    }
  }
}

let connectedStore: DesktopProjectRecordStore | undefined;

export function getDesktopProjectRecordStore(): DesktopProjectRecordStore | undefined {
  if (connectedStore?.isCurrent()) return connectedStore;
  const bridge = getNativeBridge();
  connectedStore = bridge && typeof bridge.invoke === "function" ? new DesktopProjectRecordStore(bridge) : undefined;
  return connectedStore;
}

export type DesktopAgentEvent = Readonly<{
  id: string; owner: string; projectId: string; expiresAt: number; editorScope?: string; contextRevision?: number;
}>;

const selector = /^[a-f0-9]{64}$/u;

export function readDesktopAgentEvent(value: unknown, validAt = Date.now()): DesktopAgentEvent | undefined {
  if (typeof value !== "object" || !value) return;
  const { id, owner, projectId, expiresAt, editorScope, contextRevision } = value as Record<string, unknown>;
  const editor = typeof editorScope === "string" && editorScope && counter(contextRevision) ? { editorScope, contextRevision } : undefined;
  if (Object.keys(value).length !== (editor ? 6 : 4) || typeof id !== "string" || !selector.test(id) ||
      typeof owner !== "string" || !owner || typeof projectId !== "string" || !projectId ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= validAt) return;
  return Object.freeze({ id, owner, projectId, expiresAt, ...editor });
}

export function desktopAgentProviderEvent(reply: unknown, id: string | undefined) {
  if (!id || !reply || typeof reply !== "object") return;
  const { desktopAgentEvents: events } = reply as { desktopAgentEvents?: Record<string, unknown> };
  if (events && Object.hasOwn(events, id)) return readDesktopAgentEvent(events[id]);
}

function agentBridge() {
  const bridge = getNativeBridge();
  if (!bridge) throw new Error("The native Agent event is unavailable.");
  return bridge;
}

export async function retireDesktopAgentEvent(event: DesktopAgentEvent) {
  await desktopRecords(agentBridge(), { op: "agentRetire", event: event.id });
}

function checkAgentFileScope(bridge: NativeBridge, scope: ProjectLiveScope) {
  scope.signal.throwIfAborted();
  scope.verifyCurrent();
  if (getNativeBridge() !== bridge) throw new Error("The native Agent document changed.");
}

export class DesktopAgentFileExpired extends Error {}

export async function saveDesktopAgentFile(event: DesktopAgentEvent, kind: string, suggestedName: string,
  bytes: Uint8Array, scope: ProjectLiveScope): Promise<boolean> {
  const bridge = agentBridge();
  checkAgentFileScope(bridge, scope);
  const base64 = toBase64(bytes);
  if (Date.now() >= event.expiresAt) throw new DesktopAgentFileExpired("The native Agent event has expired.");
  const saved = await bridge.invoke("voxel_save_file", { kind, suggestedName, base64, agentEvent: event.id });
  checkAgentFileScope(bridge, scope);
  if (typeof saved !== "boolean") throw new Error("Invalid native Agent save reply.");
  return saved;
}

export async function readDesktopAgentEffect(event: DesktopAgentEvent, scope: ProjectLiveScope) {
  const bridge = agentBridge();
  checkAgentFileScope(bridge, scope);
  const reply = await desktopRecords<{ event?: unknown; status?: unknown } | null>(bridge, { op: "agentFileEffect", event: event.id });
  checkAgentFileScope(bridge, scope);
  if (reply === null) return null;
  const settlement = readDesktopAgentEvent(reply.event, 0);
  const { status } = reply;
  if (!settlement || settlement.id !== event.id || settlement.owner !== event.owner || settlement.projectId !== event.projectId ||
      settlement.editorScope !== event.editorScope || settlement.contextRevision !== event.contextRevision || settlement.expiresAt !== event.expiresAt ||
      status !== "committed" && status !== "declined" && status !== "expired") {
    throw new Error("Invalid native Agent settlement reply.");
  }
  return { event, status } as const;
}
