import { isWorkflowInstance, type WorkflowInstanceId } from "../../../../packages/core/src/workflowGraph.ts";
import { builtinGuidanceSkills, historicalBuiltinGuidanceSkills, isBuiltinSkillId } from "../../../../packages/core/src/skills/builtins.ts";
import {
  assembleGuidance, guidanceLimits, skillContentHash, validateGuidance, validateGuidanceLibrary,
  type GuidanceNodeDraft, type GuidancePin, type GuidanceSkill,
} from "../../../../packages/core/src/skills/guidance.ts";
import { entries, readDigest, record } from "../../../../packages/core/src/workflowReplicationValidation.ts";
import { getNativeBridge } from "../nativeBridge.ts";
import { collectUnreferencedSkillBlobsIdb, projectIdbTransaction, skillStores, type IdBWork } from "../projectIdb.ts";

type Nodes = Partial<Record<WorkflowInstanceId, GuidanceNodeDraft>>;
export interface GuidanceState {
  guidanceRevision: number;
  nodes: Nodes;
  library: GuidanceSkill[];
  blobs: Record<string, GuidanceSkill>;
}
type Head = Pick<GuidanceSkill, "skillId" | "contentHash">;
type EmbeddedBlobs = ReadonlyMap<string, GuidanceSkill>;
type EmbeddedSkills = { current: GuidanceSkill[]; byHash: EmbeddedBlobs };
type Draft = Pick<GuidanceState, "guidanceRevision" | "nodes">;
type DraftRow = Draft & { projectId: string; pinnedHashes: string[] };
type SkillInput = Omit<GuidanceSkill, "contentHash" | "skillId"> & { skillId?: string };
const [headStore, blobStore, draftStore] = skillStores;
const encoder = new TextEncoder();
const conflict = "节点配置已在其它窗口更改，请重新载入后再保存。";
const missing = "找不到已挂载 Skill 的对应版本，请重新挂载后保存。";
const corrupt = "Skill 正文校验失败。";
const readOnly = "内置 Skill 只读，无法修改或删除。";

function pins(nodes: Nodes): GuidancePin[] {
  return Object.values(nodes).flatMap(draft => draft?.skills ?? []);
}

function pinHashes(refs: readonly Head[]): string[] {
  return [...new Set(refs.map(ref => ref.contentHash))];
}

function userPinHashes(refs: readonly Head[]): string[] {
  return pinHashes(refs.filter(ref => !isBuiltinSkillId(ref.skillId)));
}

async function embeddedSkills(): Promise<EmbeddedSkills> {
  const [builtins, historical] = await Promise.all([builtinGuidanceSkills(), historicalBuiltinGuidanceSkills()]);
  const current = builtins.map(({ defaultNodeTypes, ...skill }) => skill);
  return { current, byHash: new Map([...current, ...historical].map(skill => [skill.contentHash, skill])) };
}

function validateBuiltinPins(refs: readonly GuidancePin[], embedded: EmbeddedBlobs) {
  for (const ref of refs) {
    if (!isBuiltinSkillId(ref.skillId)) continue;
    const skill = embedded.get(ref.contentHash);
    if (skill?.skillId !== ref.skillId || skill.name !== ref.name) throw new Error(missing);
  }
}

function validateOwner(id: string) {
  if (typeof id !== "string" || !id || id.length > 512 || encoder.encode(id).length > 512) throw new Error("工程标识无效。");
}

function userOnly(caller: string) {
  if (caller !== "user") throw new Error("仅工作台用户可以编辑节点配置。");
}

function validateDraft(draft: unknown): asserts draft is GuidanceNodeDraft {
  const fields = record(draft, "node draft", ["additionalInstructions", "skills"]);
  if (typeof fields.additionalInstructions !== "string") throw new Error("节点配置字段无效。");
  entries(fields.skills, "node draft.skills", guidanceLimits.mountedSkills, (value, path) => {
    const pin = record(value, path, ["skillId", "contentHash", "name"]);
    readDigest(pin.contentHash, path);
    if (typeof pin.name !== "string" || typeof pin.skillId !== "string") throw new Error(missing);
  });
}

function readNodes(input: Nodes): Nodes {
  const ids = Object.keys(input);
  const nodes = record(input, "node drafts", ids);
  for (const [id, draft] of Object.entries(nodes)) {
    if (!isWorkflowInstance(id)) throw new Error("工作流节点无效。");
    validateDraft(draft);
  }
  return nodes as Nodes;
}

function readDraft(saved: DraftRow | undefined, projectId: string): Draft {
  if (saved === undefined) return { nodes: {}, guidanceRevision: 0 };
  const nodes = readNodes(saved.nodes);
  const hashes = userPinHashes(pins(nodes));
  if (saved.projectId !== projectId || !Number.isSafeInteger(saved.guidanceRevision) || saved.guidanceRevision < 1 ||
      !Array.isArray(saved.pinnedHashes) || hashes.length !== saved.pinnedHashes.length ||
      hashes.some(hash => !saved.pinnedHashes.includes(hash))) throw new Error("节点配置版本损坏。");
  return { nodes, guidanceRevision: saved.guidanceRevision };
}

function readBlobs(work: IdBWork, refs: readonly Head[], embedded: EmbeddedBlobs, done: (versions: GuidanceState["blobs"]) => void) {
  const blobs = work.transaction.objectStore(blobStore);
  const versions: GuidanceState["blobs"] = Object.create(null);
  const reads = pinHashes(refs).flatMap(hash => {
    const skill = embedded.get(hash);
    if (!skill) return [{ hash, request: blobs.get(hash) as IDBRequest<GuidanceSkill | undefined> }];
    versions[hash] = skill;
    return [];
  });
  work.after(reads.map(({ request }) => request), () => {
    for (const { hash, request: { result: blob } } of reads) {
      if (!blob || blob.contentHash !== hash) throw new Error(missing);
      versions[hash] = blob;
    }
    done(versions);
  });
}

async function verifyBlobs(blobs: GuidanceState["blobs"]) {
  await Promise.all(Object.entries(blobs).map(async ([hash, blob]) => {
    validateGuidanceLibrary([blob]);
    if (blob.contentHash !== hash || await skillContentHash(blob) !== hash) throw new Error(corrupt);
  }));
}

function sameBody(a: GuidanceSkill, b: GuidanceSkill) {
  return a.contentHash === b.contentHash && a.name === b.name && a.description === b.description && a.content === b.content;
}

function readWebState(projectId: string, includeLibrary: boolean, { current, byHash }: EmbeddedSkills): Promise<GuidanceState> {
  return projectIdbTransaction([...skillStores], "readonly", (work, done) => {
    const saved: IDBRequest<DraftRow | undefined> = work.transaction.objectStore(draftStore).get(projectId);
    const heads: IDBRequest<Head[]> | undefined = includeLibrary
      ? work.transaction.objectStore(headStore).getAll() : undefined;
    work.after(heads ? [saved, heads] : [saved], () => {
      const draft = readDraft(saved.result, projectId);
      const visible = heads?.result ?? [];
      readBlobs(work, [...current, ...visible, ...pins(draft.nodes)], byHash, blobs => {
        const library = includeLibrary ? [...current, ...visible.map(({ skillId, contentHash }) =>
          ({ ...blobs[contentHash], skillId }))] : [];
        done({ ...draft, blobs, library });
      });
    });
  });
}

export async function readGuidanceState(projectId: string, includeLibrary = true): Promise<GuidanceState> {
  validateOwner(projectId);
  const host = getNativeBridge();
  const embedded = await embeddedSkills();
  const state = host ? await host.invoke<GuidanceState>("library_guidance", { request: { kind: "read", projectId, includeLibrary } })
    : await readWebState(projectId, includeLibrary, embedded);
  if (!Number.isSafeInteger(state.guidanceRevision) || state.guidanceRevision < 0) throw new Error("节点配置版本损坏。");
  const nodes = readNodes(state.nodes);
  validateGuidanceLibrary(state.library.filter(skill => !isBuiltinSkillId(skill.skillId)));
  await verifyBlobs(state.blobs);
  validateBuiltinPins([...state.library, ...pins(nodes)], embedded.byHash);
  for (const skill of state.library) {
    const blob = state.blobs[skill.contentHash];
    if (!blob || !sameBody(skill, blob)) throw new Error(corrupt);
  }
  for (const [nodeId, draft] of Object.entries(nodes)) validateGuidance(assembleGuidance(nodeId, draft, state.blobs));
  return { ...state, nodes };
}

function checkPinQuota(work: IdBWork, drafts: IDBObjectStore) {
  const request = drafts.index("pinnedHashes").openKeyCursor(null, "nextunique");
  let count = 0;
  work.after([request], function next() {
    if (!request.result) return;
    if (++count > guidanceLimits.pinnedSkillVersions) throw new Error("已达到工程挂载版本上限，请先卸载不用的 Skill。");
    request.result.continue();
    work.after([request], next);
  });
}

export async function saveNodeGuidance(projectId: string, nodeId: WorkflowInstanceId, input: GuidanceNodeDraft,
  expectedGuidanceRevision: number, caller: "user"): Promise<number> {
  userOnly(caller);
  validateOwner(projectId);
  if (!isWorkflowInstance(nodeId) || !Number.isSafeInteger(expectedGuidanceRevision) ||
      expectedGuidanceRevision < 0 || expectedGuidanceRevision >= Number.MAX_SAFE_INTEGER) throw new Error("节点或配置版本无效。");
  validateDraft(input);
  const draft = structuredClone(input);
  const host = getNativeBridge();
  if (host) return host.invoke("library_guidance", { request: { kind: "saveNode", projectId, nodeId, draft, expectedGuidanceRevision, caller } });
  const { byHash: embedded } = await embeddedSkills();
  validateBuiltinPins(draft.skills, embedded);
  // WebCrypto runs outside the transaction. The write verifies the same versions are still present and mountable.
  const verified = await projectIdbTransaction<GuidanceState["blobs"]>(blobStore, "readonly",
    (work, done) => readBlobs(work, draft.skills, embedded, done));
  await verifyBlobs(verified);
  validateGuidance(assembleGuidance(nodeId, draft, verified));
  return projectIdbTransaction(["projects", ...skillStores], "readwrite", (work, done) => {
    const { transaction } = work;
    const project = transaction.objectStore("projects").getKey(projectId);
    const drafts = transaction.objectStore(draftStore);
    const saved: IDBRequest<DraftRow | undefined> = drafts.get(projectId);
    work.after([project, saved], () => {
      if (project.result === undefined) throw new Error("工程不存在。");
      const state = readDraft(saved.result, projectId);
      if (state.guidanceRevision !== expectedGuidanceRevision) throw new Error(conflict);
      const prior = pins(state.nodes);
      const heads = transaction.objectStore(headStore);
      const newPins = draft.skills.filter(pin => !isBuiltinSkillId(pin.skillId) && !prior.some(ref =>
        ref.skillId === pin.skillId && ref.contentHash === pin.contentHash));
      const reads = newPins.map(pin => ({ pin, request: heads.get(pin.skillId) as IDBRequest<Head | undefined> }));
      work.after(reads.map(({ request }) => request), () => {
        if (reads.some(({ pin, request }) => request.result?.contentHash !== pin.contentHash)) throw new Error(missing);
        readBlobs(work, draft.skills, embedded, live => {
          if (Object.entries(live).some(([hash, blob]) => !sameBody(blob, verified[hash]))) throw new Error(corrupt);
          const nodes = { ...state.nodes, [nodeId]: draft };
          const guidanceRevision = expectedGuidanceRevision + 1;
          const pinnedHashes = userPinHashes(pins(nodes));
          drafts.put({ projectId, nodes, guidanceRevision, pinnedHashes } satisfies DraftRow);
          checkPinQuota(work, drafts);
          collectUnreferencedSkillBlobsIdb(work, userPinHashes(prior).filter(hash => !pinnedHashes.includes(hash)));
          done(guidanceRevision);
        });
      });
    });
  });
}

export async function saveLibrarySkill(input: SkillInput, caller: "user"): Promise<GuidanceSkill> {
  userOnly(caller);
  const { name, description, content, skillId = crypto.randomUUID() } = input;
  if (isBuiltinSkillId(skillId)) throw new Error(readOnly);
  const skill = { skillId, name, description, content, contentHash: await skillContentHash({ name, description, content }) };
  validateGuidanceLibrary([skill]);
  const host = getNativeBridge();
  if (host) return host.invoke("library_guidance", { request: { kind: "saveSkill", skill, caller } });
  const { byHash: embedded } = await embeddedSkills();
  return projectIdbTransaction([...skillStores], "readwrite", (work, done) => {
    const heads = work.transaction.objectStore(headStore);
    const blobs = work.transaction.objectStore(blobStore);
    const visible: IDBRequest<Head[]> = heads.getAll();
    const existing: IDBRequest<GuidanceSkill | undefined> = blobs.get(skill.contentHash);
    work.after([visible, existing], () => {
      const previous = visible.result.find(head => head.skillId === skillId);
      const others = visible.result.filter(head => head.skillId !== skillId);
      readBlobs(work, others, embedded, versions => {
        const library = others.map(head => ({ ...versions[head.contentHash], skillId: head.skillId }));
        validateGuidanceLibrary([...library, skill]);
        const body = embedded.get(skill.contentHash) ?? existing.result;
        if (!body) blobs.add(skill);
        else if (!sameBody(body, skill)) throw new Error(corrupt);
        heads.put({ skillId, contentHash: skill.contentHash });
        if (previous) collectUnreferencedSkillBlobsIdb(work, [previous.contentHash]);
        done(skill);
      });
    });
  });
}

export async function deleteLibrarySkill(skillId: string, caller: "user"): Promise<void> {
  userOnly(caller);
  if (isBuiltinSkillId(skillId)) throw new Error(readOnly);
  const host = getNativeBridge();
  if (host) return host.invoke("library_guidance", { request: { kind: "deleteSkill", skillId, caller } });
  return projectIdbTransaction([...skillStores], "readwrite", (work, done) => {
    const heads = work.transaction.objectStore(headStore);
    const saved: IDBRequest<Head | undefined> = heads.get(skillId);
    work.after([saved], () => {
      if (saved.result) {
        heads.delete(skillId);
        collectUnreferencedSkillBlobsIdb(work, [saved.result.contentHash]);
      }
      done();
    });
  });
}
