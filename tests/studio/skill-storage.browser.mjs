import assert from "node:assert/strict";
import test from "node:test";
import historicalDefinitions from "../../packages/core/src/skills/historical-builtins.json" with { type: "json" };
import builtinHashes from "../../packages/core/test/fixtures/builtin-guidance-hashes.json" with { type: "json" };
import { builtinGuidanceSkills } from "../../packages/core/src/skills/builtins.ts";
import { openPage, sandbox } from "./workflow-service-harness.mjs";
import { viteFsUrl } from "../support/test-host.mjs";

const templatesModule = viteFsUrl(new URL("../../packages/core/src/workflowTemplates.ts", import.meta.url));
const builtinSkills = (await builtinGuidanceSkills()).map(({ defaultNodeTypes, ...skill }) => skill);
const builtinBlobs = Object.fromEntries(builtinSkills.map(skill => [skill.contentHash, skill]));
const [previous] = historicalDefinitions;
const oldBuildSkill = { ...previous, contentHash: builtinHashes.historical[previous.skillId] };

async function setup(page) {
  await page.evaluate(async templatesModule => {
    const { readGuidanceState: read, saveNodeGuidance: save, saveLibrarySkill: put, deleteLibrarySkill: remove } =
      await import("/src/skills/storage.ts");
    const { createTemplateGraph } = await import(templatesModule);
    const buildNodeId = createTemplateGraph("whole_build").instances.find(instance => instance.typeId === "build").id;
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { openProjectDatabase, skillStores } = await import("/src/projectIdb.ts");
    const { removeProject } = await import("/src/storage.ts");
    const pin = ({ skillId, contentHash, name }) => ({ skillId, contentHash, name });
    const draft = (...skills) => ({ additionalInstructions: "Keep the passage clear.", skills: skills.map(pin) });
    const error = promise => promise.then(() => "", reason => String(reason));
    const add = (skillId, content) => put({ skillId, name: "Masonry", description: "", content }, "user");
    const blobKeys = async () => {
      const db = await openProjectDatabase();
      const request = db.transaction(skillStores[1]).objectStore(skillStores[1]).getAllKeys();
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    };
    window.skills = { id: "test-project", read, save, put, remove, pin, draft, add, error, blobKeys, removeProject,
      project: libraryStorage(), openProjectDatabase, skillStores, buildNodeId };
  }, templatesModule);
}

test("concurrent windows compare the whole draft revision and keep mounted versions immutable", async t => {
  const { page, context } = await sandbox(t);
  const editor = await openPage(context);
  await Promise.all([setup(page), setup(editor)]);
  await page.evaluate(() => seed());
  const first = await page.evaluate(() => skills.add("masonry", "Keep a one-block gap."));
  const mount = ({ node, first }) => skills.save(skills.id, node, skills.draft(first), 0, "user");
  const race = await Promise.allSettled([
    page.evaluate(mount, { first, node: "north-wall" }),
    editor.evaluate(mount, { first, node: "south-wall" }),
  ]);
  assert.deepEqual(race.filter(result => result.status === "fulfilled").map(result => result.value), [1]);
  assert.match(String(race.find(result => result.status === "rejected")?.reason), /重新载入/);

  const second = await editor.evaluate(() => skills.add("masonry", "Keep a two-block gap."));
  const visible = await page.evaluate(() => skills.read(skills.id));
  const projected = await page.evaluate(() => skills.read(skills.id, false));
  assert.deepEqual(visible.library, [...builtinSkills, second]);
  assert.deepEqual(Object.keys(visible.nodes), [race[0].status === "fulfilled" ? "north-wall" : "south-wall"]);
  assert.deepEqual(projected, { ...visible, library: [], blobs: { ...builtinBlobs, [first.contentHash]: first } });
  await editor.evaluate(id => skills.remove(id, "user"), first.skillId);
  const retained = await page.evaluate(async ({ first, second }) => {
    const { read, save, draft, error, blobKeys, id } = skills;
    const stale = await error(save(id, "west-wall", draft(first), 0, "user"));
    const removedHead = await error(save(id, "west-wall", draft(second), 1, "user"));
    const saved = await save(id, "west-wall", draft(first), 1, "user");
    return { stale, removedHead, saved, state: await read(id), keys: await blobKeys() };
  }, { first, second });
  assert.match(retained.stale, /重新载入/);
  assert.match(retained.removedHead, /挂载/);
  assert.equal(retained.saved, 2);
  assert.deepEqual(retained.state.library, builtinSkills);
  assert.deepEqual(retained.state.nodes["west-wall"].skills[0].contentHash, first.contentHash);
  assert.deepEqual(retained.keys, [first.contentHash]);
});

test("a reopened Web project resolves its old build pin without a stored body", async t => {
  const { page, context } = await sandbox(t);
  const old = oldBuildSkill;
  await setup(page);
  await page.evaluate(async old => {
    await seed();
    const { id, buildNodeId, draft, skillStores } = skills;
    const { projectIdbTransaction } = await import("/src/projectIdb.ts");
    const [headStore, , draftStore] = skillStores;
    await projectIdbTransaction([headStore, draftStore], "readwrite", (work, done) => {
      const saved = work.transaction.objectStore(draftStore).put({
        projectId: id, guidanceRevision: 1, nodes: { [buildNodeId]: draft(old) }, pinnedHashes: [],
      });
      const copied = work.transaction.objectStore(headStore).put({ skillId: "historical-copy", contentHash: old.contentHash });
      work.after([saved, copied], () => done());
    });
  }, old);
  await page.close();

  const reopened = await openPage(context);
  await reopened.evaluate(() => reload());
  await setup(reopened);
  const result = await reopened.evaluate(async old => {
    const { id, read, save, buildNodeId, draft, blobKeys, error } = skills;
    const state = await read(id);
    const forged = await error(save(id, buildNodeId, draft({ ...old, name: "Different title" }), 1, "user"));
    const revision = await save(id, buildNodeId, state.nodes[buildNodeId], 1, "user");
    return { state, revision, forged, draft: (await read(id, false)).nodes[buildNodeId], keys: await blobKeys() };
  }, old);
  const { skillId, name, contentHash } = old;
  assert.deepEqual(result.state.library, [...builtinSkills, { ...old, skillId: "historical-copy" }]);
  assert.deepEqual(result.state.blobs[contentHash], old);
  assert.deepEqual(result.draft.skills, [{ skillId, name, contentHash }]);
  assert.equal(result.revision, 2);
  assert.match(result.forged, /挂载/);
  assert.deepEqual(result.keys, []);
});

test("project deletion rolls back on cleanup failure and collects each unreferenced version", async t => {
  const { page } = await sandbox(t);
  await setup(page);
  await page.evaluate(() => seed());
  const result = await page.evaluate(async () => {
    const { project, id, read, save, add, remove, draft, blobKeys, removeProject, error, skillStores } = skills;
    const other = "other-project";
    const { createAgentProject } = await import("/src/storage.ts");
    const otherId = await createAgentProject(other, { width: 9, height: 9, length: 9 });
    const a = await add("shared-a", "Use stone.");
    const b = await add("shared-b", "Use stone.");
    const isolated = await add("isolated", "Use granite.");
    await save(id, "north-wall", draft(a, isolated), 0, "user");
    await save(otherId, "other-wall", draft(b), 0, "user");
    await remove(a.skillId, "user");
    await remove(isolated.skillId, "user");

    const deleteRow = IDBObjectStore.prototype.delete;
    let failed;
    try {
      IDBObjectStore.prototype.delete = function (key) {
        if (this.name === skillStores[1] && key === isolated.contentHash) throw Error("injected cleanup failure");
        return deleteRow.call(this, key);
      };
      failed = await error(removeProject(id, 1));
    } finally {
      IDBObjectStore.prototype.delete = deleteRow;
    }
    const rolledBack = { exists: Boolean(await project.projectHead(id)), state: await read(id, false), keys: await blobKeys() };
    await removeProject(id, 1);
    const after = { exists: Boolean(await project.projectHead(id)), state: await read(id, false), keys: await blobKeys() };
    await remove(b.skillId, "user");
    const surviving = await read(otherId);
    await removeProject(otherId, 1);
    const otherDeleted = !await project.projectHead(otherId);
    return { failed, rolledBack, after, a, b, isolated, surviving, otherDeleted, final: await read(otherId), keys: await blobKeys() };
  });
  assert.match(result.failed, /injected cleanup failure/);
  assert.equal(result.rolledBack.exists, true);
  assert.equal(result.rolledBack.state.guidanceRevision, 1);
  assert.deepEqual(new Set(result.rolledBack.keys), new Set([result.a.contentHash, result.isolated.contentHash]));
  assert.equal(result.a.contentHash, result.b.contentHash);
  const empty = { guidanceRevision: 0, nodes: {}, library: [], blobs: builtinBlobs };
  assert.deepEqual(result.after, { exists: false, state: empty, keys: [result.a.contentHash] });
  assert.deepEqual(result.surviving.nodes["other-wall"].skills[0].skillId, result.b.skillId);
  assert.deepEqual(result.surviving.blobs[result.a.contentHash], result.a);
  assert.equal(result.otherDeleted, true);
  assert.deepEqual(result.final, { ...empty, library: builtinSkills });
  assert.deepEqual(result.keys, []);
});

test("an in-flight save cannot attach a Skill to a deleted project", async t => {
  const { page, context } = await sandbox(t);
  await setup(page);
  await page.evaluate(() => seed());
  const editor = await openPage(context);
  await setup(editor);
  await page.evaluate(async () => {
    const item = await skills.add("retained-head", "Lay flat.");
    const digest = crypto.subtle.digest;
    const hashing = new Promise(started => {
      crypto.subtle.digest = async function (...args) {
        await new Promise(resume => {
          window.resumeDigest = () => { crypto.subtle.digest = digest; resume(); };
          started();
        });
        return digest.apply(this, args);
      };
    });
    window.pendingSave = skills.error(skills.save(skills.id, "north-wall", skills.draft(item), 0, "user"));
    await Promise.race([hashing, pendingSave.then(failure => { throw new Error("Save finished before hashing. " + failure); })]);
  });
  await editor.evaluate(() => skills.removeProject(skills.id, 1));
  const result = await page.evaluate(async () => {
    resumeDigest();
    return { failure: await pendingSave, state: await skills.read(skills.id) };
  });
  assert.match(result.failure, /工程不存在/);
  assert.deepEqual(result.state.nodes, {});
  assert.equal(result.state.guidanceRevision, 0);
  assert.equal(result.state.library.length, builtinSkills.length + 1);
});

test("storage rejects invalid drafts and validates immutable content on read", async t => {
  const { page } = await sandbox(t);
  await setup(page);
  await page.evaluate(() => seed());
  const result = await page.evaluate(async () => {
    const { id, read, save, put, add, remove, draft, error, openProjectDatabase, skillStores, buildNodeId } = skills;
    const a = await add("first", "x".repeat(16_384));
    const b = await add("second", "y".repeat(16_384));
    const node = "constructor";
    const denied = await Promise.all([
      error(save(id, node, draft(a), 0, "provider")),
      error(remove(a.skillId, "mcp")),
      error(put(a, "mcp")),
      error(save(id, node, { ...draft(a), tools: [] }, 0, "user")),
      error(save(id, node, { ...draft(a), additionalInstructions: null }, 0, "user")),
      error(save(id, node, draft({ ...a, skillId: "forged" }), 0, "user")),
      error(save(id, node, draft(a, a), 0, "user")),
    ]);
    const budget = await error(save(id, node, draft(a, b), 0, "user"));
    const saved = await save(id, node, draft(a), 0, "user");
    await save(id, buildNodeId, draft(a), 1, "user");
    const { nodes } = await read(id, false);
    const mounted = Object.hasOwn(nodes, node) && nodes[node].skills[0].skillId;
    const mountedBuild = Object.hasOwn(nodes, buildNodeId) && nodes[buildNodeId].skills[0].skillId;
    const db = await openProjectDatabase();
    async function mutate(work) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(skillStores[1], "readwrite");
        work(tx.objectStore(skillStores[1]));
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
    await mutate(blobs => blobs.put({ ...a, content: "tampered" }));
    const corrupt = await error(read(id, false));
    await mutate(blobs => blobs.delete(a.contentHash));
    const missing = await error(read(id, false));
    return { denied, budget, saved, mounted, mountedBuild, corrupt, missing };
  });
  assert.ok(result.denied.every(Boolean), JSON.stringify(result.denied));
  assert.match(result.budget, /24576/);
  assert.equal(result.saved, 1);
  assert.equal(result.mounted, "first");
  assert.equal(result.mountedBuild, "first");
  assert.match(result.corrupt, /校验/);
  assert.match(result.missing, /挂载/);
});

test("visible library limits and the distinct pin limit leave historical content intact", async t => {
  const { page } = await sandbox(t);
  await setup(page);
  await page.evaluate(() => seed());
  const result = await page.evaluate(async () => {
    const { id, read, save, add, remove, pin, error } = skills;
    const pinned = await add("initial", "y".repeat(16_384));
    await save(id, "old-wall", { additionalInstructions: "", skills: [pin(pinned)] }, 0, "user");
    await remove(pinned.skillId, "user");
    for (let i = 0; i < 32; ++i) await add("slot-" + i, "x".repeat(16_384));
    const overBytes = await error(add("slot-32", "x"));
    const max = await read(id);
    for (let i = 0; i < 64; ++i) await add("slot-" + i, "x");
    const overCount = await error(add("slot-64", "x"));
    const full = await read(id);

    for (let i = 4; i < 64; ++i) await remove("slot-" + i, "user");
    let revision = 1;
    for (let i = 0; i < 255;) {
      const pins = [];
      for (let slot = 0; slot < 4 && i < 255; ++slot) pins.push(pin(await add("slot-" + slot, "version-" + i++)));
      revision = await save(id, "wall-" + i, { additionalInstructions: "", skills: pins }, revision, "user");
    }
    const [builtin] = max.library;
    revision = await save(id, "builtin-only", { additionalInstructions: "", skills: [pin(builtin)] }, revision, "user");
    const latest = await add("slot-0", "newest");
    const mount = { additionalInstructions: "", skills: [pin(latest)] };
    const overPins = await error(save(id, "last-wall", mount, revision, "user"));
    const rolledBack = await read(id, false);
    await save(id, "old-wall", { additionalInstructions: "", skills: [] }, revision, "user");
    const saved = await save(id, "last-wall", mount, revision + 1, "user");
    return { overBytes, overCount, overPins, saved, pinned: Boolean(max.blobs[pinned.contentHash]), visible: max.library.length,
      full: full.library.length, revision: rolledBack.guidanceRevision, versions: Object.keys(rolledBack.blobs).length };
  });
  assert.match(result.overBytes, /524288/);
  assert.ok(result.overCount);
  assert.match(result.overPins, /挂载版本上限/);
  assert.deepEqual([result.visible, result.pinned, result.full, result.revision, result.versions, result.saved],
    [34, true, 66, 66, 258, 68]);
});

test("builtins are read-only, mount with user skills, and stay embedded after unmount", async t => {
  const { page } = await sandbox(t);
  await setup(page);
  await page.evaluate(() => seed());
  const result = await page.evaluate(async () => {
    const { id, read, save, put, add, remove, draft, error, blobKeys, buildNodeId, openProjectDatabase, skillStores } = skills;
    const initial = await read(id);
    const [plan, build] = initial.library;
    const users = await Promise.all(["a", "b", "c", "d"].map(name => add(name, `Body ${name}`)));
    const [a, b, c, d] = users;
    const invalid = await Promise.all([
      error(put({ ...build, content: "Overwrite" }, "user")),
      error(remove(build.skillId, "user")),
      error(save(id, buildNodeId, draft({ ...plan, skillId: build.skillId }), 0, "user")),
      error(save(id, buildNodeId, draft({ ...build, name: "Wrong title" }), 0, "user")),
      error(save(id, buildNodeId, draft(a, build, b, c, d), 0, "user")),
    ]);
    const ordered = draft(a, build, c, b);
    await save(id, buildNodeId, ordered, 0, "user");
    await remove(a.skillId, "user");
    const mounted = await read(id, false);
    const retained = (await blobKeys()).includes(a.contentHash);
    await save(id, buildNodeId, draft(), 1, "user");
    const empty = await read(id, false);
    await reload();
    const persisted = await read(id, false);
    await save(id, buildNodeId, draft(build), 2, "user");
    const db = await openProjectDatabase();
    const heads = await new Promise((resolve, reject) => {
      const request = db.transaction(skillStores[0]).objectStore(skillStores[0]).getAllKeys();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return { initial, invalid, ordered, mounted, retained, empty, persisted, remounted: await read(id, false),
      keys: await blobKeys(), heads, expectedKeys: [b.contentHash, c.contentHash, d.contentHash], buildNodeId };
  });
  const { buildNodeId } = result;
  assert.deepEqual(result.initial, { guidanceRevision: 0, nodes: {}, library: builtinSkills, blobs: builtinBlobs });
  assert.match(result.invalid[0], /只读/);
  assert.match(result.invalid[1], /只读/);
  assert.match(result.invalid[2], /挂载/);
  assert.match(result.invalid[3], /挂载/);
  assert.match(result.invalid[4], /skills/);
  assert.deepEqual(result.mounted.nodes[buildNodeId], result.ordered);
  assert.equal(result.retained, true);
  assert.deepEqual(result.empty.nodes[buildNodeId].skills, []);
  assert.deepEqual(result.persisted, result.empty);
  assert.deepEqual(result.remounted.nodes[buildNodeId].skills.map(pin => pin.skillId), [builtinSkills[1].skillId]);
  assert.deepEqual(result.remounted.blobs, builtinBlobs);
  assert.deepEqual(result.heads, ["b", "c", "d"]);
  assert.deepEqual(new Set(result.keys), new Set(result.expectedKeys));
});

test("desktop guidance actions use the library IPC with the existing request shapes", async t => {
  const { page } = await sandbox(t);
  await setup(page);
  const result = await page.evaluate(async ({ builtinBlobs, oldBuildSkill }) => {
    const { id, read, save, put, draft, remove } = skills;
    const calls = [];
    let savedSkill, savedDraft;
    window.__TAURI__ = { core: { async invoke(command, { request }) {
      calls.push({ command, request });
      switch (request.kind) {
        case "saveSkill": savedSkill = request.skill; return savedSkill;
        case "saveNode": savedDraft = request.draft; return 1;
        case "deleteSkill": return null;
        case "read": return { guidanceRevision: 1, nodes: { "north-wall": savedDraft, "build.wall": draft(oldBuildSkill) },
          blobs: { ...builtinBlobs, [savedSkill.contentHash]: savedSkill, [oldBuildSkill.contentHash]: oldBuildSkill }, library: [] };
        default: throw new Error("Unexpected action");
      }
    } } };
    const skill = await put({ name: "Wall", description: "", content: "Leave a gap." }, "user");
    const input = draft(skill);
    const revision = await save(id, "north-wall", input, 0, "user");
    await remove(skill.skillId, "user");
    return { id, calls, skill, input, revision, read: await read(id, false) };
  }, { builtinBlobs, oldBuildSkill });
  const { id, skill, input } = result;
  assert.ok(result.calls.every(({ command }) => command === "library_guidance"));
  assert.deepEqual(result.calls.map(({ request }) => request), [
    { kind: "saveSkill", skill, caller: "user" },
    { kind: "saveNode", projectId: id, nodeId: "north-wall", draft: input, expectedGuidanceRevision: 0, caller: "user" },
    { kind: "deleteSkill", skillId: skill.skillId, caller: "user" },
    { kind: "read", projectId: id, includeLibrary: false },
  ]);
  assert.equal(result.revision, 1);
  const { skillId, name, contentHash } = oldBuildSkill;
  assert.deepEqual(result.read, {
    guidanceRevision: 1, nodes: { "north-wall": input, "build.wall": { ...input, skills: [{ skillId, name, contentHash }] } },
    library: [], blobs: { ...builtinBlobs, [skill.contentHash]: skill, [contentHash]: oldBuildSkill },
  });
});
