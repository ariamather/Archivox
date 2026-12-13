import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { workflow as workflowTools } from "../../apps/relay/catalog.mjs";
import { encodeProjectFile } from "../../packages/project-file/src/index.ts";
import "./workflow-expanded-source.mjs";
import "./workflow-automatic-approval.mjs";
import "./workflow-automatic-advance.mjs";
import "./workflow-automatic-replication.mjs";
import "./workflow-service-shell.mjs";
import "./workflow-template-service.mjs";
import { attachPhoto } from "./workflow-replica-fixture.mjs";
import { openPage, sandbox } from "./workflow-service-harness.mjs";
import { viteFsUrl } from "../support/test-host.mjs";

test("a standalone assessment inspects the saved scene in a Worker without opening a run or writing evidence", async t => {
  const { page } = await sandbox(t);
  const workflowInspection = viteFsUrl(new URL("../../packages/workflow-kernel/src/workflowInspection.ts", import.meta.url));
  const result = await page.evaluate(async workflowInspection => {
    await seed();
    await edit([0, 1, 2, 3].map(x => ({ x, y: 0, z: 1, state: "minecraft:stone" })));
    await edit(); // Save an explicit history marker that also survives the portable-project round trip.
    const { loadProject } = await import("/src/storage.ts");
    const savedProject = await loadProject(read().projectId);
    const { inspectWorkflowCandidate } = await import(workflowInspection);
    const query = { assessment: { entry: [0, 1, 1], targets: [
      { id: "study", name: "Study", feet: [2, 1, 1] }, { id: "loft", name: "Loft", feet: [3, 1, 1] },
    ] } };
    const send = Worker.prototype.postMessage, transaction = IDBDatabase.prototype.transaction, writes = [];
    let input;
    Worker.prototype.postMessage = function (message, ...rest) {
      input = message.input;
      return send.call(this, message, ...rest);
    };
    IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
      if (mode === "readwrite") writes.push(stores);
      return transaction.call(this, stores, mode, ...rest);
    };
    // An unsaved host overlay must never be mistaken for the saved cursor.
    const saved = host.read;
    host.read = () => ({ ...saved(), blocks: [] });
    try {
      const before = await readRun();
      const checked = await invoke("workflow.get", query);
      const sync = inspectWorkflowCandidate(input);
      const { assessment } = checked.report;
      const errors = await Promise.all([{ review: { scopeId: "root" } }, { layout: { nodeId: "N3", collection: "guides" } }]
        .map(other => invoke("workflow.get", { ...query, ...other }).then(() => "", error => error.message)));
      return { before, after: await readRun(), checked, assessment, sync, writes, errors, query, savedProject,
        identity: input.snapshot, fingerprint: input.resourceFingerprint, refreshes: calls.refreshes };
    } finally {
      host.read = saved;
      Worker.prototype.postMessage = send;
      IDBDatabase.prototype.transaction = transaction;
    }
  }, workflowInspection);
  assert.equal(result.before.run, null);
  assert.deepEqual(result.before, result.after);
  assert.deepEqual(result.writes, []);
  assert.equal(result.refreshes, 0);
  assert.deepEqual(result.checked.snapshot, result.identity);
  assert.equal(result.identity.source, "scene");
  assert.equal(result.identity.revision, result.before.revision);
  assert.equal(result.checked.resourceFingerprint, result.fingerprint);
  assert.match(result.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(result.checked.status, "ready");
  assert.equal(result.checked.report.verdict.eligible, true, JSON.stringify(result.checked.report));
  assert.deepEqual(result.assessment, result.sync.assessment);
  assert.deepEqual(result.checked.report.coverage, result.sync.coverage);
  assert.deepEqual(result.checked.report.counts, result.sync.counts);
  assert.deepEqual(result.checked.report.issues, result.sync.issues);
  assert.deepEqual(result.checked.report.views, result.sync.views);
  const dir = await mkdtemp(join(tmpdir(), "archivox-service-walk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = join(dir, "saved.voxelproj"), targets = join(dir, "targets.json");
  const { id, generation, title, size, snapshot } = result.savedProject;
  await writeFile(pkg, encodeProjectFile({ sourceProjectId: id, sourceRevision: generation, title, size, snapshot, assets: [] }));
  await writeFile(targets, JSON.stringify(result.query.assessment));
  const cli = fileURLToPath(new URL("../../apps/cli/voxel.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "inspect", pkg, "--targets", targets]);
  const rechecked = JSON.parse(stdout);
  for (const [field, value] of Object.entries(JSON.parse(JSON.stringify(result.sync)))) assert.deepEqual(rechecked[field], value, field);
  assert.deepEqual(rechecked.verdict, result.checked.report.verdict);
  assert.deepEqual(result.assessment.targets.map(({ id, status }) => [id, status]), [["study", "reached"], ["loft", "reached"]]);
  assert.equal(result.assessment.source, "scene");
  assert.equal(result.assessment.reached, 2);
  assert.ok(result.errors.every(error => /Choose one/.test(error)));
});

test("scene assessment discards a Worker result after a persisted edit, project switch or resource change", async t => {
  const { page } = await sandbox(t);
  const outcomes = await page.evaluate(async () => {
    const { loadProjectScene, readProjectHead, saveProjectPatch } = await import("/src/storage.ts");
    const readLive = host.read;
    const previews = new Map();
    host.previews = () => previews;
    await seed();
    const query = { assessment: { entry: [1, 1, 1], targets: [{ id: "study", name: "Study", feet: [2, 1, 1] }] } };
    const results = [];
    for (const change of [
      async () => { previews.set("test:replacement", { models: [] }); },
      async () => { host.read = () => ({ ...readLive(), projectId: "other" }); },
      async () => {
        const scene = await loadProjectScene(readLive().projectId);
        const patch = new SceneOverlay(scene.history).stageEdit({ blocks: [{ x: 0, y: 0, z: 0, state: "minecraft:stone" }] });
        await saveProjectPatch({ head: scene.head, patch, projectScene: scene, opId: crypto.randomUUID() });
      },
    ]) {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...args) {
        // Hold the real Worker input until the concurrent change is visible.
        void change().then(() => send.apply(this, args));
      };
      try { results.push(await invoke("workflow.get", query)); }
      finally { host.read = readLive; previews.clear(); Worker.prototype.postMessage = send; }
    }
    await reload();
    return { results, run: (await readRun()).run };
  });
  assert.equal(outcomes.run, null);
  assert.deepEqual(outcomes.results.map(result => [result.status, !!result.report]), Array(3).fill(["stale", false]));
});

test("bounded scene metadata retains the full verdict when the blocked target falls beyond the byte limit", async t => {
  const { page } = await sandbox(t);
  const { report } = await page.evaluate(async () => {
    await seed();
    await edit(Array.from({ length: 32 }, (_, x) => ({ x, y: 0, z: 0, state: "minecraft:stone" })));
    const targets = Array.from({ length: 32 }, (_, index) => ({
      id: "room-" + "a".repeat(64) + index, name: "室".repeat(60) + index, feet: index < 31 ? [index + 1, 1, 0] : [31, 4, 0],
    }));
    return invoke("workflow.get", { assessment: { entry: [0, 1, 0], targets } });
  });
  assert.equal(report.assessment.total, 32);
  assert.equal(report.assessment.reached, 31);
  assert.equal(report.targetsTruncated, true);
  assert.ok(report.assessment.targets.length < report.assessment.total);
  assert.ok(report.assessment.targets.every(target => target.status === "reached"));
  assert.deepEqual(report.assessment.rules.circulation_reachability.tested, 32);
  assert.equal(report.verdict.eligible, false);
  assert.ok(report.verdict.reasons.includes("target_blocked"));
});

test("scene assessment remeasures both destinations after a blocking edit and after its removal", async t => {
  const { page } = await sandbox(t);
  const reports = await page.evaluate(async () => {
    await seed();
    await edit(Array.from({ length: 7 }, (_, x) => ({ x, y: 0, z: 1, state: "minecraft:stone" })));
    const assessment = { entry: [0, 1, 1], targets: [
      { id: "study", name: "Study", feet: [2, 1, 1] }, { id: "loft", name: "Loft", feet: [6, 1, 1] },
    ] };
    const inspect = () => invoke("workflow.get", { assessment });
    const beam = [1, 2].map(y => ({ x: 4, y, z: 1, state: "minecraft:stone" }));
    const clear = await inspect();
    await edit(beam);
    const blocked = await inspect();
    await edit(beam.map(block => ({ ...block, state: "minecraft:air" })));
    const repaired = await inspect();
    return [clear, blocked, repaired];
  });
  assert.deepEqual(reports.map(row => row.report.assessment.reached), [2, 1, 2]);
  assert.deepEqual(reports.map(row => row.report.verdict.walkStatus), ["passed", "blocked", "passed"]);
  assert.deepEqual(reports[1].report.assessment.targets.map(({ id, status }) => [id, status]), [["study", "reached"], ["loft", "blocked"]]);
  assert.equal(new Set(reports.map(row => row.snapshot.revision)).size, 3);
});

test("N3 retains the declared delivery across approval, reload and rerun, and requires fresh approval for changed targets", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const delivery = { kind: "walkable", entry: [1, 1, 1], targets: [{ id: "study", name: "Study", feet: [2, 1, 1] }] };
    const revised = { ...delivery, targets: [{ ...delivery.targets[0], feet: [4, 1, 1] }] };
    await seed();
    await createHouseWorkflow(undefined, { humanApproval: true });
    await bindHousePalette();
    await step("plan.shell", "configure", { breakpoint: false }, "user");
    const draft = await fullStep("plan.shell", "execute", { macro: starterMacro(read().size), delivery });
    const invalid = await step("plan.shell", "approve", { delivery: { ...delivery, entry: [32, 1, 1] } }, "user")
      .then(reply => reply.error?.message, error => error.message);
    const intact = await readRun();
    await approve("plan.shell");
    await reload();
    const saved = (await readRun()).run.artifacts["plan.shell"];
    await step("plan.shell", "rerun");
    const again = await fullStep("plan.shell", "execute", { macro: starterMacro(read().size) });
    const denied = await example("build.shell").then(reply => reply.error?.message, error => error.message);
    const accepted = await step("plan.shell", "approve", { delivery: revised }, "user");
    const attemptedChange = await step("plan.shell", "approve", { delivery }, "user").then(reply => reply.error?.message, error => error.message);
    return { draft: draft.run.nodes["plan.shell"].status, invalid, intact: intact.run.runVersion === draft.run.runVersion,
      saved: saved.delivery, inherited: again.run.artifacts["plan.shell"].delivery, reapproval: again.run.nodes["plan.shell"].status, denied,
      edited: accepted.run.artifacts["plan.shell"].delivery, attemptedChange, delivery, revised, macro: scene().macro };
  });
  assert.equal(result.draft, "awaiting_review");
  assert.match(result.invalid, /delivery/);
  assert.equal(result.intact, true);
  assert.deepEqual(result.saved, result.delivery);
  assert.deepEqual(result.inherited, result.delivery);
  assert.equal(result.reapproval, "awaiting_review");
  assert.ok(result.denied);
  assert.deepEqual(result.edited, result.revised);
  assert.ok(result.attemptedChange);
  assert.equal(Object.hasOwn(result.macro, "delivery"), false);
});

test("adding a walkable declaration at N3 approval checks the plain submitted layout and binds it atomically", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await createHouseWorkflow(undefined, { humanApproval: true });
    await bindHousePalette();
    const draft = await fullStep("plan.shell", "execute", { macro: starterMacro(read().size) });
    const delivery = { kind: "walkable", entry: [0, 1, 0], targets: [{ id: "study", name: "Study", feet: [2, 1, 0] }] };
    const before = read();
    const approved = await step("plan.shell", "approve", { delivery }, "user");
    await reload();
    const stored = await persisted();
    return { prior: draft.run.artifacts["plan.shell"], delivery, size: before.size, artifact: stored.artifacts["plan.shell"],
      persistedVersion: stored.runVersion, approvedVersion: approved.run.runVersion, revisionDelta: read().revision - before.revision };
  });
  assert.equal(result.prior.requiredBounds, undefined);
  assert.equal(result.prior.delivery, undefined);
  assert.deepEqual(result.artifact.delivery, result.delivery);
  assert.deepEqual(result.artifact.requiredBounds, result.size);
  assert.equal(result.persistedVersion, result.approvedVersion);
  assert.equal(result.revisionDelta, 1);
});

test("the board checks named destinations before run creation and clears results on target edits", async t => {
  const { page } = await sandbox(t);
  page.on("pageerror", error => t.diagnostic(error.message));
  await page.route("https://piston-data.mojang.com/**", route => route.abort());
  await page.goto(new URL("/", page.url()).href);
  await page.getByRole("navigation", { name: "工作室导航" }).getByRole("button", { name: "工作流画板" }).click();
  const board = page.getByRole("complementary", { name: "工作流画板" });
  await board.getByRole("button", { name: "检查通行" }).click();
  const dialog = board.getByRole("dialog", { name: "检查已保存场景的通行" });
  await dialog.getByText("高级坐标输入", { exact: true }).click();
  for (const [label, point] of [["入口", [1, 1, 1]], ["目的地 1", [2, 1, 1]]]) {
    for (const [index, axis] of ["X", "Y", "Z"].entries()) {
      await dialog.getByRole("spinbutton", { name: label + " " + axis, exact: true }).fill(String(point[index]));
    }
  }
  await dialog.getByRole("textbox", { name: "名称", exact: true }).fill("书房");
  await dialog.getByRole("button", { name: "运行检查" }).click();
  const report = dialog.getByRole("region", { name: "通行与专项覆盖" });
  await report.waitFor();
  assert.match(await report.innerText(), /通行已达 [01]\/1/);
  assert.match(await report.innerText(), /书房/);
  assert.match(await report.innerText(), /楼梯净高未评估 · 缺少楼梯导引/);
  await report.getByText("逐项检查覆盖").click();
  assert.match(await report.innerText(), /动线可达/);
  await page.evaluate(() => {
    const library = new BroadcastChannel("voxel-material-library");
    library.postMessage("refresh");
    library.close();
  });
  await dialog.getByText("场景或资源已改变，请重新检查。").waitFor();
  assert.equal(await report.count(), 0);
  await dialog.getByRole("button", { name: "运行检查" }).click();
  await report.waitFor();
  await dialog.getByRole("button", { name: "添加目的地" }).click();
  assert.equal(await report.count(), 0);
  await dialog.getByRole("button", { name: "移除目的地" }).last().click();
  await page.evaluate(async () => {
    const { loadProjectScene, readProjectHead, saveProjectPatch } = await import("/src/storage.ts");
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...rest) {
      const snapshot = message.input?.snapshot;
      if (snapshot?.source !== "scene") return send.call(this, message, ...rest);
      Worker.prototype.postMessage = send;
      void readProjectHead(snapshot.projectId).then(head => saveProjectPatch({
        head, opId: crypto.randomUUID(), summary: { title: head.summary.title + " (edited)" },
      }))
        .then(() => send.call(this, message, ...rest));
    };
  });
  await dialog.getByRole("button", { name: "运行检查" }).click();
  await dialog.getByText("场景或资源已改变，请重新检查。").waitFor();
  assert.equal(await report.count(), 0);
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  assert.equal(await board.getByRole("button", { name: "创建工作流", exact: true }).isEnabled(), true);
});

test("workflow stages use real snapshots and durable high-level receipts", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    const empty = await readRun();
    await createHouseWorkflow(undefined, { humanApproval: true });
    await step("plan.brief", "execute", { plan: {
      brief: "Two floors", style: "Stone", components: ["Shell"], roles: ["@wall", "@floor", "@roof", "@window", "@furniture"],
    } });
    await step("palette.roles", "execute", { bindings: {
      "@wall": "minecraft:stone_bricks", "@floor": "minecraft:oak_planks", "@roof": "minecraft:dark_oak_planks",
      "@window": "minecraft:glass", "@furniture": "minecraft:crafting_table",
    } });
    const original = read();
    const n3Args = await args("plan.shell", "execute", { macro: starterMacro(read().size) });
    const pending = await invoke("workflow.step", n3Args);
    const replay = await invoke("workflow.step", n3Args);
    const guides = scene().guides.length;
    const denied = await step("plan.shell", "approve").then(reply => reply.error?.message, error => error.message);
    await approve("plan.shell");
    const built = await fullStep("build.shell", "execute", await houseJobs("build.shell"));
    const afterDraft = read();
    const element = { min: [0, 0, 0], max: [16, 16, 16], faces: [] };
    const choice = { x: 0, y: 0, uvlock: false, model: { elements: [element], complete: true, cutout: false } };
    const previews = new Map([["minecraft:stone_bricks", { variants: [{ conditions: [], modelId: "minecraft:block/stone_bricks", choice }] }]]);
    host.previews = () => previews;
    const review = await fullStep("review.shell");
    const report = review.run.artifacts["review.shell"]?.report;
    const viewArgs = { runId: review.run.runId, candidateId: report.candidateId, viewId: report.views[0].viewId };
    await invoke("workflow.view", viewArgs);
    const missingVerdict = await step("review.shell", "approve").then(reply => reply.error?.message);
    const approveArgs = { ...await args("review.shell", "approve", { candidateId: report.candidateId, verdict: "pass" }), compact: false };
    await reload();
    element.max[1] = 8;
    const changedResources = await invoke("workflow.step", approveArgs).then(() => "", error => error.message);
    element.max[1] = 16;
    const approved = await invoke("workflow.step", approveArgs);
    const approvalReplay = await invoke("workflow.step", approveArgs);
    const collision = await invoke("workflow.step", { ...approveArgs, input: { verdict: "fail" } }).then(() => null, error => error.message);
    await invoke("workflow.view", viewArgs);
    const afterApproval = read();
    await edit([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
    const stale = await readRun();
    const expired = await invoke("workflow.view", viewArgs).then(() => null, error => error.message);
    return { empty, pending: pending.status, guideReplay: JSON.stringify(pending) === JSON.stringify(replay), guides,
      denied, unchangedDraft: afterDraft.revision === original.revision + 1 && afterDraft.blocks.length === 0,
      producerStatus: built.run.nodes["build.shell"].status, leaks: Object.hasOwn(built.run.artifacts["build.shell"].candidate, "changes"),
      reportErrors: report.hardErrors, missingVerdict, changedResources, accepted: approved.run.nodes["build.shell"].status,
      approvalReplay: JSON.stringify(approved) === JSON.stringify(approvalReplay), collision, expired,
      acceptedOnce: afterApproval.revision === afterDraft.revision + 1 && afterApproval.timeline.position === afterDraft.timeline.position + 1,
      stale: stale.status, pinned: !!stale.run.pinnedReports["review.shell"], parts: parts().map(part => part.id),
      refreshes: calls.refreshes, frames: calls.renders.map(frame => frame.blocks) };
  });
  assert.equal(result.empty.run, null);
  assert.equal(result.pending, "waiting_for_user");
  assert.equal(result.guideReplay, true);
  assert.ok(result.guides > 0);
  assert.match(result.denied, /Only the Studio user/);
  assert.equal(result.unchangedDraft, true);
  assert.equal(result.producerStatus, "awaiting_review");
  assert.equal(result.leaks, false);
  assert.equal(result.reportErrors, 0);
  assert.match(result.missingVerdict, /visual verdict/);
  assert.match(result.changedResources, /resources have changed/);
  assert.equal(result.accepted, "succeeded");
  assert.equal(result.approvalReplay, true);
  assert.match(result.collision, /different arguments/);
  assert.equal(result.acceptedOnce, true);
  assert.equal(result.stale, "stale");
  assert.equal(result.pinned, true);
  assert.match(result.expired, /changed|stale/);
  assert.deepEqual(result.parts, ["user-part"]);
  assert.equal(result.refreshes, 2);
  assert.ok(result.frames[0] > 0);
  assert.equal(result.frames[0], result.frames[1]);
});

test("strict run creation, attachment and archived-project unlock share the guarded service", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    const { revision } = await create(strictPhotoGraph());
    const afterCreate = read();
    const { prepareAgentProgram } = await import("/src/agentPrograms.ts");
    const { projectId, contextRevision } = afterCreate;
    const host = { owner: "early-sketch", windowId: "agent-window", projectId, verify: () => {}, read: () => ({ build: read() }) };
    const early = await prepareAgentProgram(host, { opId: "early-sketch", guards: { projectId, revision, contextRevision },
      code: 'voxel.block(0,0,0,"minecraft:stone")', label: "Preconstruction sketch" });
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const image = { base64: canvas.toDataURL("image/png").split(",")[1], facing: "front" };
    const { nodeId, action, ...guards } = await args("ref.photo");
    const request = { ...guards, image };
    const attached = await invoke("workflow.attach_reference", request);
    const replayed = await invoke("workflow.attach_reference", request);
    const collision = await invoke("workflow.attach_reference", { ...request, image: { ...image, facing: "back" } })
      .then(() => null, error => error.message);
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    const { unlockProjectWithoutWorkflow } = await import("/src/workflowReplicationServiceStorage.ts");
    const activeDenied = await unlockProjectWithoutWorkflow(read(), () => {}).then(() => null, error => error.message);
    const freeArgs = await args("ref.photo", "configure", { operation: "mode", mode: "free" });
    const modeDenied = await invoke("workflow.step", freeArgs).then(reply => reply.error?.message, error => error.message);
    const activeFree = await invoke("workflow.step", freeArgs, "user");
    const modeReplay = await invoke("workflow.step", freeArgs, "user");
    const sameMode = await step("ref.photo", "configure", { operation: "mode", mode: "free" }, "user");
    const strict = await step("ref.photo", "configure", { operation: "mode", mode: "strict_replication" }, "user");
    await archiveWorkflowRun(projectId, strict.run.runVersion);
    const stillStrict = read().workflowMode;
    const unlocked = await unlockProjectWithoutWorkflow(read(), () => {});
    await reload();
    await create(authoredShellGraph({ interior: false, style: true, roles: true }));
    const free = await readRun();
    const { nodeId: _node, action: _action, ...freeGuards } = await args("plan.brief");
    const freeAttachment = await invoke("workflow.attach_reference", { ...freeGuards, image });
    const { refId, sha256, width, height } = freeAttachment.asset;
    const styled = await step("ref.style", "configure", { operation: "reference", budgets: [],
      pack: { mode: "style", references: [{ refId, sha256, width, height, facing: "-z", source: "Local inspiration" }],
        checklist: [], overrides: [] } });
    const startedStyle = await example("plan.brief");
    const styleReview = await invoke("workflow.get", { review: { scopeId: "root" } });
    return { revision, afterCreate, early, attached, replayed, collision, activeDenied, modeDenied, activeFree, modeReplay, sameMode, stillStrict,
      unlocked: unlocked.summary.workflowMode, free: free.run.preset, freeAttachment, afterFree: read().workflowMode,
      styled, startedStyle, styleReview };
  });
  assert.equal(result.revision, result.afterCreate.revision);
  assert.equal(result.afterCreate.workflowMode, "strict_replication");
  assert.equal(result.early.previewOnly, true);
  assert.equal(result.early.applied, false);
  assert.equal(result.attached.revision, result.revision + 1);
  assert.equal(result.attached.runVersion, 2);
  assert.equal(result.attached.asset.nodeId, "reference");
  assert.equal(Object.hasOwn(result.attached.asset, "base64"), false);
  assert.deepEqual(result.replayed, result.attached);
  assert.match(result.collision, /different arguments/);
  assert.match(result.activeDenied, /changed/);
  assert.match(result.modeDenied, /Only the Studio user/);
  assert.equal(result.activeFree.revision, result.attached.revision + 1);
  assert.equal(result.activeFree.run.runVersion, result.attached.runVersion + 1);
  assert.deepEqual(result.modeReplay, result.activeFree);
  assert.equal(result.sameMode.revision, result.activeFree.revision);
  assert.equal(result.sameMode.run.runVersion, result.activeFree.run.runVersion + 1);
  assert.equal(result.stillStrict, "strict_replication");
  assert.equal(result.unlocked, "free");
  assert.equal(result.free, "standard");
  assert.equal(result.freeAttachment.asset.facing, "front");
  assert.equal(result.afterFree, "free");
  assert.equal(result.styled.run.runVersion, result.freeAttachment.runVersion + 1);
  assert.equal(result.startedStyle.run.currentInstance, "palette.roles");
  assert.equal(result.styleReview.pack.mode, "style");
  assert.equal(result.styleReview.gate, null);
});

for (const compact of [false, true]) {
  test(`nextGate preserves completed steps and replays a ${compact ? "compact" : "full"} input failure`, async t => {
    const { context, page } = await sandbox(t);
    await page.evaluate(async () => {
      await seed();
      await create(strictPhotoGraph(), { humanApproval: true });
    });
    const pack = await attachPhoto(page, "strict");
    const failure = await page.evaluate(async ({ pack, compact }) => {
      const { refId } = pack.references[0];
      pack.datum = { origin: { x: 0, y: 0, z: 0 }, front: "+z", blocksPerMeter: 1 };
      pack.checklist = [{ checkId: "facade-ratio", label: "Facade height and width", priority: "P0", layer: "layout",
        refId, refBox: { x: 0.15, y: 0.15, width: 0.7, height: 0.7 },
        expected: { kind: "ratio", value: 7 / 13, tolerance: 0.01 }, guideIds: ["shell"],
        geometry: { kind: "towerRatio", tower: "shell" } }];
      await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
      await step("ref.photo", "approve", { operation: "G0" }, "user");
      const briefInput = { plan: {} };
      const invalidBrief = await step("plan.brief", "execute", briefInput);
      const firstRequest = { ...await args("plan.brief", "execute", { operation: "nextGate", inputs: { "plan.brief": briefInput } }), compact };
      const firstResult = await invoke("workflow.step", firstRequest);
      const invalid = { bindings: [] };
      const request = { ...await args("plan.brief", "execute", { operation: "nextGate", inputs: {
        "plan.brief": { useExample: true }, "palette.roles": invalid,
      } }), compact };
      const before = await persisted();
      const result = await invoke("workflow.step", request);
      const direct = await step("palette.roles", "execute", invalid);
      return { before, request, result, direct, after: await persisted(), invalidBrief, firstRequest, firstResult,
        project: read(), scene: scene() };
    }, { pack, compact });
    const { request, before, result, direct, after, invalidBrief, firstRequest, firstResult } = failure;
    assert.equal(invalidBrief.error.message, "input.plan.brief: required field missing");
    assert.deepEqual(firstResult.error, invalidBrief.error);
    assert.equal(firstResult.run.runVersion, firstRequest.expectedRunVersion);
    assert.equal(firstResult.run.currentInstance, "plan.brief");
    assert.equal(direct.error.code, "invalid_workflow_input");
    assert.equal(direct.error.message, "input.bindings must be an object.");
    assert.ok(direct.error.exampleInput.bindings);
    assert.deepEqual(result.inputError, { ...direct.error, nodeId: "palette.roles" });
    assert.equal(result.run.runVersion, request.expectedRunVersion + 4);
    assert.equal(result.run.runVersion, after.runVersion);
    assert.equal(result.run.currentInstance, "palette.roles");
    assert.equal(after.nodes["plan.brief"].status, "succeeded");
    assert.equal(after.nodes["plan.brief"].attempt, before.nodes["plan.brief"].attempt + 1);
    assert.equal(after.nodes["palette.roles"].status, "ready");
    assert.equal(after.nodes["palette.roles"].attempt, before.nodes["palette.roles"].attempt);
    if (compact) {
      assert.equal(result.delta.fromRunVersion, request.expectedRunVersion);
      assert.equal(result.delta.toRunVersion, result.run.runVersion);
      assert.ok(result.delta.changedArtifactNodeIds.includes("plan.brief"));
    }

    const reopened = await openPage(context);
    const recovered = await reopened.evaluate(async ({ request, result }) => {
      await reload();
      const replay = await invoke("workflow.step", request);
      const afterReplay = await persisted();
      const corrected = await invoke("workflow.step", {
        ...await args("palette.roles", "execute", { operation: "nextGate", inputs: {
          "palette.roles": result.inputError.exampleInput, "plan.macro": { macro: starterMacro(read().size) },
        } }), compact: request.compact,
      });
      return { replay, afterReplay, corrected, final: await persisted(), project: read(), scene: scene() };
    }, { request, result });
    assert.deepEqual(recovered.replay, result);
    assert.deepEqual(recovered.afterReplay, after);
    assert.equal(recovered.corrected.inputError, undefined);
    assert.equal(recovered.corrected.run.currentInstance, "plan.macro");
    assert.equal(recovered.corrected.run.runVersion, result.run.runVersion + 6);
    assert.deepEqual(recovered.final.nodes["plan.brief"], after.nodes["plan.brief"]);
    assert.deepEqual(recovered.final.artifacts["plan.brief"], after.artifacts["plan.brief"]);
    assert.equal(recovered.final.nodes["palette.roles"].status, "succeeded");
    assert.equal(recovered.final.nodes["plan.macro"].status, "awaiting_review");
    assert.deepEqual(recovered.project, failure.project);
    assert.deepEqual(recovered.scene, failure.scene);
  });
}

test("replication gates review real stored geometry and atomically approve the repaired shell", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const reject = promise => promise.then(reply => reply.error?.message ?? null, error => error.message);
    const point = (x, y, z) => ({ x, y, z });
    const bounds = (x, y, z, X, Y, Z) => ({ min: point(x, y, z), max: point(X, Y, Z) });
    const review = options => invoke("workflow.get", { review: { scopeId: "root", ...options } });
    const canvas = Object.assign(document.createElement("canvas"), { width: 128, height: 96 });
    canvas.getContext("2d").fillRect(0, 0, canvas.width, canvas.height);
    const image = { base64: canvas.toDataURL().split(",")[1], facing: "front" };
    const refBox = { x: 0.2, y: 0.15, width: 0.65, height: 0.65 };
    const candBox = { x: 0.25, y: 0.1, width: 0.5, height: 0.7 };
    const macro = { front: "+z", storeys: [], guides: [
      { guideId: "tower", kind: "mass", name: "Tower", boxes: [bounds(2, 0, 2, 5, 7, 5)] },
      { guideId: "plinth", kind: "foundation", name: "Plinth", boxes: [bounds(0, 0, 0, 0, 0, 0)] },
    ] };
    await seed({ width: 4, height: 4, length: 4 }, false);
    const created = await create(strictPhotoGraph(), { humanApproval: true });
    const gates = [(await review()).gate];
    const beforeG0 = { ...await args("ref.photo", "execute", { operation: "nextGate" }), compact: false };
    const stoppedAtReference = (await invoke("workflow.step", beforeG0)).status;
    const noPlanning = await reject(step("plan.brief", "execute", {}));
    const { nodeId, action, ...attachArgs } = await args("ref.photo");
    const { asset } = await invoke("workflow.attach_reference", { ...attachArgs, image });
    const { refId, sha256, width, height } = asset;
    const { nodeId: _backNode, action: _backAction, ...backAttachArgs } = await args("ref.photo");
    const { asset: back } = await invoke("workflow.attach_reference", { ...backAttachArgs, image: { ...image, facing: "back" } });
    const camera = { refId, eye: point(4, 5, 18), target: point(4, 4, 3), fov: 50, anchors: [], referenceBaseline: 0.7 };
    const backCamera = { ...camera, refId: back.refId, eye: point(4, 5, -12) };
    const cameraInput = { camera, additionalCameras: [backCamera] };
    const pack = { mode: "strict", references: [
      { refId, sha256, width, height, source: "Studio front image", facing: "+z" },
      { refId: back.refId, sha256: back.sha256, width: back.width, height: back.height, source: "Studio rear image", facing: "-z" },
    ],
      datum: { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1 }, overrides: [],
      checklist: [{
        checkId: "tower-ratio", label: "Tower height", priority: "P0", layer: "layout",
        refId, refBox, expected: { kind: "ratio", value: 2, tolerance: 0.1 }, guideIds: ["tower"],
        geometry: { kind: "towerRatio", tower: "tower" },
      }, {
        checkId: "tower-trim", label: "Tower trim", priority: "P1", layer: "build",
        refId: back.refId, refBox, expected: { kind: "count", value: 1 }, guideIds: ["tower"],
      }],
    };
    const configured = await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
    const g0 = await Promise.all(["user", "provider"].map(async caller => [
      await invoke("workflow.get", { compact: true }, caller), await invoke("workflow.get", {}, caller),
    ]));
    const rejectedAgent = await reject(step("ref.photo", "approve", { operation: "G0" }));
    const locked = await invoke("workflow.step", { ...await args("ref.photo", "approve", { operation: "G0" }), compact: true }, "user");
    const { nodeId: _node, action: _action, ...frozenArgs } = await args("ref.photo");
    const frozen = await reject(invoke("workflow.attach_reference", { ...frozenArgs, image }));
    const nextArgs = { ...await args("plan.brief", "execute", { operation: "nextGate", inputs: {
      "plan.brief": { useExample: true }, "palette.roles": { useExample: true }, "plan.macro": { macro },
    } }), compact: true };
    const interrupt = new AbortController();
    let updates = 0;
    const afterN1 = () => { if (++updates === 3) interrupt.abort(new Error("Stop after the saved plan.brief step.")); };
    window.addEventListener("voxel-workflow-update", afterN1);
    const interrupted = await reject(invoke("workflow.step", nextArgs, "mcp", interrupt.signal));
    window.removeEventListener("voxel-workflow-update", afterN1);
    const midway = await readRun();
    const draft = await invoke("workflow.step", nextArgs);
    const nextReplay = await invoke("workflow.step", nextArgs);
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { workflowDigest } = await import("/src/workflowRunState.ts");
    const parentOperation = await workflowDigest(nextArgs.opId);
    const startClaim = async operation => libraryStorage().get("workflowReceipts",
      JSON.stringify([read().projectId, "workflow-start:" + operation]));
    const parentClaim = await startClaim(parentOperation);
    const fullClaim = await startClaim(await workflowDigest(beforeG0.opId));
    const childClaim = await startClaim(await workflowDigest("next-gate:" + parentOperation + ":plan.brief"));
    const g1Full = await invoke("workflow.get", {}, "mcp");
    const g1UserFull = await invoke("workflow.get", {}, "user");
    const g1UserCompact = await invoke("workflow.get", { compact: true }, "user");
    const collision = await reject(invoke("workflow.step", { ...nextArgs, input: { operation: "nextGate" } }));
    gates.push((await review()).gate);
    const cursorBeforeG1 = read().timeline.position;
    await step("plan.macro", "configure", { operation: "camera", ...cameraInput });
    const page1 = await review({ offset: 0, limit: 1 });
    const page2 = await review({ offset: 1, limit: 1 });
    const badScope = await reject(invoke("workflow.get", { review: { scopeId: "different" } }));
    const invalidOffset = await reject(review({ offset: 3 }));
    const pair = { runId: created.run.runId, stage: "G1", kind: "pair", refId };
    const g1Image = await invoke("workflow.view", pair);
    const g1BackImage = await invoke("workflow.view", { ...pair, refId: back.refId });
    const g1Crop = await invoke("workflow.view", { ...pair, kind: "crop", checkId: "tower-ratio" });
    const spoofedView = await reject(invoke("workflow.view", { ...pair, candidateId: "fake" }));
    const originalBitmap = window.createImageBitmap;
    let unblock;
    const wait = new Promise(resolve => { unblock = resolve; });
    let entered;
    const enteredDecode = new Promise(resolve => { entered = resolve; });
    window.createImageBitmap = async (...params) => {
      entered();
      await wait;
      return originalBitmap(...params);
    };
    let staleRendered;
    try {
      const rendering = reject(invoke("workflow.view", pair));
      await Promise.race([enteredDecode, rendering.then(error => { throw new Error(error ?? "Render did not wait for the image."); })]);
      await step("plan.macro", "configure", { operation: "camera", ...cameraInput });
      unblock();
      staleRendered = await rendering;
    } finally {
      unblock();
      window.createImageBitmap = originalBitmap;
    }
    const g1 = { operation: "G1", ...cameraInput, budgets: [], confirmExpansion: true };
    const directG1 = await reject(step("plan.macro", "approve", {}, "user"));
    const mcpG1 = await reject(step("plan.macro", "approve", g1));
    const noExpansion = await reject(step("plan.macro", "approve", { ...g1, confirmExpansion: false }, "user"));
    scope.writeRange = bounds(0, 0, 0, 3, 3, 3);
    scope.contextRevision++;
    const wrongScope = await reject(step("plan.macro", "approve", g1, "user"));
    scope.writeRange = null;
    scope.contextRevision++;
    const g1Request = { ...await args("plan.macro", "approve", g1), compact: true };
    const g1Approved = await invoke("workflow.step", g1Request, "user");
    const g1Replay = await invoke("workflow.step", g1Request, "user");
    const afterG1 = read();
    const g1Stored = await persisted();
    const childArgs = { ...await args("build.shell", "execute", { operation: "nextGate", inputs: { "build.shell": { jobs: [
      { guideId: "tower", partId: "tower-stone", code: 'voxel.box(2,0,2,5,3,5,"bricks")' },
      { guideId: "plinth", partId: "plinth-stone", code: 'voxel.block(0,0,0,"stone")' },
    ] } } }), compact: false };
    const pending = await invoke("workflow.step", childArgs);
    gates.push((await review()).gate);
    const currentView = { ...pair, stage: "Check-2" };
    const check2Image = await invoke("workflow.view", currentView);
    const check2Back = await invoke("workflow.view", { ...currentView, refId: back.refId });
    const rejectedCamera = await reject(invoke("workflow.view", { ...currentView, camera }));
    const rejectedPacket = await reject(invoke("workflow.view", { ...currentView, packetId: "forged" }));
    const critic = await review({ critic: true });
    const g2Compact = await invoke("workflow.get", { compact: true });
    const g2Full = await readRun();
    const { stage, packetId, criticRefIds } = g2Compact.review;
    const criticImage = await invoke("workflow.view", { runId: g2Compact.run.runId, stage, packetId, kind: "pair", refId: criticRefIds[0] });
    const proofFor = ({ items, hashes }) => ({ version: 1, scopeId: "root", hashes, items: items.map(({ item }) => ({
      checkId: item.checkId, expected: item.expected, observed: { kind: item.expected.kind, value: item.expected.value },
      refBox: item.refBox, candBox, verdict: "pass", route: { kind: "none" },
    })) });
    const firstReview = await review();
    const proof = proofFor(firstReview);
    const empty = await reject(step("review.g2", "approve", { operation: "G2", receipt: { ...proof, items: [] } }, "user"));
    const missingP0 = await reject(step("review.g2", "approve", { operation: "G2", receipt: { ...proof, items: proof.items.slice(1) } }, "user"));
    const bare = await reject(step("review.g2", "approve", { verdict: "pass" }, "user"));
    const falsePass = await reject(step("review.g2", "approve", { operation: "G2", receipt: proof }, "user"));
    const autoRollback = await reject(step("build.shell", "rollback", {}));
    const bareRepair = await reject(step("review.g2", "rerun", { partIds: ["tower-stone"] }));
    const unpairedCrop = await reject(invoke("workflow.view", { ...currentView, kind: "crop", checkId: "tower-ratio" }));
    const evidenceArgs = await args("review.g2", "configure", { operation: "evidence", receipt: proof });
    const recorded = await invoke("workflow.step", evidenceArgs);
    const evidenceReplay = await invoke("workflow.step", evidenceArgs);
    const afterClaim = await review();
    const check2Crop = await invoke("workflow.view", { ...currentView, kind: "crop", checkId: "tower-ratio" });
    const repairArgs = { ...await args("review.g2", "rerun", { operation: "repair", checkId: "tower-ratio" }), compact: false };
    const repair = await invoke("workflow.step", repairArgs);
    const repairReplay = await invoke("workflow.step", repairArgs);
    const staleImage = await reject(invoke("workflow.view", currentView));
    const { prepareAgentProgram } = await import("/src/agentPrograms.ts");
    const oldHost = { owner: "agent-one", windowId: "agent-window", projectId: read().projectId, verify: () => {}, read: () => ({ build: read() }) };
    const { projectId, revision, contextRevision } = read();
    const workflowTarget = { guideId: "tower", partId: "tower-stone" };
    const previewInput = { opId: "tower-preview", guards: { projectId, revision, contextRevision },
      code: 'voxel.scope("tower", () => voxel.box(0,0,0,3,7,3,"minecraft:bricks"))', label: "Tower repair",
    };
    const unbound = await reject(prepareAgentProgram(oldHost, { ...previewInput, opId: "unbound-tower-preview" }));
    const oldPreview = await prepareAgentProgram(oldHost, { ...previewInput, workflowTarget });
    const previewArgs = await args("build.shell", "execute", { previewId: oldPreview.previewId, ...workflowTarget });
    const consume = (input, owner = oldHost.owner, windowId = oldHost.windowId) =>
      invoke("workflow.step", input, "mcp", undefined, owner, undefined, windowId);
    const borrowed = await reject(consume(previewArgs, "agent-two"));
    if (!await reject(consume(previewArgs, oldHost.owner, "different-window"))) throw Error("A different window consumed the draft");
    for (const other of [{ partId: "other" }, { guideId: "other" }]) {
      if (!await reject(consume({ ...previewArgs, input: { ...previewArgs.input, ...other } }))) throw Error("A different target consumed the draft");
    }
    const fixedBuild = await consume(previewArgs);
    const stolenReplay = await reject(consume(previewArgs, "agent-two"));
    const secondPending = await fullStep("review.g2", "execute", {});
    const newProof = proofFor(await review());
    const expiredProof = await reject(step("review.g2", "approve", { operation: "G2", receipt: proof }, "user"));
    const expiredPacket = await reject(invoke("workflow.view", critic.views[0].request));
    const mcpG2 = await reject(step("review.g2", "approve", { operation: "G2", receipt: newProof }));
    const finalArgs = { ...await args("review.g2", "approve", { operation: "G2", receipt: newProof }), compact: true };
    const beforeG2 = read();
    const final = await invoke("workflow.step", finalArgs, "user");
    const finalReplay = await invoke("workflow.step", finalArgs, "user");
    const afterG2 = read();
    const committedScene = scene();
    const g2Stored = await persisted();
    const approvedImage = await invoke("workflow.view", currentView);
    await edit([{ x: 1, y: 0, z: 1, state: "minecraft:stone" }]);
    const imageAfterEdit = await reject(invoke("workflow.view", currentView));
    const reviewAfterEdit = await reject(review());
    return { gates, stoppedAtReference, noPlanning, configured: configured.run.runVersion, locked, g0, parentOrigin: parentClaim.start,
      fullOrigin: fullClaim.start, childOrigin: childClaim.start,
      rejectedAgent, frozen, interrupted, midway, draft, externalVersion: nextArgs.expectedRunVersion, nextReplay, collision, g1Full, g1UserFull, g1UserCompact, cursorBeforeG1, page1, page2, badScope, invalidOffset,
      g1Panel: g1Image.panel, g1CropPanel: g1Crop.panel, g1Back: g1BackImage.refId, spoofedView, staleRendered, directG1, mcpG1, noExpansion, wrongScope,
      g1Approved, g1Replay, afterG1, g1Proofs: g1Stored.checkReceipts.map(entry => entry.nodeId), frozenCamera: g1Stored.replication.camera,
      frozenAdditional: g1Stored.replication.additionalCameras, camera, backCamera, pending, check2Panel: check2Image.panel,
      check2Back: check2Back.refId, g2Compact, g2Full, rejectedCamera, rejectedPacket, critic, criticImg: criticImage.image.mimeType, criticRefId: criticImage.refId,
      firstReview, empty, missingP0, bare, falsePass, autoRollback, bareRepair, unpairedCrop, recorded, evidenceReplay, afterClaim,
      check2Crop: check2Crop.panel, repair, repairReplay, staleImage, unbound, previewOnly: oldPreview.previewOnly,
      borrowed, fixedBuild, stolenReplay, secondPending, expiredProof, expiredPacket, mcpG2, beforeG2, final, finalReplay, afterG2,
      shell: committedScene.shellLock, scopeLock: committedScene.scopeLock, g2Proofs: g2Stored.checkReceipts.map(entry => entry.nodeId),
      approvedImage: approvedImage.image.mimeType, imageAfterEdit, reviewAfterEdit };
  });
  assert.deepEqual(result.gates, ["G0", "G1", "G2"]);
  assert.equal(result.stoppedAtReference, "waiting_for_user");
  assert.match(result.noPlanning, /G0/);
  assert.equal(result.locked.run.runVersion, result.configured + 1);
  assert.equal(result.locked.delta.operation, "G0");
  for (const [compact, full] of result.g0) {
    assert.equal(compact.review, undefined);
    assert.deepEqual(compact.run.availableCommands, full.run.availableCommands);
    assert.deepEqual(compact.run.nodeContract, full.run.nodeContract);
  }
  assert.match(result.rejectedAgent, /human decision/);
  assert.match(result.frozen, /frozen by G0/);
  assert.match(result.interrupted, /saved plan.brief step/);
  assert.equal(result.midway.run.currentInstance, "palette.roles");
  assert.equal(result.midway.run.nodes["plan.brief"].attempt, 1);
  assert.equal(result.draft.run.currentInstance, "plan.macro");
  assert.equal(result.draft.delta.fromRunVersion, result.externalVersion);
  assert.equal(result.draft.delta.toRunVersion, result.externalVersion + 8);
  assert.equal(result.parentOrigin.runVersion, result.externalVersion);
  assert.equal(result.fullOrigin, undefined);
  assert.equal(result.childOrigin.runVersion, result.externalVersion + 1);
  assert.equal(result.childOrigin.graphFingerprint, result.parentOrigin.graphFingerprint);
  assert.equal(result.draft.delta.changedNodes.find(node => node.id === "plan.brief").attempt, 1);
  assert.deepEqual(result.draft.delta.changedArtifactNodeIds, ["plan.brief", "palette.roles", "plan.macro"]);
  assert.deepEqual(result.draft.run.availableCommands, result.g1Full.run.availableCommands);
  assert.deepEqual(result.draft.run.nodeContract, result.g1Full.run.nodeContract);
  assert.deepEqual(result.g1UserCompact.run.availableCommands, result.g1UserFull.run.availableCommands);
  assert.deepEqual(result.g1UserCompact.run.nodeContract, result.g1UserFull.run.nodeContract);
  assert.equal(result.draft.review.stage, "G1");
  assert.equal(result.draft.review.verdict, undefined);
  assert.deepEqual(result.draft.review.checks.map(check => check.checkId), ["tower-ratio", "tower-trim"]);
  assert.deepEqual(result.nextReplay, result.draft);
  assert.match(result.collision, /different arguments/);
  assert.equal(result.cursorBeforeG1, 0);
  assert.deepEqual(result.page1.items.map(row => row.item.checkId), ["tower-ratio"]);
  assert.deepEqual(result.page2.items.map(row => row.item.checkId), ["tower-trim"]);
  assert.equal(result.page1.total, 2);
  for (const guard of ["runId", "runVersion", "revision", "contextRevision"]) {
    assert.notEqual(result.page1[guard], undefined);
    assert.equal(result.page1[guard], result.page2[guard]);
    assert.equal(result.critic[guard], result.firstReview[guard]);
  }
  assert.match(result.badScope, /root/);
  assert.match(result.invalidOffset, /offset/);
  assert.equal(result.g1Panel.width, 128);
  assert.equal(result.g1Back, result.backCamera.refId);
  assert.ok(result.g1CropPanel.width < result.g1Panel.width);
  assert.match(result.spoofedView, /Unexpected/);
  assert.match(result.staleRendered, /changed/);
  assert.match(result.directG1, /named workflow operation/);
  assert.match(result.mcpG1, /human decision/);
  assert.match(result.noExpansion, /expansion/);
  assert.match(result.wrongScope, /write range/);
  assert.deepEqual(result.g1Replay, result.g1Approved);
  assert.equal(result.g1Approved.guards.revision, result.afterG1.revision);
  assert.equal(result.g1Approved.delta.operation, "G1");
  assert.deepEqual(result.afterG1.size, { width: 6, height: 8, length: 6 });
  assert.equal(result.afterG1.expandable, false);
  assert.equal(result.afterG1.blocks.length, 0);
  assert.equal(result.afterG1.timeline.position, 1);
  assert.deepEqual(result.g1Proofs, ["plan.macro"]);
  assert.deepEqual(result.frozenCamera, result.camera);
  assert.deepEqual(result.frozenAdditional, [result.backCamera]);
  assert.equal(result.pending.run.artifacts["review.g2"].report.hardErrors, 0);
  assert.equal(result.check2Panel.width, 128);
  assert.equal(result.check2Back, result.backCamera.refId);
  assert.match(result.rejectedCamera, /frozen camera/);
  assert.match(result.rejectedPacket, /packet/);
  assert.equal(Object.hasOwn(result.critic, "pack"), false);
  assert.deepEqual(result.critic.items.map(({ item }) => item.checkId), ["tower-trim"]);
  assert.equal(result.criticImg, "image/png");
  assert.equal(result.g2Compact.review.packetId, result.critic.packetId);
  assert.deepEqual(result.g2Compact.review.hashes, result.critic.hashes);
  assert.deepEqual(result.g2Compact.run.availableCommands, result.g2Full.run.availableCommands);
  assert.deepEqual(result.g2Compact.run.nodeContract, result.g2Full.run.nodeContract);
  assert.equal(result.criticRefId, result.backCamera.refId);
  assert.equal(result.firstReview.items[0].evidence.verdict, "fail");
  assert.match(result.empty, /receipt.items: expected/);
  assert.match(result.missingP0, /missing P0/);
  assert.match(result.bare, /named workflow operation/);
  assert.match(result.falsePass, /blocking checks/);
  assert.match(result.autoRollback, /Only the Studio user/);
  assert.match(result.bareRepair, /named workflow operation/);
  assert.match(result.unpairedCrop, /no current paired evidence/);
  assert.deepEqual(result.evidenceReplay, result.recorded);
  assert.equal(result.recorded.run.runVersion, result.pending.run.runVersion + 1);
  assert.equal(result.afterClaim.items[0].evidence.verdict, "fail");
  assert.ok(result.check2Crop.width < result.check2Panel.width);
  assert.deepEqual(result.repair.run.nodes["build.shell"].stalePartIds, ["tower-stone"]);
  assert.deepEqual(result.repairReplay, result.repair);
  assert.match(result.staleImage, /expired/);
  assert.match(result.unbound, /workflowTarget/);
  assert.equal(result.previewOnly, true);
  assert.match(result.borrowed, /agent connection/);
  assert.equal(result.fixedBuild.run.currentInstance, "review.g2");
  assert.match(result.stolenReplay, /different arguments/);
  assert.equal(result.secondPending.run.artifacts["review.g2"].report.hardErrors, 0);
  assert.match(result.expiredProof, /stale replication receipt/);
  assert.match(result.expiredPacket, /stale packet/);
  assert.match(result.mcpG2, /human decision/);
  assert.deepEqual(result.finalReplay, result.final);
  assert.equal(result.final.run.currentInstance, null);
  assert.equal(result.final.run.nodeContract, null);
  assert.equal(result.final.delta.operation, "G2");
  assert.equal(result.final.review.candidateId, result.secondPending.run.artifacts["review.g2"].report.candidateId);
  assert.equal(result.afterG2.revision, result.beforeG2.revision + 1);
  assert.equal(result.afterG2.timeline.position, result.beforeG2.timeline.position + 1);
  assert.deepEqual(result.shell.partIds, ["plinth-stone", "tower-stone"]);
  assert.deepEqual(result.scopeLock, { ...result.shell, scopeId: "root" });
  assert.deepEqual(result.g2Proofs, ["plan.macro", "build.shell"]);
  assert.equal(result.approvedImage, "image/png");
  assert.match(result.imageAfterEdit, /changed/);
  assert.match(result.reviewAfterEdit, /changed/);
});

test("strict N5 repairs actual stair findings with exact N4 jobs even when Check-2 passes", async t => {
  const { page } = await sandbox(t);
  const graphUrl = viteFsUrl(new URL("../../packages/core/src/workflowGraph.ts", import.meta.url));
  const result = await page.evaluate(async graphUrl => {

    const reject = promise => promise.then(reply => reply.error?.message ?? null, error => error.message);
    const point = (x, y, z) => ({ x, y, z });
    const box = (x, y, z, X, Y, Z) => ({ min: point(x, y, z), max: point(X, Y, Z) });
    const review = () => invoke("workflow.get", { review: { scopeId: "root", limit: 1 } });
    await seed({ width: 16, height: 16, length: 16 });
    await create(strictPhotoGraph(), { humanApproval: true });
    const { nodeId, action, ...guards } = await args("ref.photo");
    const canvas = Object.assign(document.createElement("canvas"), { width: 48, height: 48 });
    const { asset: { refId, sha256, width, height } } = await invoke("workflow.attach_reference", { ...guards,
      image: { base64: canvas.toDataURL().split(",")[1], facing: "front" } });
    const refBox = { x: 0.2, y: 0.15, width: 0.65, height: 0.65 };
    const pack = { mode: "strict", references: [{ refId, sha256, width, height, source: "Stair fixture", facing: "+z" }],
      datum: { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1 }, overrides: [],
      checklist: [{ checkId: "tower", label: "Tower height", priority: "P0", layer: "layout", refId, refBox,
        expected: { kind: "ratio", value: 2, tolerance: 0.1 }, guideIds: ["tower"],
        geometry: { kind: "towerRatio", tower: "tower" } }],
    };
    const macro = { front: "+z", storeys: [], guides: [
      { guideId: "annex", kind: "mass", name: "Interior exhibit", boxes: [box(6,0,4,8,3,5)] },
      { guideId: "tower", kind: "mass", name: "Tower", boxes: [box(2, 0, 2, 5, 7, 5)] },
      { guideId: "stairs", kind: "stair", name: "Stair", layoutFeature: "stair_edge", boxes: [box(7, 0, 3, 9, 4, 3)] },
      { guideId: "cover", kind: "shell", name: "Stair cover", boxes: [box(9, 0, 3, 10, 4, 3)] },
    ] };
    const camera = { refId, eye: point(7, 5, 19), target: point(6, 4, 3), fov: 50, anchors: [], referenceBaseline: 0.7 };
    await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
    await step("ref.photo", "approve", { operation: "G0" }, "user");
    const draft = await fullStep("plan.brief", "execute", { operation: "nextGate", inputs: { "plan.brief": { useExample: true }, "palette.roles": { useExample: true }, "plan.macro": { macro } } });
    if (draft.run.nodes["plan.macro"].error) throw new Error(draft.run.nodes["plan.macro"].error);
    await step("plan.macro", "approve", { operation: "G1", camera, budgets: [], confirmExpansion: false }, "user");

    const tower = { guideId: "tower", partId: "tower-stone", code: 'voxel.box(2,0,2,5,7,5,"bricks")' };
    const stairs = { guideId: "stairs", partId: "stone-stair",
      code: 'voxel.block(8,0,3,"stone"); voxel.block(8,1,3,"minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]"); voxel.box(9,0,3,9,1,3,"stone");' };
    const cover = { guideId: "cover", partId: "stair-cover",
      code: 'voxel.box(10,0,3,10,3,3,"bricks"); voxel.block(9,3,3,"bricks");' };
    const built = await fullStep("build.shell", "execute", { jobs: [tower, stairs, cover] });
    if (built.run.nodes["build.shell"].error) throw new Error(built.run.nodes["build.shell"].error);
    const firstCheck = await fullStep("review.g2", "execute", {});
    const firstReview = await review();
    const proofFor = ({ items, hashes }) => ({ version: 1, scopeId: "root", hashes, items: items.map(({ item, evidence }) => ({
      checkId: item.checkId, expected: item.expected, observed: evidence.observed, refBox: item.refBox, candBox: refBox,
      verdict: "pass", route: { kind: "none" },
    })) });
    const reviewInput = { operation: "G2", receipt: proofFor(firstReview) };
    const hardDenied = await reject(step("review.g2", "approve", reviewInput, "user"));
    const strictReport = firstCheck.run.artifacts["review.g2"].report;
    const waiverDenied = await reject(step("review.g2", "waive", { candidateId: strictReport.candidateId,
      findingId: "strict-gate-probe", reason: "Keep the measured obstruction." }, "user"));
    const repair = { operation: "repair", rule: "stair_headroom" };
    const checkIdDenied = await reject(step("review.g2", "rerun", { operation: "repair", checkId: "tower" }));
    const injectionDenied = await reject(step("review.g2", "rerun", { ...repair, partIds: [tower.partId] }));
    const missingError = await reject(step("review.g2", "rerun", { ...repair, rule: "door_clearance" }));
    const staleArgs = await args("review.g2", "rerun", repair);
    await step("review.g2", "configure", { operation: "evidence", receipt: reviewInput.receipt });
    const staleVersion = await reject(invoke("workflow.step", staleArgs));
    const requested = { ...await args("review.g2", "rerun", repair), compact: false };
    const staleRevision = await reject(invoke("workflow.step", { ...requested, expectedRevision: requested.expectedRevision - 1 }));
    const staleContext = await reject(invoke("workflow.step", { ...requested, expectedContextRevision: requested.expectedContextRevision + 1 }));
    const beforeRepair = read();
    const { prepareAgentProgram } = await import("/src/agentPrograms.ts");
    const rawHost = { owner: "agent", windowId: "agent-window", projectId: read().projectId, verify: () => {}, read: () => ({ build: read() }) };
    const { projectId, revision, contextRevision } = read();
    const rawDenied = await reject(prepareAgentProgram(rawHost, { opId: "strict-raw-preview", guards: { projectId, revision, contextRevision },
      label: "Raw write probe", code: 'voxel.block(0,0,0,"minecraft:stone")' }));
    const routed = await invoke("workflow.step", requested);
    const replay = await invoke("workflow.step", requested);
    const afterRoute = read();
    await step("build.shell", "execute", { jobs: [stairs, cover] });
    const again = await fullStep("review.g2", "execute", {});
    const paused = await fullStep("review.g2", "rerun", repair);
    const pauseReview = await review();
    const agentDenied = await reject(step("review.g2", "rerun", repair, "provider"));
    const afterPause = read();
    const reopened = await step("review.g2", "rerun", repair, "user");
    await step("build.shell", "execute", { jobs: [
      { ...stairs, code: stairs.code + 'voxel.block(7,0,3,"stone");' },
      { ...cover, code: 'voxel.box(10,0,3,10,3,3,"bricks");' },
    ] });
    const clean = await fullStep("review.g2", "execute", {});
    const cleanReview = await review();
    const accepted = await step("review.g2", "approve", { operation: "G2", receipt: proofFor(cleanReview) }, "user");
    const shell = scene().shellLock;
    await step("review.g2", "configure", { graph: replicaFitoutGraph() }, "user");
    const interior = { baseMarker: shell.baseMarker, entry: point(7,1,5), guides: [
      { guideId: "gallery", parentId: "annex", kind: "room", name: "Gallery", boxes: [box(6,0,4,8,3,5)] },
      { guideId: "window", parentId: "tower", kind: "opening", name: "Window", boxes: [box(5,1,5,5,1,5)] },
    ], portals: [{ portalId: "exit", from: "gallery", to: "outside", facing: "+z", position: point(7,1,5) }],
      clearances: [], mechanicalAxes: [], permits: [] };
    const layout = await fullStep("plan.rooms", "execute", { interior });
    if (layout.run.nodes["plan.rooms"].error) throw new Error(layout.run.nodes["plan.rooms"].error);
    await approve("plan.rooms");
    const gallery = await fullStep("build.interior", "execute", { jobs: [
      { partId: "door-exhibit", guideId: "gallery", code: 'voxel.box(6,0,4,8,0,5,"stone");voxel.block(6,1,4,"oak_door[half=lower]");' },
      { partId: "tower-window", guideId: "window", code: 'voxel.block(5,1,5,"glass")' },
    ] });
    if (gallery.run.nodes["build.interior"].error) throw new Error(gallery.run.nodes["build.interior"].error);
    const inspected = await fullStep("review.interior");
    const report = inspected.run.artifacts["review.interior"].report;
    const input = { candidateId: report.candidateId, findingId: report.waivableFindings[0].findingId, reason: "Intentional half-door exhibit." };
    const offered = (await invoke("workflow.get", {}, "user")).run.availableCommands.some(c => c.nodeId === "review.interior" && c.action === "waive");
    const agentWaiver = await reject(step("review.interior", "waive", input, "mcp"));
    for (const f of report.waivableFindings) await step("review.interior", "waive", { ...input, findingId: f.findingId }, "user");
    const diff = (await persisted()).artifacts["build.interior"].candidate.shellConflictDiff;
    const { candidateId, baseMarker, baseGeneration, diffDigest } = diff;
    const unsigned = await reject(approve("review.interior"));
    await step("review.interior", "configure", { operation: "approveShellDiff", candidateId, baseMarker, baseGeneration, diffDigest }, "user");
    const completed = await approve("review.interior");
    const interiorResult = { offered, agentWaiver, unsigned, source: diff.shellSource, cells: diff.cells.length, accepted: completed.protocol.review.accepted, gate: completed.run.nodes["review.interior"].status,
      originalShell: shell, shell: scene().shellLock, waived: completed.protocol.review.waivers };
    return { firstCheck, firstReview, hardDenied, waiverDenied, interiorResult, checkIdDenied, injectionDenied, missingError, staleVersion, staleRevision, staleContext,
      rawDenied, routed, replay, beforeRepair: beforeRepair.revision, afterRoute: afterRoute.revision, again, paused, pauseReview, agentDenied,
      afterPause: afterPause.revision, reopened, clean, cleanReview, accepted,
      shell: scene().shellLock.partIds, towerBlocks: read().blocks.filter(({ x, z }) => x >= 2 && x <= 5 && z >= 2 && z <= 5).length };
  }, graphUrl);
  const report = result.firstCheck.run.artifacts["review.g2"].report;
  assert.equal(report.coverage.complete, true);
  assert.ok(report.hardErrors >= 2);
  assert.ok(report.issues.every(issue => issue.rule === "stair_headroom" && issue.severity === "error"));
  assert.equal(result.firstReview.items[0].evidence.verdict, "pass");
  const partIds = ["stair-cover", "stone-stair"];
  assert.deepEqual(result.firstReview.inspectionRepairs, [{ rule: "stair_headroom", issueCount: report.hardErrors,
    route: { kind: "Build", partIds }, reason: undefined }]);
  assert.match(result.hardDenied, /hard inspection findings/i);
  assert.match(result.waiverDenied, /G2/);
  assert.deepEqual(report.waivableFindings, []);
  assert.equal(result.interiorResult.offered, true);
  assert.match(result.interiorResult.agentWaiver, /Studio user/);
  assert.equal(result.interiorResult.source, "shell_lock");
  assert.equal(result.interiorResult.cells, 1);
  assert.match(result.interiorResult.unsigned, /Approve the current shell difference/);
  assert.equal(result.interiorResult.gate, "succeeded");
  assert.equal(result.interiorResult.accepted, true);
  assert.ok(result.interiorResult.waived.some(r => r.rule === "door_clearance"));
  assert.deepEqual(result.interiorResult.shell, result.interiorResult.originalShell);
  assert.match(result.checkIdDenied, /current blocking or failed check/);
  assert.match(result.injectionDenied, /unknown field/);
  assert.match(result.missingError, /current hard inspection finding/);
  for (const error of [result.staleVersion, result.staleRevision, result.staleContext]) assert.match(error, /changed/i);
  assert.match(result.rawDenied, /workflow|strict replication/i);
  assert.equal(result.routed.run.currentInstance, "build.shell");
  assert.deepEqual(result.routed.run.nodes["build.shell"].stalePartIds, partIds);
  assert.equal(result.routed.run.artifacts["review.g2"], undefined);
  assert.deepEqual(result.replay, result.routed);
  assert.equal(result.afterRoute, result.beforeRepair);
  assert.equal(result.again.run.artifacts["review.g2"].report.hardErrors, report.hardErrors);
  assert.equal(result.paused.run.currentInstance, "review.g2");
  assert.equal(result.paused.run.nodes["build.shell"].stalePartIds, undefined);
  assert.equal(result.pauseReview.inspectionRepairs[0].reason, "unchanged_issue");
  assert.match(result.agentDenied, /human decision/);
  assert.equal(result.afterPause, result.beforeRepair);
  assert.deepEqual(result.reopened.run.nodes["build.shell"].stalePartIds, partIds);
  assert.equal(result.clean.run.artifacts["review.g2"].report.hardErrors, 0);
  assert.deepEqual(result.cleanReview.inspectionRepairs, []);
  assert.equal(result.accepted.revision, result.beforeRepair + 1);
  assert.deepEqual(result.shell, [...partIds, "tower-stone"]);
  assert.equal(result.towerBlocks, 128);
});

test("strict layout findings route only the measured guide back to G1 and allow a human rollback", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const reject = promise => promise.then(reply => reply.error?.message ?? null, error => error.message);
    const point = (x, y, z) => ({ x, y, z });
    const review = () => invoke("workflow.get", { review: { scopeId: "root" } });
    await seed({ width: 12, height: 12, length: 12 });
    await create(strictPhotoGraph(), { humanApproval: true });
    const { nodeId, action, ...guards } = await args("ref.photo");
    const canvas = Object.assign(document.createElement("canvas"), { width: 48, height: 48 });
    const { asset } = await invoke("workflow.attach_reference", { ...guards,
      image: { base64: canvas.toDataURL().split(",")[1], facing: "front" } });
    const { refId, sha256, width, height } = asset;
    const pack = { mode: "strict", references: [{ refId, sha256, width, height, source: "Local tower photo", facing: "+z" }],
      datum: { origin: point(0, 0, 0), front: "+z", blocksPerMeter: 1 }, overrides: [],
      checklist: [{ checkId: "tower-proportion", label: "Tower proportion", priority: "P0", layer: "layout",
        refId, refBox: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }, expected: { kind: "ratio", value: 2, tolerance: 0 },
        guideIds: ["tower"], geometry: { kind: "towerRatio", tower: "tower" } }],
    };
    await step("ref.photo", "configure", { operation: "reference", pack, budgets: [] });
    await step("ref.photo", "approve", { operation: "G0" }, "user");
    const macro = { front: "+z", storeys: [], guides: [
      { guideId: "tower", kind: "mass", name: "Tower", boxes: [{ min: point(2, 0, 2), max: point(5, 3, 5) }] },
      { guideId: "plinth", kind: "foundation", name: "Plinth", boxes: [{ min: point(0, 0, 0), max: point(0, 0, 0) }] },
    ] };
    await step("plan.brief", "execute", { operation: "nextGate", inputs: { "plan.brief": { useExample: true }, "palette.roles": { useExample: true }, "plan.macro": { macro } } });
    const camera = { refId, eye: point(4, 5, 18), target: point(4, 4, 3), fov: 50, anchors: [], referenceBaseline: 0.7 };
    const g1 = { operation: "G1", camera, budgets: [], confirmExpansion: false };
    await step("plan.macro", "configure", { operation: "camera", camera });
    const findings = (await review()).items[0].evidence;
    const deniedG1 = await reject(step("plan.macro", "approve", g1, "user"));
    await step("plan.macro", "configure", { operation: "waive", checkId: "tower-proportion", name: "Interim model", reason: "Review the short draft first." }, "user");
    await step("plan.macro", "approve", g1, "user");
    await step("build.shell", "execute", { guideId: "tower", partId: "tower-stone", code: 'voxel.box(2,0,2,5,3,5,"bricks")' });
    await step("review.g2", "execute", {});
    const buildFinding = (await review()).items[0].evidence;
    const repair = await fullStep("review.g2", "rerun", { operation: "repair", checkId: "tower-proportion" });
    macro.guides[0].boxes[0].max.y = 7;
    await step("plan.macro", "execute", { macro });
    const corrected = await step("plan.macro", "approve", g1, "user");
    const humanRollback = await step("plan.macro", "rollback", {}, "user");
    return { findings, deniedG1, buildFinding, repair, corrected, humanRollback, scene: scene() };
  });
  assert.equal(result.findings.verdict, "fail");
  assert.match(result.deniedG1, /P0 blockers/);
  assert.deepEqual(result.buildFinding.route, { kind: "Layout", guideIds: ["tower"] });
  assert.deepEqual(result.repair.run.nodes["plan.macro"].staleGuideIds, ["tower"]);
  assert.equal(result.repair.run.artifacts["build.shell"], undefined);
  assert.equal(result.corrected.run.currentInstance, "build.shell");
  assert.equal(result.humanRollback.run.currentInstance, "plan.macro");
  assert.equal(result.scene.macro, undefined);
});

test("two tabs contend on the same run version and identical requests replay", async t => {
  const { page, context } = await sandbox(t);
  const other = await openPage(context);
  await page.evaluate(async () => { await seed(); await createHouseWorkflow(); });
  await other.evaluate(() => reload());
  const request = await page.evaluate(() => args("plan.brief", "execute", { useExample: true }));
  const results = await Promise.all([page, other].map(tab => tab.evaluate(args => invoke("workflow.step", args), request)));
  assert.deepEqual(results[0], results[1]);
  const second = await page.evaluate(() => args("palette.roles", "execute", { useExample: true }));
  const contenders = await Promise.allSettled([
    page.evaluate(args => invoke("workflow.step", args), second),
    other.evaluate(args => invoke("workflow.step", args), { ...second, opId: second.opId + "-other" }),
  ]);
  assert.equal(contenders.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(await page.evaluate(async () => (await readRun()).run.nodes["palette.roles"].attempt), 1);
});

test("scope and scene revisions block stale commits and failed stages can retry", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await createHouseWorkflow(undefined, { humanApproval: true });
    await bindHousePalette();
    const controller = new AbortController();
    const request = await args("plan.shell", "execute", { macro: starterMacro(read().size) });
    window.addEventListener("voxel-workflow-update", () => controller.abort(), { once: true });
    const aborted = await invoke("workflow.step", request, "mcp", controller.signal).then(() => false, error => error.name === "AbortError");
    const afterAbort = await readRun();
    const stillEmpty = read().blocks.length === 0 && scene().guides.length === 0 && read().timeline.position === 0;
    await step("plan.shell", "rerun");
    scope.writeMask = new Set(["0,0,0"]);
    scope.contextRevision++;
    const maskedGuide = await fullStep("plan.shell", "execute", { macro: starterMacro(read().size) });
    delete scope.writeMask;
    scope.contextRevision++;
    await step("plan.shell", "rerun");
    await step("plan.shell", "execute", { macro: starterMacro(read().size) });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    const old = await args("review.shell", "approve", { verdict: "pass" });
    scope.writeMask = new Set(["0,0,0"]);
    scope.contextRevision++;
    const denied = await invoke("workflow.step", old).then(() => null, error => error.message);
    const restricted = await step("review.shell", "approve", { verdict: "pass" }).then(reply => reply.error?.message, error => error.message);
    delete scope.writeMask;
    scope.contextRevision++;
    const beforeEdit = await args("review.shell", "approve", { verdict: "pass" });
    await edit([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
    const stale = await invoke("workflow.step", beforeEdit).then(() => null, error => error.message);
    const retry = await step("build.shell", "rerun");
    const rebased = await fullStep("build.shell", "execute", await houseJobs("build.shell"));
    return { aborted, afterAbort: afterAbort.run.nodes["plan.shell"].status, stillEmpty,
      maskedGuide: maskedGuide.run.nodes["plan.shell"].error, denied, restricted, stale, retry: retry.status,
      rebased: rebased.run.artifacts["build.shell"].candidate.baseGeneration, live: read().revision };
  });
  assert.equal(result.aborted, true);
  assert.equal(result.afterAbort, "failed");
  assert.equal(result.stillEmpty, true);
  assert.match(result.maskedGuide, /write mask/);
  assert.match(result.denied, /project changed/);
  assert.match(result.restricted, /write selection|write mask/);
  assert.match(result.stale, /project changed/);
  assert.equal(result.retry, "ready");
  assert.equal(result.rebased, result.live);
});

test("a hard static finding blocks approval and a targeted authored repair retains other draft rooms", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await step("review.shell", "configure", { inspection: { rules: { floating_clusters: "error" } } }, "user");
    await step("build.shell", "execute", { partId: "probe", guideId: "house",
      code: 'voxel.scope("house", {}, () => voxel.block(2, 4, 2, "@wall"));' });
    const bad = await fullStep("review.shell");
    const denied = await step("review.shell", "approve", { verdict: "pass" }).then(reply => reply.error?.message, error => error.message);
    const reportErrors = bad.run.artifacts["review.shell"].report.hardErrors;
    const repair = await fullStep("review.shell", "approve", { verdict: "fail", feedback: "Rebuild the floating shell." });
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    await draftRooms();
    const interior = (await persisted()).artifacts["plan.rooms"].interior;
    interior.guides[0].zoneIntent = "Admissions and orientation";
    const n7Read = await step("plan.rooms", "approve", { interior }, "user");
    const permitPage = await invoke("workflow.get", { layout: { nodeId: "plan.rooms", collection: "permits" } });
    const initial = await fullStep("build.interior", "execute", await houseJobs("build.interior"));
    const firstCandidate = initial.run.artifacts["build.interior"].candidate;
    await step("review.interior");
    await step("build.interior", "rerun", { partIds: ["ground-room"], feedback: "Move the workbench." });
    const revised = await fullStep("build.interior", "execute", { partId: "ground-room", guideId: "ground-room",
      replacePart: true, rotate: 0, code: 'voxel.block(1, 0, 1, "@furniture");' });
    const current = revised.run.artifacts["build.interior"]?.candidate;
    const inspection = await fullStep("review.interior");
    const interiorErrors = inspection.run.artifacts["review.interior"]?.report.hardErrors;
    const finished = await approve("review.interior");
    const ownership = scene().ownership.map(part => part.partId);
    return { reportErrors, denied, repair: repair.run.feedback["build.shell"], firstId: firstCandidate.candidateId, newId: current.candidateId,
      interior, n7Read: n7Read.run.artifacts["plan.rooms"].interior, permitItems: permitPage.items,
      affected: current.affectedPartIds, interiorErrors, finalStatus: finished.status, ownership };
  });
  assert.ok(result.reportErrors > 0);
  assert.match(result.denied, /Hard inspection/);
  assert.equal(result.repair, "Rebuild the floating shell.");
  assert.deepEqual(result.n7Read, { ...result.interior, guideCount: result.interior.guides.length });
  assert.deepEqual(result.permitItems, result.interior.permits);
  assert.notEqual(result.firstId, result.newId);
  assert.ok(result.affected.includes("ground-room"));
  assert.ok(result.affected.includes("upper-room"));
  assert.equal(result.interiorErrors, 0);
  assert.equal(result.finalStatus, "succeeded");
  assert.ok(result.ownership.includes("upper-room"));
});

test("N5 human waivers bind full findings, replay atomically and expire on replacement", async t => {
  const { page } = await sandbox(t);
  const graphUrl = viteFsUrl(new URL("../../packages/core/src/workflowGraph.ts", import.meta.url));
  const workflowPalette = viteFsUrl(new URL("../../packages/workflow-kernel/src/workflowPalette.ts", import.meta.url));
  const result = await page.evaluate(async ({ graphUrl, workflowPalette }) => {
    const { loadProject } = await import("/src/storage.ts");
    const reject = promise => promise.then(reply => reply.error?.message ?? "", error => error.message);
    await seed({ width: 28, height: 17, length: 28 }, false, []);
    const created = await invoke("workflow.create", { ...versionGuards(), graph: plannedWholeGraph(), humanApproval: true }, "user");
    await step("plan.plot");
    await approve("plan.plot");
    async function inspect(last) {
      const base = last > 1 ? 'voxel.box(0,0,0,27,15,27,"stone");' : "";
      const y = base ? 16 : 0;
      const built = await fullStep("build.whole", "execute", { jobs: [{ partId: "display",
        code: base + 'voxel.box(1,' + y + ',1,' + last + ',' + y + ',' + (base ? 21 : 1) + ',"oak_door[half=lower]");' }] });
      if (built.run.nodes["build.whole"].error) throw Error(built.run.nodes["build.whole"].error);
      const checked = await fullStep("review.finish");
      if (!checked.run.artifacts["review.finish"]) throw Error(checked.run.nodes["review.finish"].error);
      return checked;
    }
    const initial = await inspect(24);
    const sizeOf = value => new TextEncoder().encode(JSON.stringify(value)).length;
    const { readWorkflowExecutionState, workflowMarker } = await import("/src/workflowExecutionStorage.ts");
    const { confirmedProjectHistory } = await import("/src/projectWriteSet.ts");
    const { workflowCatalogFingerprint } = await import(workflowPalette);
    const { workflowInspectionResourceFingerprint } = await import("/src/workflowInspectionWorker.ts");
    const { projectRunToProtocol } = await import(new URL("workflowRunProjection.ts", new URL(graphUrl, location.origin)).href);
    const cursor = await readRun(), { run: row, project } = await readWorkflowExecutionState(read().projectId);
    const catalogHash = await workflowCatalogFingerprint(read().blockCatalog);
    const projectionContext = { revision: project.generation, baseGeneration: row.execution.generation, accepted: row.execution.accepted,
      baseMarker: workflowMarker(await confirmedProjectHistory(project)), catalogHash,
      resourceFingerprint: await workflowInspectionResourceFingerprint(host.previews?.(), read().templateDataVersion, catalogHash) };
    const bytes = { rawCandidate: sizeOf(row.run.artifacts["build.whole"].candidate), getRun: sizeOf(cursor), protocol: sizeOf(cursor.protocol) };
    const expectedProtocol = projectRunToProtocol(row.run, projectionContext);
    const { candidateId, waivableFindings, issues } = initial.run.artifacts["review.finish"].report;
    const hidden = waivableFindings.find(f => f.issueIndex >= issues.length);
    if (!hidden) throw Error("Expected a measured finding beyond the bounded report.");
    const advertisesWaiver = async caller => (await invoke("workflow.get", {}, caller)).run.availableCommands
      .some(command => command.action === "waive");
    const discover = await Promise.all(["user", "provider", "mcp"].map(advertisesWaiver));
    const input = { candidateId, findingId: hidden.findingId, reason: "Player approved this half-door exhibit." };
    const request = await args("review.finish", "waive", input);
    const send = (req, caller = "user") => invoke("workflow.step", req, caller);
    const before = await loadProject(read().projectId);
    const refreshes = calls.refreshes;
    const errors = [];
    for (const caller of ["mcp", "provider"]) {
      errors.push(await reject(send(request, caller)));
      errors.push(await reject(send({ ...request, input: { ...input, actor: "user" } }, caller)));
      errors.push(await reject(step("review.finish", "approve", { verdict: "pass", ignoreReason: input.reason }, caller)));
    }
    for (const guard of ["expectedRevision", "expectedContextRevision", "expectedRunVersion"]) {
      errors.push(await reject(send({ ...request, [guard]: request[guard] + 1 })));
    }
    for (const extra of [{ reason: "  " }, { findingId: "unknown" }, { candidateId: "expired" }, { ignoreReason: "skip" }]) {
      errors.push(await reject(send({ ...request, input: { ...input, ...extra } })));
    }
    host.previews = () => new Map([["test:replacement", { models: [] }]]);
    errors.push(await reject(send(request)));
    const changedResources = await readRun();
    delete host.previews;
    scope.blockCatalog = { "local:trim": { states: {} } };
    const changedCatalog = await readRun();
    errors.push(await reject(send(request)));
    delete scope.blockCatalog;
    const rejected = await readRun();
    const saved = await send(request);
    await reload();
    const replay = await send(request);
    errors.push(await reject(send({ ...request, input: { ...input, reason: "different reason" } })));
    errors.push(await reject(step("review.finish", "approve", { verdict: "pass" })));
    const persistedReview = await readRun();
    const after = await loadProject(read().projectId);
    const refreshDelta = calls.refreshes - refreshes;
    await step("build.whole", "rerun", { partIds: ["display"] });
    const replacement = await inspect(1);
    const nextReport = replacement.run.artifacts["review.finish"].report;
    errors.push(await reject(step("review.finish", "waive", input, "user")));
    errors.push(await reject(approve("review.finish")));
    const waived = await step("review.finish", "waive", { ...input, candidateId: nextReport.candidateId,
      findingId: nextReport.waivableFindings[0].findingId }, "user");
    const committed = await approve("review.finish");
    const fresh = await readRun();
    await edit();
    const stale = await readRun();
    return { bytes, expectedProtocol, errors, rejected, initial, saved, replay, persistedReview, before, after, refreshDelta, hidden,
      created: created.protocol, changedCatalog, changedResources, discover, replacement, waived, committed, fresh, stale, blocks: read().blocks };
  }, { graphUrl, workflowPalette });
  t.diagnostic("UTF-8 bytes " + JSON.stringify(result.bytes));
  assert.ok(result.bytes.rawCandidate > 512 * 1024);
  assert.ok(result.bytes.getRun < 512 * 1024);
  assert.ok(result.bytes.getRun <= workflowTools.limits.readBytes);
  assert.deepEqual(result.initial.protocol, result.expectedProtocol);
  assert.equal(result.initial.protocol.brief.graphTemplate, "custom");
  assert.equal(result.initial.run.artifacts["review.finish"].report.waivableFindings.length, 504);
  assert.ok(result.errors.every(Boolean), JSON.stringify(result.errors));
  assert.deepEqual(result.discover, [true, false, false]);
  assert.equal(result.rejected.run.runVersion, result.initial.run.runVersion);
  assert.equal(result.saved.run.runVersion, result.initial.run.runVersion + 1);
  for (const state of [result.changedCatalog, result.changedResources, result.committed]) {
    assert.deepEqual(state.run.artifacts["review.finish"].report.waivableFindings, []);
  }
  assert.ok(!result.saved.run.artifacts["review.finish"].report.waivableFindings.some(f => f.findingId === result.hidden.findingId));
  assert.deepEqual(result.stale.run.pinnedReports["review.finish"].report.waivableFindings, []);
  assert.equal(result.changedCatalog.protocol.candidate, null);
  assert.equal(result.changedCatalog.protocol.review, null);
  assert.notEqual(result.changedCatalog.protocol.base.catalogHash, result.saved.protocol.base.catalogHash);
  assert.equal(result.refreshDelta, 0);
  assert.deepEqual(result.before.snapshot, result.after.snapshot);
  assert.equal(result.before.generation, result.after.generation);
  assert.deepEqual(result.replay, result.saved);
  assert.deepEqual(result.persistedReview.protocol, result.saved.protocol);
  assert.equal(result.saved.run.waivers.length, 1);
  assert.equal(result.saved.run.waivers[0].findingId, result.hidden.findingId);
  assert.equal(result.saved.run.artifacts["review.finish"].report.verdict.eligible, false);
  assert.equal(result.replacement.run.artifacts["review.finish"].report.verdict.eligible, false);
  assert.equal(result.waived.run.artifacts["review.finish"].report.verdict.eligible, true);
  assert.equal(result.waived.run.artifacts["review.finish"].report.hardErrors, 1);
  assert.equal(result.committed.run.nodes["review.finish"].status, "succeeded");
  assert.equal(result.blocks.length, 1);
  for (const key of ["brief", "base", "candidate", "review"]) assert.ok(key in result.fresh.protocol);
  assert.ok(result.created.base);
  assert.equal(result.created.candidate, null);
  assert.equal(result.saved.protocol.review.accepted, false);
  assert.equal(result.saved.protocol.review.waivers[0].actor, "user");
  assert.equal(result.replacement.protocol.review.waivers.length, 0);
  assert.notEqual(result.replacement.protocol.candidate.candidateId, result.saved.protocol.candidate.candidateId);
  assert.equal(result.committed.protocol.review.accepted, true);
  assert.equal(result.committed.protocol.review.verdict.eligible, true);
  assert.equal(result.committed.run.artifacts["review.finish"].report.verdict.eligible, true);
  assert.deepEqual(result.committed.protocol, result.fresh.protocol);
  assert.equal(result.stale.protocol.review, null);
  assert.equal(result.stale.protocol.candidate, null);
});

test("oversized Chinese waiver receipts replay a bounded response and page the exact active protocol", async t => {
  const { page } = await sandbox(t);
  const graphUrl = viteFsUrl(new URL("../../packages/core/src/workflowGraph.ts", import.meta.url));
  const result = await page.evaluate(async graphUrl => {
    const { projectRunToProtocol } = await import(new URL("workflowRunProjection.ts", new URL(graphUrl, location.origin)).href);
    const { readWorkflowExecutionState } = await import("/src/workflowExecutionStorage.ts");
    const sizeOf = value => new TextEncoder().encode(JSON.stringify(value)).length;
    await seed({ width: 21, height: 5, length: 13 }, false, []);
    const created = await invoke("workflow.create", { ...versionGuards(), graph: plannedWholeGraph() }, "user");
    await step("plan.plot");
    await approve("plan.plot");
    await step("build.whole", "execute", { jobs: [{ partId: "doors", code: 'voxel.box(1,0,1,20,0,9,"oak_door[half=lower]");' }] });
    const inspected = await fullStep("review.finish");
    const state = inspected.run, { candidateId, waivableFindings } = state.artifacts["review.finish"].report;
    const command = { ...versionGuards(), compact: false, nodeId: "review.finish", runId: state.runId, action: "waive" };
    let request, saved = inspected, maxWriteBytes = 0;
    const approveFinding = async findingId => {
      request = { ...command, expectedRunVersion: saved.run.runVersion, opId: crypto.randomUUID(),
        input: { candidateId, findingId, reason: "本项测量已由用户复核。".repeat(92) + "🏠" } };
      saved = await invoke("workflow.step", request, "user");
      maxWriteBytes = Math.max(maxWriteBytes, sizeOf(saved));
    };
    for (const finding of waivableFindings.slice(0, -1)) await approveFinding(finding.findingId);
    await reload();
    const replay = await invoke("workflow.step", request, "user");
    const sameReceipt = JSON.stringify(replay) === JSON.stringify(saved);
    const read = await readRun(), cursor = read.protocolPage;
    const { run: row } = await readWorkflowExecutionState(command.expectedProjectId);
    const expected = projectRunToProtocol(row.run, { revision: command.expectedRevision, baseGeneration: row.execution.generation,
      baseMarker: row.run.baseMarker, catalogHash: inspected.protocol.base.catalogHash,
      resourceFingerprint: state.artifacts["review.finish"].report.resourceFingerprint, accepted: row.execution.accepted });
    const getPage = changes => invoke("workflow.get", { protocolPage: { ...cursor, ...changes } });
    const { value: reconstructed, pages, maxPageBytes } = await readProtocolPages(cursor);
    const reject = promise => promise.then(() => "", error => error.message);
    const errors = [await reject(getPage({ fingerprint: "0".repeat(64) })), await reject(getPage({ offset: -1 }))];
    host.previews = () => new Map([["test:moved", { models: [] }]]);
    errors.push(await reject(getPage({})));
    delete host.previews;
    await approveFinding(waivableFindings.at(-1).findingId);
    errors.push(await reject(getPage({})));
    return { expected, reconstructed, cursor, pages, errors,
      ordinary: !!created.protocol && !created.protocolPage, deferred: read.protocol === null,
      writeDeferred: replay.protocol === null, sameReceipt,
      replayCursor: replay.protocolPage, bytes: { protocol: sizeOf(expected), read: sizeOf(read), maxPageBytes, maxWriteBytes },
      remaining: read.run.artifacts["review.finish"].report.waivableFindings.length };
  }, graphUrl);
  t.diagnostic("UTF-8 bytes " + JSON.stringify(result.bytes));
  assert.ok(result.ordinary && result.deferred && result.writeDeferred && result.sameReceipt);
  assert.ok(result.pages > 1);
  assert.equal(result.remaining, 1);
  assert.deepEqual(result.replayCursor, result.cursor);
  assert.deepEqual(result.reconstructed, result.expected);
  assert.ok(result.bytes.protocol > 512 * 1024);
  for (const size of [result.bytes.read, result.bytes.maxPageBytes, result.bytes.maxWriteBytes]) assert.ok(size <= workflowTools.limits.readBytes);
  assert.ok(result.errors.every(Boolean));
});

test("a large approved delivery and 504 pending findings retain the bounded summary and page every finding ID", async t => {
  const { page } = await sandbox(t);
  const graphUrl = viteFsUrl(new URL("../../packages/core/src/workflowGraph.ts", import.meta.url));
  const result = await page.evaluate(async graphUrl => {
    const { workflowPendingWaivableFindings } = await import(new URL("workflowAssessment.ts", new URL(graphUrl, location.origin)).href);
    await seed({ width: 19, height: 12, length: 17 }, false, []);
    await create(plannedWholeGraph());
    const targets = Array.from({ length: 32 }, (_, i) => ({ id: "目的地".repeat(40) + i, name: "房间".repeat(30) + i,
      feet: i < 16 ? [0, 10, i + 1] : [i - 15, 10, 16] }));
    await step("plan.plot", "execute", { delivery: { kind: "walkable", entry: [0, 10, 0], targets } });
    await approve("plan.plot");
    await step("build.whole", "execute", { jobs: [{ partId: "doors",
      code: 'voxel.box(0,0,0,18,9,16,"stone");voxel.box(1,10,1,18,11,14,"oak_door[half=lower]");' }] });
    const write = await step("review.finish"), read = await readRun();
    const artifacts = await readProtocolPages(read.run.artifactsPage);
    const run = await persisted();
    const expected = workflowPendingWaivableFindings(run, run.artifacts["review.finish"].report);
    const report = read.run.artifacts["review.finish"].report;
    return { sizes: [write, read].map(value => new TextEncoder().encode(JSON.stringify(value)).length),
      expected, actual: artifacts.value["review.finish"].report.waivableFindings, maxPageBytes: artifacts.maxPageBytes, pages: artifacts.pages,
      issueCount: report.issueCount, pendingCount: report.waivableFindingCount, truncated: report.waivableFindingsTruncated };
  }, graphUrl);
  assert.ok(result.sizes.every(bytes => bytes <= workflowTools.limits.readBytes));
  assert.ok(result.maxPageBytes <= workflowTools.limits.readBytes);
  assert.ok(result.pages > 1 && result.truncated);
  assert.equal(result.pendingCount, 504);
  assert.ok(result.issueCount >= result.pendingCount);
  assert.deepEqual(result.actual, result.expected);
});

test("N8 can waive a measured interior finding without editing its accepted shell", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    await draftRooms();
    await approve("plan.rooms");
    const built = await fullStep("build.interior", "execute", { partId: "exhibit", guideId: "ground-room",
      code: 'voxel.scope("ground-room",{},()=>voxel.block(1,0,1,"oak_door[half=lower]"));' });
    if (built.run.nodes["build.interior"].error) throw Error(built.run.nodes["build.interior"].error);
    const review = await fullStep("review.interior");
    const report = review.run.artifacts["review.interior"].report;
    const finding = report.waivableFindings.find(f => f.rule === "door_clearance");
    const input = { findingId: finding.findingId, candidateId: report.candidateId, reason: "Intentional exhibit." };
    const before = read(), shell = scene().shellLock;
    const denied = await step("review.interior", "waive", input, "provider").then(reply => reply.error?.message, error => error.message);
    let receipt = await step("review.interior", "waive", input, "user");
    for (const other of report.waivableFindings.filter(f => f.findingId !== finding.findingId)) {
      receipt = await step("review.interior", "waive", { ...input, findingId: other.findingId }, "user");
    }
    const after = read();
    const committed = await approve("review.interior");
    return { before, after, shell, afterShell: scene().shellLock, denied, receipt, committed };
  });
  assert.ok(result.denied);
  assert.deepEqual(result.before, result.after);
  assert.deepEqual(result.shell, result.afterShell);
  assert.equal(result.receipt.run.artifacts["review.interior"].report.verdict.eligible, true);
  assert.equal(result.committed.status, "succeeded");
});

test("a configured session can settle cancellation and reports an incompatible preset size", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed({ width: 10, height: 10, length: 10 });
    const input = { macro: starterMacro({ width: 11, height: 10, length: 12 }) };
    await createHouseWorkflow();
    await bindHousePalette();
    const controller = new AbortController();
    const previous = host.verify;
    host.verify = context => { controller.signal.throwIfAborted(); previous(context); };
    window.addEventListener("voxel-workflow-update", () => controller.abort(), { once: true });
    const aborted = await step("plan.shell", "execute", { useExample: true }, "mcp", controller.signal).then(() => false, error => error.name === "AbortError");
    host.verify = previous;
    const cancelled = await readRun();
    await step("plan.shell", "rerun");
    scope.writeRange = read().projectBounds;
    const failed = await fullStep("plan.shell", "execute", input);
    return { aborted, cancelled: cancelled.run.nodes["plan.shell"].status, status: failed.status,
      error: failed.run.nodes["plan.shell"].error, position: read().timeline.position };
  });
  assert.equal(result.aborted, true);
  assert.equal(result.cancelled, "failed");
  assert.equal(result.status, "failed");
  assert.match(result.error, /range|selection|范围/i);
  assert.equal(result.position, 0);
});

test("breakpoint approval applies a manual guide edit and stale renders are discarded after capture", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    const planned = read(), macro = (await persisted()).artifacts["plan.shell"].macro;
    macro.guides[0].name = "Manually named main building";
    Object.assign(macro.guides[0], { zoneIntent: "Public concourse", symmetryIntent: false,
      roofProfile: { style: "shed", pitch: 0.25, ridgeAxis: "x", eaveY: 7 } });
    delete macro.bays;
    delete macro.eaveY;
    await step("plan.shell", "approve", { macro }, "user");
    const edited = read();
    const savedGuide = scene().guides.find(guide => guide.guideId === "house");
    const n3Page = await invoke("workflow.get", { layout: { nodeId: "plan.shell", collection: "guides" } });
    await buildHouse("build.shell");
    const checked = await fullStep("review.shell");
    const report = checked.run.artifacts["review.shell"].report;
    const original = host.render;
    host.render = async (...args) => {
      scope.contextRevision++;
      return original(...args);
    };
    const view = { runId: checked.run.runId, candidateId: report.candidateId, viewId: report.views[0].viewId };
    const rejected = await invoke("workflow.view", view).then(() => null, error => error.message);
    host.render = original;
    const latest = await invoke("workflow.view", view);
    return { savedGuide, n3Page, revision: edited.revision - planned.revision,
      historyDelta: edited.timeline.position - planned.timeline.position, rejected, viewId: latest.viewId };
  });
  assert.equal(result.savedGuide.name, "Manually named main building");
  assert.equal(result.savedGuide.zoneIntent, "Public concourse");
  assert.equal(result.savedGuide.symmetryIntent, false);
  assert.deepEqual(result.n3Page.items[0], result.savedGuide);
  assert.deepEqual(result.savedGuide.roofProfile, { style: "shed", pitch: 0.25, ridgeAxis: "x", eaveY: 7 });
  assert.equal(result.revision, 1);
  assert.equal(result.historyDelta, 1);
  assert.match(result.rejected, /changed/);
  assert.ok(result.viewId);
});

test("rollback restores the applied stage as one history edit and replays the same receipt", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    const before = read();
    const request = await args("review.shell", "rollback");
    const rolledBack = await invoke("workflow.step", request, "user"), after = read();
    const replay = await invoke("workflow.step", request, "user");
    return { current: rolledBack.run.currentInstance, before: before.blocks.length, after: after.blocks.length,
      history: after.timeline.position - before.timeline.position, guides: scene().guides.length,
      locked: !!scene().shellLock, parts: parts().map(part => part.id),
      replayed: JSON.stringify(rolledBack) === JSON.stringify(replay) };
  });
  assert.equal(result.current, "build.shell");
  assert.ok(result.before > 0);
  assert.equal(result.after, 0);
  assert.equal(result.history, 1);
  assert.ok(result.guides > 0);
  assert.equal(result.locked, false);
  assert.deepEqual(result.parts, ["user-part"]);
  assert.equal(result.replayed, true);
});

test("an accepted shell can rebuild after N6 and renew the interior plan", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    await draftRooms();
    await approve("plan.rooms");
    const before = read(), marker = scene().shellLock.baseMarker;
    const rerun = await step("build.shell", "rerun", undefined, "user");
    const draft = await fullStep("build.shell", "execute", await houseJobs("build.shell"));
    const unchanged = read().revision === before.revision && scene().interior.baseMarker === marker;
    const checked = await step("review.shell", "execute", undefined, "user");
    const accepted = await approve("review.shell");
    const replaced = scene();
    const renewed = await draftRooms();
    return { initialStale: rerun.run.nodes["plan.rooms"].status, draftStatus: draft.run.nodes["build.shell"].status, unchanged,
      errors: checked.run.artifacts["review.shell"].report.hardErrors, next: accepted.run.currentInstance, expired: !replaced.interior,
      refreshed: replaced.shellLock.baseMarker !== marker, renewal: renewed.status,
      newLayoutMatchesLock: scene().interior.baseMarker === replaced.shellLock.baseMarker };
  });
  assert.equal(result.initialStale, "stale");
  assert.equal(result.draftStatus, "awaiting_review");
  assert.equal(result.unchanged, true);
  assert.equal(result.errors, 0);
  assert.equal(result.next, "plan.rooms");
  assert.equal(result.expired, true);
  assert.equal(result.refreshed, true);
  assert.equal(result.renewal, "waiting_for_user");
  assert.equal(result.newLayoutMatchesLock, true);
});

test("focused shell replacement after interior approval protects room ownership, user edits, block entities and the new base", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    await draftRooms();
    await approve("plan.rooms");
    await buildHouse("build.interior");
    const oldReview = await fullStep("review.interior");
    await approve("review.interior");
    const before = scene(), roomOwners = before.ownership.filter(owner => !before.shellLock.partIds.includes(owner.partId));
    const floor = before.macro.storeys[1].floor;
    const blockEntity = { ...floor.min, state: "minecraft:stone", entity: Uint8Array.of(1, 2, 3) };
    const editBlock = { ...floor.min, x: floor.min.x + 1, state: "minecraft:stone_bricks" };
    await edit([blockEntity, editBlock]);
    const rerun = await step("build.shell", "rerun", { partIds: ["upper-floor"] }, "user");
    const oldInterior = oldReview.run.artifacts["review.interior"].report;
    const expiredView = await invoke("workflow.view", { candidateId: oldInterior.candidateId,
      runId: oldReview.run.runId, viewId: oldInterior.views[0].viewId }).then(() => null, error => error.message);
    await buildHouse("build.shell");
    await step("review.shell", "execute", undefined, "user");
    const firstApproval = await args("review.shell", "approve");
    await edit([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
    const staleCommit = await invoke("workflow.step", firstApproval, "user").then(() => null, error => error.message);
    await step("build.shell", "rerun", { partIds: ["upper-floor"] }, "user");
    const rebuilt = await fullStep("build.shell", "execute", await houseJobs("build.shell"));
    const checked = await step("review.shell", "execute", undefined, "user");
    await approve("review.shell");
    const accepted = scene(), blocks = read().blocks;
    const matches = (a, b) => a.x === b.x && a.y === b.y && a.z === b.z;
    const sample = blocks.find(block => matches(block, blockEntity));
    const userEdit = blocks.find(block => matches(block, editBlock));
    const fresh = await draftRooms();
    await approve("plan.rooms");
    const interiorCandidate = await fullStep("build.interior", "execute", await houseJobs("build.interior"));
    const interiorReview = await step("review.interior", "execute", undefined, "user");
    await approve("review.interior");
    const afterApproval = read();
    const rollback = await step("review.interior", "rollback", undefined, "user");
    const finalScene = scene();
    const rolledBack = { cursor: rollback.run.currentInstance, delta: read().timeline.position - afterApproval.timeline.position };
    const keptEntity = read().blocks.find(block => matches(block, blockEntity));
    const keptEdit = read().blocks.find(block => matches(block, editBlock));

    await buildHouse("build.interior");
    await step("review.interior", "execute", undefined, "user");
    await approve("review.interior");
    const manualTail = { x: 31, y: 0, z: 31, state: "minecraft:diamond_block" };
    await edit([manualTail]);
    const beforeDenied = read();
    const runVersion = (await persisted()).runVersion;
    const blockedRollback = await step("review.interior", "rollback", undefined, "user")
      .then(() => null, error => error.message);
    const afterDenied = read();
    const manualHistoryPreserved = afterDenied.timeline.position === beforeDenied.timeline.position &&
      afterDenied.revision === beforeDenied.revision && (await persisted()).runVersion === runVersion &&
      afterDenied.blocks.some(block => matches(block, manualTail) && block.state === manualTail.state);
    return { interiorStale: ["plan.rooms", "build.interior", "review.interior"].map(node => rerun.run.nodes[node].status),
      expiredView, staleCommit, errors: checked.run.artifacts["review.shell"].report.hardErrors,
      rebuilt: rebuilt.run.artifacts["build.shell"].candidate.affectedPartIds,
      exactRoomOwners: roomOwners.every(owner => JSON.stringify(owner) === JSON.stringify(accepted.ownership.find(record => record.partId === owner.partId))),
      hasOldPlan: !!accepted.interior, protectedNbt: [...sample.entity], protectedEdit: userEdit.state,
      renewed: fresh.status, layoutMarker: finalScene.interior.baseMarker, shellMarker: accepted.shellLock.baseMarker,
      renewedConstruction: interiorCandidate.run.nodes["build.interior"].status, interiorErrors: interiorReview.run.artifacts["review.interior"]?.report.hardErrors,
      rolledBack, keptEntity: [...keptEntity.entity], keptEdit: keptEdit.state, blockedRollback, manualHistoryPreserved,
    };
  });
  assert.deepEqual(result.interiorStale, ["stale", "stale", "stale"]);
  assert.match(result.expiredView, /stale|unavailable/);
  assert.match(result.staleCommit, /changed/);
  assert.equal(result.errors, 0);
  assert.deepEqual(result.rebuilt, ["upper-floor"]);
  assert.equal(result.exactRoomOwners, true);
  assert.equal(result.hasOldPlan, false);
  assert.deepEqual(result.protectedNbt, [1, 2, 3]);
  assert.equal(result.protectedEdit, "minecraft:stone_bricks");
  assert.equal(result.renewed, "waiting_for_user");
  assert.equal(result.layoutMarker, result.shellMarker);
  assert.equal(result.renewedConstruction, "awaiting_review");
  assert.equal(result.interiorErrors, 0);
  assert.deepEqual(result.rolledBack, { cursor: "build.interior", delta: 1 });
  assert.deepEqual(result.keptEntity, [1, 2, 3]);
  assert.equal(result.keptEdit, "minecraft:stone_bricks");
  assert.match(result.blockedRollback, /would cross a user edit or another history branch/);
  assert.equal(result.manualHistoryPreserved, true);
});

test("N4 worker, persisted review and N5 approval rebuild an owned template material on the same shell", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    scope.blockCatalog = { "create:copycat_panel": { states: { facing: ["up","down","north","east","south","west"],
      waterlogged: ["false","true"] }, defaults: { facing: "up", waterlogged: "false" }, status: "registry" } };
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    const job = material => ({ partId: "trim", guideId: "house", rotate: 0, code:
      'voxel.template(0,0,0,{state:"create:copycat_panel",cells:{material:{material:' + JSON.stringify(material) + '}}});' });
    async function build(material) {
      const compiled = await step("build.shell", "execute", job(material), "user");
      const summary = compiled.run.artifacts["build.shell"].candidate.summary;
      await step("review.shell");
      await reload();
      await approve("review.shell");
      const block = read().blocks.find(b => b.state.startsWith("create:copycat_panel"));
      const span = scene().ownership.find(p => p.partId === "trim").spans[0];
      return { summary, state: block.state, hash: span.entityHash, bytes: Array.from(block.entity) };
    }
    const original = await build("minecraft:oak_log[axis=x]");
    await step("build.shell", "rerun", undefined, "user");
    const replacement = await build("minecraft:gold_block");
    return { original, replacement };
  });
  assert.deepEqual(result.original.summary, { added: 1, removed: 0, replaced: 0 });
  assert.deepEqual(result.replacement.summary, { added: 0, removed: 0, replaced: 1 });
  assert.equal(result.original.state, result.replacement.state);
  assert.notDeepEqual(result.original.bytes, result.replacement.bytes);
  assert.notEqual(result.original.hash, result.replacement.hash);
});

test("active contracts guide custom plans and report field paths without consuming retries", async t => {
  const { page } = await sandbox(t);
  const results = await page.evaluate(async () => {
    await seed();
    await createHouseWorkflow(undefined, { humanApproval: true });
    const { run } = await readRun();
    const { exampleInput } = run.nodeContract;
    const invalid = [{ plan: { ...exampleInput.plan, extra: true } },
      { plan: { ...exampleInput.plan, components: ["wall", 7] } }, { plan: { brief: "hall" } }];
    const messages = [];
    for (const input of invalid) {
      const response = await step("plan.brief", "execute", input);
      messages.push(response.error);
    }
    const before = (await readRun()).run;
    await step("plan.brief", "execute", exampleInput);
    const palette = (await readRun()).run.nodeContract;
    const missing = await step("palette.roles", "execute", { bindings: {} });
    await step("palette.roles", "execute", palette.exampleInput);
    const macro = (await readRun()).run.nodeContract;
    await step("plan.shell", "execute", macro.exampleInput);
    await approve("plan.shell");
    const shell = (await readRun()).run.nodeContract;
    const badJob = await step("build.shell", "execute", { jobs: [{ guideId: "hall", partId: "hall" }] });
    const built = await step("build.shell", "execute", shell.exampleInput);
    return { messages, exampleInput, started: run.runVersion, before: before.runVersion, attempts: before.nodes["plan.brief"].attempt,
      nodes: [palette.nodeId, macro.nodeId, shell.nodeId, built.run.currentInstance], missing, badJob };
  });
  assert.deepEqual(results.nodes, ["palette.roles", "plan.shell", "build.shell", "review.shell"]);
  assert.equal(results.started, results.before);
  assert.equal(results.attempts, 0);
  for (const [index, path] of ["input.plan.extra", "input.plan.components[1]", "input.plan.style"].entries()) {
    assert.ok(results.messages[index].message.includes(path));
    assert.deepEqual(results.messages[index].exampleInput, results.exampleInput);
  }
  assert.match(results.missing.error.message, /input\.bindings\.@wall/);
  assert.match(results.badJob.error.message, /input\.jobs\[0\]\.code/);
});

test("keyed workflow writes replay by authorized project and owner before stale guards", async t => {
  const { context, page } = await sandbox(t);
  const requests = await page.evaluate(async () => {
    await seed();
    const { runKeyedWorkflow } = await import("/src/agent/router/workflowEdits.ts");
    const { readEditReceipt } = await import("/src/agentOperations.ts");
    const { prepareAgentImport } = await import("/src/agentPrograms.ts");
    const call = { owner: "workflow-owner", session: "window-1", local: false, intent: { kind: "mcp" },
      verify: () => ({ model: { buildContext: read() }, runWorkflowTool: invoke }) };
    const authority = { owner: call.owner, projectId: read().projectId, windowId: call.session, caller: "mcp", verify: () => {} };
    const guards = () => ({ projectId: read().projectId, revision: read().revision, contextRevision: read().contextRevision });
    const create = { opId: "create", guards: guards(), graph: strictPhotoGraph(), humanApproval: true };
    const opened = await runKeyedWorkflow(call, "workflow.create", create);
    const { run } = opened;
    const activeArgs = { opId: "active", guards: guards(), humanApproval: true };
    const active = await runKeyedWorkflow(call, "workflow.create", activeArgs);
    const denied = await prepareAgentImport({ ...authority, read: () => ({ build: read() }) },
      { opId: "bad-import", guards: guards(), label: "Denied", uploadId: "noop" }).then(() => "", e => e.message);
    if (!/strict replication/.test(denied)) throw new Error("Strict workflow accepted generic import preparation");
    const canvas = Object.assign(document.createElement("canvas"), { width: 32, height: 32 });
    const attach = { opId: "attach", guards: guards(), runId: run.runId, expectedRunVersion: run.runVersion,
      image: { base64: canvas.toDataURL().split(",")[1], facing: "back" } };
    const attached = await runKeyedWorkflow(call, "workflow.attach_reference", attach);
    const actual = (await readRun()).run;
    const step = { opId: "step", guards: guards(), runId: run.runId, expectedRunVersion: actual.runVersion,
      nodeId: actual.nodeContract.nodeId, action: actual.nodeContract.action, input: actual.nodeContract.exampleInput };
    const completed = await runKeyedWorkflow(call, "workflow.step", step);
    const receipt = await readEditReceipt(authority, { opId: "step" });
    return { create, opened, activeArgs, active, runId: run.runId, attach, attached, step, completed, receipt };
  });
  const cold = await openPage(context);
  const replayed = await cold.evaluate(async requests => {
    await reload();
    scope.contextRevision += 1;
    const { runKeyedWorkflow } = await import("/src/agent/router/workflowEdits.ts");
    const { readEditReceipt, runAgentOperation } = await import("/src/agentOperations.ts");
    const call = { owner: "workflow-owner", session: "window-2", local: false, intent: { kind: "mcp" },
      verify: () => ({ model: { buildContext: read() }, runWorkflowTool: invoke }) };
    const authority = { owner: call.owner, projectId: read().projectId, windowId: call.session, caller: "mcp", verify: () => {} };
    const before = (await readRun()).run.runVersion;
    const created = await runKeyedWorkflow(call, "workflow.create", requests.create);
    const active = await runKeyedWorkflow(call, "workflow.create", requests.activeArgs);
    const attached = await runKeyedWorkflow(call, "workflow.attach_reference", requests.attach);
    const completed = await runKeyedWorkflow(call, "workflow.step", requests.step);
    const conflict = await runKeyedWorkflow(call, "workflow.step", { ...requests.step, input: {} }).then(() => "", e => e.code);
    const actionConflict = await runAgentOperation(authority, { opId: "step", action: "project.rename", args: {} },
      () => { throw new Error("An existing workflow opId must not execute another action"); }).then(() => "", e => e.code);
    const denied = await Promise.all([{ owner: "other" }, { projectId: "other" }]
      .map(scope => readEditReceipt({ ...authority, ...scope }, { opId: "step" })));
    return { created, active, runId: created.run.runId, attached: attached.asset, completed, conflict, actionConflict,
      denied: denied.map(item => item.status), before, after: (await readRun()).run.runVersion };
  }, requests);
  assert.equal(requests.receipt.resultRef, requests.runId);
  assert.equal(requests.receipt.status, "committed");
  assert.equal(replayed.runId, requests.runId);
  assert.deepEqual(replayed.created, requests.opened);
  assert.deepEqual(replayed.active, requests.active);
  assert.deepEqual(replayed.attached, requests.attached.asset);
  assert.deepEqual(replayed.completed, requests.completed);
  assert.equal(replayed.conflict, "op_id_conflict");
  assert.equal(replayed.actionConflict, "op_id_conflict");
  assert.deepEqual(replayed.denied, ["unknown", "unknown"]);
  assert.equal(replayed.after, replayed.before);
});

test("R0 example uses the attached image metadata and preserves the human approval gate", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await create(strictPhotoGraph(), { humanApproval: true });
    const canvas = Object.assign(document.createElement("canvas"), { width: 32, height: 32 });
    const { nodeId, action, ...guards } = await args("ref.photo");
    const { asset } = await invoke("workflow.attach_reference", { ...guards, image: { base64: canvas.toDataURL().split(",")[1], facing: "back" } });
    const { run } = await readRun();
    const contract = run.nodeContract;
    const invalid = await fullStep("ref.photo", "configure", { operation: "reference", pack: {} });
    await step(contract.nodeId, contract.action, contract.exampleInput);
    return { invalid, beforeVersion: run.runVersion, contract, asset, after: (await readRun()).run };
  });
  assert.equal(result.contract.nodeId, "ref.photo");
  assert.equal(result.contract.exampleInput.pack.references[0].sha256, result.asset.sha256);
  assert.equal(result.invalid.run.runVersion, result.beforeVersion);
  assert.match(result.invalid.error.message, /input.pack.mode/);
  assert.deepEqual(result.invalid.error.exampleInput, result.contract.exampleInput);
  assert.equal(result.after.currentInstance, "ref.photo");
  assert.ok(!result.after.availableCommands.some(command => command.operation === "G0"));
});

test("interior and inspection examples carry the accepted shell and current candidate", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    const inspect = async node => {
      const first = (await readRun()).run.nodeContract;
      await step(node, "execute", first.exampleInput);
      return (await readRun()).run.nodeContract;
    };
    const exterior = await inspect("review.shell");
    await step("review.shell", "approve", exterior.approve.exampleInput);
    const interior = (await readRun()).run.nodeContract;
    const generated = await fullStep("plan.rooms", "execute", interior.exampleInput);
    await approve("plan.rooms");
    const build = (await readRun()).run.nodeContract;
    const candidate = await fullStep("build.interior", "execute", build.exampleInput);
    if (candidate.status === "failed") throw new Error(candidate.run.nodes["build.interior"].error);
    const inside = await inspect("review.interior");
    const approvedVersion = (await readRun()).run.runVersion;
    const rejected = await fullStep("review.interior", "rerun", { partIds: [1] });
    return { generated, inside, exterior, rejected, approvedVersion };
  });
  assert.equal(result.generated.run.nodes["plan.rooms"].status, "awaiting_review");
  assert.ok(result.exterior.approve.exampleInput.candidateId);
  assert.ok(result.inside.approve.exampleInput.candidateId);
  assert.equal(result.inside.nodeId, "review.interior");
  assert.equal(result.rejected.run.runVersion, result.approvedVersion);
  assert.match(result.rejected.error.message, /input\.partIds\[0\]/);
  assert.deepEqual(result.rejected.error.exampleInput, result.inside.rerun.exampleInput);
});
