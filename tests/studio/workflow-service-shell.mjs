import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { decodeSchematic } from "../../packages/schematic/src/index.ts";
import { genericTools, openPage, sandbox } from "./workflow-service-harness.mjs";

const fixture = new URL("../../packages/schematic/test/fixtures/worldedit-v2.schem", import.meta.url);

async function importedReview(page, humanApproval = true) {
  const { size, blocks } = await decodeSchematic(await readFile(fixture));
  const chest = blocks.find(b => b.entity);
  const entity = Array.from(chest.entity);
  await page.evaluate(async ({ size, blocks, humanApproval }) => {
    await seed(size, false, [], blocks.map(b => b.entity ? { ...b, entity: Uint8Array.from(b.entity) } : b));
    // Give the imported room a walkable floor for its ordinary review.interior circulation inspection.
    const floor = [];
    for (let x = 0; x < size.width; x++) for (let z = 0; z < size.length; z++) floor.push({ x, y: 0, z, state: "minecraft:stone" });
    await edit(floor);
    await createImportedFitout({ humanApproval });
    await step("review.interior", "configure", { inspection: { rules: { floating_clusters: "warning", circulation_reachability: "error" } } }, "user");
    // The fixture has a suspended stair above the middle of the front wall. Choose the clear doorway beside it.
    function clearEntrance(interior) {
      interior.entry = { ...interior.entry, x: 2 };
      interior.portals[0].position = interior.entry;
      return interior;
    }
    if (humanApproval) {
      await step("plan.rooms");
      const interior = clearEntrance((await persisted()).artifacts["plan.rooms"].interior);
      await step("plan.rooms", "approve", { interior }, "user");
    } else {
      const { loadProjectScene } = await import("/src/storage.ts");
      const { importedInterior, importedPlanningScene } = await import("/src/workflowExecutionInterior.ts");
      const { importedLayoutMarker } = await import("/src/workflowRunState.ts");
      const run = await persisted();
      const { history } = await loadProjectScene(read().projectId);
      const interior = importedInterior(importedPlanningScene(history, run), await importedLayoutMarker(run, "plan.rooms"));
      await step("plan.rooms", "execute", { interior: clearEntrance(interior) });
    }
    const attempt = await fullStep("build.interior", "execute", { jobs: [
      { partId: "door", guideId: "imported-room", code: "voxel.carve(3,1,2)" },
      { partId: "lamp", guideId: "imported-room", code: 'voxel.block(0,1,0,"stone")' },
    ] });
    if (attempt.run.nodes["build.interior"].error) throw Error(attempt.run.nodes["build.interior"].error);
    const review = await fullStep("review.interior");
    if (review.run.nodes["review.interior"].error) throw Error(review.run.nodes["review.interior"].error);
  }, { size, blocks: blocks.map(b => b.entity ? { ...b, entity: Array.from(b.entity) } : b), humanApproval });
  return entity;
}

test("automatic interior review pauses for the Studio user's shell decision", async t => {
  const { page } = await sandbox(t);
  const original = await importedReview(page, false);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const review = "review.interior";
    const before = await readRun(), base = read();
    const stopped = await driveWorkflow({ caller: "user" });
    const { candidateId, diffDigest, baseGeneration, baseMarker } = before.protocol.review.shellConflictDiff;
    const decision = { operation: "approveShellDiff", candidateId, diffDigest, baseGeneration, baseMarker };
    const denied = await step(review, "approve", { candidateId }, "provider");
    const forged = await step(review, "configure", decision, "provider");
    const rerun = await step("build.interior", "rerun");
    const unchanged = await readRun();
    const entity = Array.from(read().blocks.find(block => block.entity).entity);
    const user = await invoke("workflow.get", {}, "user");
    const signed = await step(review, "configure", decision, "user");
    const accepted = await step(review, "approve", { candidateId, verdict: "pass" }, "mcp");
    const row = await libraryStorage().get("workflowRuns", base.projectId);
    return { before, stopped, unchanged, entity, user, signed, accepted, denied, forged, rerun,
      shellApproval: row.run.shellDiffApproval, reviewApproval: row.execution.accepted[review].approval,
      generationDelta: read().revision - base.revision };
  });
  assert.deepEqual(result.before, result.unchanged);
  assert.equal(result.stopped.result.reason, "human");
  assert.equal(result.stopped.result.state.stopReason.code, "shell_conflict");
  assert.deepEqual(result.stopped.writes, []);
  assert.deepEqual(result.stopped.requests, []);
  assert.deepEqual(result.entity, original);
  assert.equal(result.before.status, "waiting_for_user");
  assert.equal(result.before.stopReason.code, "shell_conflict");
  assert.equal(result.before.run.reviewRepair, undefined);
  assert.ok(result.before.run.availableCommands.every(command => command.action !== "approve"));
  assert.ok(result.user.run.availableCommands.some(command => command.operation === "approveShellDiff"));
  assert.match(result.denied.error.message, /Approve the current shell difference/);
  assert.match(result.forged.error.message, /trusted human decision/);
  assert.match(result.rerun.error.message, /Studio user must decide/);
  for (const refusal of [result.denied, result.forged, result.rerun]) {
    assert.equal(refusal.error.recovery.retryable, false);
    assert.equal(refusal.error.recovery.next, "studio");
    assert.equal(refusal.error.recovery.expectedRunVersion, result.before.run.runVersion);
    assert.equal(refusal.stopReason.code, "shell_conflict");
    assert.equal(refusal.run.availableCommands.some(command => command.operation === "approveShellDiff"), false);
  }
  const diff = result.rerun.review.shellConflictDiff;
  assert.equal(diff.cellCount, 1);
  assert.equal(diff.samples[0].position.x, 3);
  assert.equal(diff.cells, undefined);
  assert.equal(diff.details.tool, "workflow.get");
  assert.equal(result.signed.status, "awaiting_review");
  assert.equal(result.accepted.status, "succeeded");
  assert.equal(result.shellApproval.candidateId, result.reviewApproval.candidateId);
  assert.equal(result.reviewApproval.basis, "visual");
  assert.equal(result.generationDelta, 1);
});

test("imported shell decisions bind the saved entity, candidate, base, caller and operation across reload and history", async t => {
  const { page, context } = await sandbox(t);
  const original = await importedReview(page);
  const before = await page.evaluate(async () => {
    const row = await persisted();
    const { candidateId, baseMarker, baseGeneration, diffDigest, cells } = row.artifacts["build.interior"].candidate.shellConflictDiff;
    const input = { operation: "approveShellDiff", candidateId, baseMarker, baseGeneration, diffDigest };
    const deny = promise => promise.then(result => result.error?.message ?? "", e => e.message);
    const denials = [];
    for (const [field, value] of Object.entries({ candidateId: "other", baseMarker: "other", baseGeneration: baseGeneration + 1, diffDigest: "wrong" })) {
      denials.push(await deny(step("review.interior", "configure", { ...input, [field]: value }, "user")));
    }
    for (const caller of ["provider", "mcp"]) {
      denials.push(await deny(step("review.interior", "configure", input, caller)),
        await deny(step("review.interior", "approve", { candidateId, verdict: "pass" }, caller)));
    }
    denials.push(await deny(approve("review.interior")), await deny(step("build.interior", "configure", input, "user")));
    const forged = await args("build.interior", "execute");
    denials.push(await deny(invoke("workflow.step", { ...forged, artifact: row.artifacts["build.interior"] })));
    const user = await invoke("workflow.get", {}, "user"), mcp = await readRun();
    const offered = state => state.run.availableCommands.filter(c => c.nodeId === "review.interior").map(c => c.operation ?? c.action);
    const request = await args("review.interior", "configure", input);
    for (const field of ["expectedRunVersion", "expectedRevision", "expectedContextRevision"]) {
      denials.push(await deny(invoke("workflow.step", { ...request, [field]: request[field] + 1 }, "user")));
    }
    const saved = await invoke("workflow.step", request, "user");
    const resigned = await deny(step("review.interior", "configure", input, "user"));
    return { request, saved, denials, resigned, user: offered(user), mcp: offered(mcp),
      untouched: row.runVersion === user.run.runVersion, entity: Array.from(read().blocks.find(b => b.entity).entity),
      cells, marker: scene().interiorPlan.baseMarker, base: row.shellSource };
  });
  assert.equal(before.base, "imported_shell");
  assert.ok(before.marker);
  assert.equal(before.untouched, true);
  assert.deepEqual(before.cells.map(c => [c.position, c.partId, c.after]), [[{ x: 3, y: 1, z: 2 }, "door", "minecraft:air"]]);
  assert.ok(before.cells[0].entityHash);
  assert.deepEqual(before.entity, original);
  assert.ok(before.denials.every(Boolean), JSON.stringify(before.denials));
  assert.ok(before.user.includes("approveShellDiff") && before.user.includes("rejectShellDiff") && !before.user.includes("approve"));
  assert.ok(!before.mcp.includes("approveShellDiff") && !before.mcp.includes("approve"));
  assert.match(before.resigned, /already been approved/);
  const fresh = await openPage(context);
  const after = await fresh.evaluate(async request => {
    await reload();
    const replay = await invoke("workflow.step", request, "user");
    const reused = await invoke("workflow.step", { ...request, input: { ...request.input, diffDigest: "altered" } }, "user")
      .then(() => "", e => e.message);
    const receipt = (await persisted()).shellDiffApproval;
    const accepted = await approve("review.interior");
    const { loadProject } = await import("/src/storage.ts");
    const restored = SceneHistory.fromSnapshot((await loadProject(read().projectId)).snapshot);
    const chest = { x: 3, y: 1, z: 2 };
    const absent = !restored.blockAt(chest);
    restored.undo();
    const undo = Array.from(restored.blockAt(chest).entity);
    restored.redo();
    return { replay, reused, receipt, accepted: accepted.status, absent, undo, redo: !restored.blockAt(chest) };
  }, before.request);
  assert.deepEqual(after.replay, before.saved);
  assert.match(after.reused, /different arguments/);
  assert.equal(after.receipt.opId, before.request.opId);
  assert.equal(after.accepted, "succeeded");
  assert.ok(after.absent && after.redo);
  assert.deepEqual(after.undo, original);
});

test("rejecting an imported shell conflict returns only its proposing parts for repair and preserves the exact original entity", async t => {
  const { page } = await sandbox(t);
  const original = await importedReview(page);
  const result = await page.evaluate(async () => {
    const diff = (await persisted()).artifacts["build.interior"].candidate.shellConflictDiff;
    const { candidateId, baseMarker, baseGeneration, diffDigest } = diff;
    const input = { operation: "rejectShellDiff", candidateId, baseMarker, baseGeneration, diffDigest };
    const request = await args("review.interior", "configure", input);
    const rejected = await invoke("workflow.step", request, "user");
    const again = await invoke("workflow.step", request, "user");
    const repaired = await fullStep("build.interior", "execute", { partId: "door", guideId: "imported-room", code: 'voxel.block(1,1,1,"stone")' });
    if (repaired.run.nodes["build.interior"].error) throw Error(repaired.run.nodes["build.interior"].error);
    const review = await fullStep("review.interior");
    const changed = await step("review.interior", "configure", { ...input, operation: "approveShellDiff" }, "user").then(() => "", e => e.message);
    const finish = await approve("review.interior");
    return { rejected, again, review, changed, finish, entity: Array.from(read().blocks.find(b => b.entity).entity),
      retained: read().blocks.some(b => b.x === 0 && b.y === 1 && b.z === 0 && b.state === "minecraft:stone") };
  });
  assert.deepEqual(result.rejected, result.again);
  assert.deepEqual(result.rejected.run.nodes["build.interior"].stalePartIds, ["door"]);
  assert.match(result.rejected.run.feedback["build.interior"], /绕开外壳.*\(3,1,2\)/);
  assert.equal(result.review.protocol.candidate.shellConflictDiff, undefined);
  assert.ok(result.changed);
  assert.ok(result.retained);
  assert.equal(result.finish.status, "succeeded");
  assert.deepEqual(result.entity, original);
});

test("an N5 shell keeps its approved aperture and requires a fresh decision when an unpermitted proposal or project changes", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell");
    await step("review.shell");
    await approve("review.shell");
    await draftRooms();
    const { shellLock, macro } = scene();
    const { interior } = (await persisted()).artifacts["plan.rooms"];
    const p = macro.guides.find(guide => guide.kind === "roof").boxes[0].min;
    interior.guides.push({ guideId: "skylight", name: "Roof opening", kind: "opening", boxes: [{ min: p, max: p }] });
    await step("plan.rooms", "approve", { interior }, "user");
    const base = read().revision;
    const window = { partId: "window", guideId: "skylight", code: 'voxel.scope("skylight", () => voxel.carve(0,0,0))' };
    const [permit] = interior.permits, at = permit.boxes[0].min;
    const stair = { partId: "stairs", guideId: "stair", code: `voxel.carve(${JSON.stringify(permit.apertureId)},${at.x},${at.y},${at.z})` };
    async function construct(jobs) {
      const build = await fullStep("build.interior", "execute", { jobs });
      if (build.run.nodes["build.interior"].error) throw Error(build.run.nodes["build.interior"].error);
      await step("review.interior");
      return (await persisted()).artifacts["build.interior"].candidate.shellConflictDiff;
    }
    function request(diff) {
      const { candidateId, baseMarker, baseGeneration, diffDigest } = diff;
      return { operation: "approveShellDiff", candidateId, baseMarker, baseGeneration, diffDigest };
    }
    const first = await construct([window, stair]);
    await step("review.interior", "configure", request(first), "user");
    await step("build.interior", "rerun", { partIds: ["window"] });
    const second = await construct([{ ...window, code: 'voxel.scope("skylight", () => voxel.block(0,0,0,"minecraft:glass"))' }]);
    const deny = fn => fn.then(() => "", error => error.message);
    const expired = await deny(step("review.interior", "configure", request(first), "user"));
    const unsigned = await deny(approve("review.interior"));
    const resign = await step("review.interior", "configure", request(second), "user");
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const { openProjectDatabase } = await import("/src/projectIdb.ts");
    const stored = await libraryStorage().get("workflowRuns", read().projectId);
    const db = await openProjectDatabase();
    function writeRow(row) {
      return new Promise((resolve, reject) => {
        const tx = db.transaction("workflowRuns", "readwrite");
        tx.objectStore("workflowRuns").put(row);
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }
    const corrupt = structuredClone(stored);
    corrupt.run.artifacts["build.interior"].candidate.shellConflictDiff.cells[0].after = "minecraft:sand";
    await writeRow(corrupt);
    const inconsistent = await deny(approve("review.interior"));
    delete corrupt.run.artifacts["build.interior"].candidate.shellConflictDiff;
    await writeRow(corrupt);
    const missing = await deny(approve("review.interior"));
    await writeRow(stored);
    await edit([{ x: 0, y: 0, z: 0, state: "minecraft:stone" }]);
    const stale = await deny(approve("review.interior"));
    const staleSign = await deny(step("review.interior", "configure", request(second), "user"));
    return { shellLock, source: first.shellSource, base, first, second, expired, unsigned, stale, staleSign,
      inconsistent, missing, signed: resign.protocol.review.shellDiffApproved, actualShell: scene().shellLock, live: await readRun() };
  });
  assert.equal(result.source, "shell_lock");
  assert.deepEqual(result.actualShell, result.shellLock);
  assert.equal(result.first.baseGeneration, result.base);
  assert.deepEqual(result.first.cells.map(cell => cell.partId), ["window"]);
  assert.notEqual(result.first.candidateId, result.second.candidateId);
  assert.notEqual(result.first.diffDigest, result.second.diffDigest);
  assert.ok(result.signed && result.expired && result.unsigned && result.stale && result.staleSign);
  assert.match(result.inconsistent, /saved shell difference/);
  assert.match(result.missing, /saved shell difference/);
  assert.equal(result.live.protocol.candidate, null);
});

test("imported room starters furnish empty space through the ordinary N8 gate", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const size = { width: 5, height: 4, length: 5 };
    const blocks = [{ x: 0, y: 2, z: 0, state: "minecraft:stone" }];
    for (let x = 0; x < size.width; x++) for (let z = 0; z < size.length; z++) blocks.push({ x, y: 0, z, state: "minecraft:stone" });
    await seed(size, false, [], blocks);
    await createImportedFitout({ humanApproval: true });
    await step("review.interior", "configure", { inspection: { rules: { floating_clusters: "warning", circulation_reachability: "error" } } }, "user");
    const contract = (await readRun()).run.nodeContract;
    const layout = await fullStep("plan.rooms", "execute", contract.exampleInput);
    await approve("plan.rooms");
    const room = (await persisted()).artifacts["plan.rooms"].interior.guides[0];
    const { min } = room.boxes[0];
    const built = await fullStep("build.interior", "execute", { jobs: [{ partId: "furniture", guideId: room.guideId,
      code: 'voxel.block(' + [min.x + 1, min.y + 1, min.z + 1].join(",") + ',"minecraft:crafting_table")' }] });
    if (built.run.nodes["build.interior"].error) throw Error(built.run.nodes["build.interior"].error);
    await step("review.interior");
    const review = await invoke("workflow.get", {}, "user");
    const applied = await approve("review.interior");
    const run = await persisted();
    return { layout: layout.run.artifacts["plan.rooms"].interior, review, applied, shelf: read().blocks.find(b => b.state === "minecraft:crafting_table"),
      generatedExterior: Boolean(run.artifacts["plan.shell"] || run.artifacts["build.shell"] || run.artifacts["review.shell"]), lock: scene().shellLock };
  });
  assert.equal(result.layout.guides[0].guideId, "imported-room");
  assert.equal(result.review.protocol.candidate.shellConflictDiff, undefined);
  const actions = result.review.run.availableCommands.map(command => command.operation ?? command.action);
  assert.ok(actions.includes("approve") && !actions.includes("approveShellDiff"));
  assert.equal(result.applied.status, "succeeded");
  assert.equal(result.generatedExterior, false);
  assert.equal(result.lock, undefined);
  assert.ok(result.shelf);
});

test("air-only imports stay at N6 and incomplete macro metadata falls back to occupied geometry", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const { importedShellBounds, importedEnvelope, importedInterior } = await import("/src/workflowExecutionInterior.ts");
    const size = { width: 7, height: 6, length: 5 };
    const air = [{ x: 0, y: 0, z: 0, state: "minecraft:cave_air" }, { x: 6, y: 5, z: 4, state: "minecraft:void_air" }];
    await seed(size, false, [], air);
    const denied = await create({ template: "imported_fitout" }).then(() => "", e => e.message);
    const after = await persisted();
    const history = new SceneHistory(air);
    const empty = importedShellBounds(history);
    history.apply([{ x: 2, y: 1, z: 2, state: "minecraft:stone" }]);
    const remnant = { guideId: "foundation", kind: "foundation", name: "Foundation", boxes: [importedShellBounds(history)] };
    const partial = { guides: [remnant], ownership: [], macro: { front: "-x", storeys: [], guides: [remnant] } };
    const scene = importedEnvelope(partial, history);
    const room = importedInterior(scene, "macro:" + "a".repeat(64));
    history.undo();
    const undone = importedShellBounds(history);
    return { denied, runCreated: Boolean(after), empty, undone, room,
      legacyGuide: scene.macro.guides[0], front: scene.macro.front };
  });
  assert.match(result.denied, /非空.*导入.*批准外壳/);
  assert.equal(result.runCreated, false);
  assert.equal(result.empty, undefined);
  assert.equal(result.undone, undefined);
  assert.equal(result.front, "-x");
  assert.equal(result.legacyGuide.guideId, "foundation");
  assert.deepEqual(result.room.guides[0].boxes, [{ min: { x: 2, y: 1, z: 2 }, max: { x: 2, y: 1, z: 2 } }]);
});

test("oversized shell evidence pages retain every cell and expire when the review is signed", async t => {
  const { page } = await sandbox(t);
  const result = await page.evaluate(async () => {
    const size = { width: 32, height: 3, length: 32 };
    const blocks = [{ x: 0, y: 2, z: 0, state: "minecraft:stone" }];
    for (let x = 0; x < 32; x++) for (let z = 0; z < 32; z++) blocks.push({ x, y: 0, z, state: "minecraft:stone" });
    await seed(size, false, [], blocks);
    await createImportedFitout({ humanApproval: true });
    await step("review.interior", "configure", { inspection: { rules: { floating_clusters: "warning", circulation_reachability: "error" } } }, "user");
    await step("plan.rooms");
    await approve("plan.rooms");
    const built = await fullStep("build.interior", "execute", { partId: "floor", guideId: "imported-room", code: 'voxel.box(0,0,0,31,0,31,"bricks")' });
    if (built.run.nodes["build.interior"].error) throw Error(built.run.nodes["build.interior"].error);
    await step("review.interior");
    const review = await readRun();
    const pages = await readProtocolPages(review.protocolPage);
    const { candidateId, baseMarker, baseGeneration, diffDigest, cells } = pages.value.candidate.shellConflictDiff;
    const exact = JSON.stringify(cells.map(c => [c.position.x, c.position.z, c.after, c.clusterId])) ===
      JSON.stringify((await persisted()).artifacts["build.interior"].candidate.shellConflictDiff.cells.map(c => [c.position.x, c.position.z, c.after, c.clusterId]));
    await step("review.interior", "configure", { operation: "approveShellDiff", candidateId, baseMarker, baseGeneration, diffDigest }, "user");
    const expired = await invoke("workflow.get", { protocolPage: review.protocolPage }).then(() => "", e => e.message);
    return { count: cells.length, clusters: pages.value.review.shellConflictDiff.clusterCount, exact, pages: pages.pages, max: pages.maxPageBytes,
      bytes: new TextEncoder().encode(JSON.stringify(review)).byteLength, expired };
  });
  assert.equal(result.count, 1024);
  assert.equal(result.clusters, 1);
  assert.ok(result.exact && result.pages > 1);
  assert.ok(result.max <= 98_304 && result.bytes <= 98_304);
  assert.match(result.expired, /expired/);
});

test("generic edit, live preview and history checkout protect an imported cell before and after its N8 signature", async t => {
  const { page } = await sandbox(t);
  await genericTools(page);
  const result = await page.evaluate(async () => {
    const positive = { x: 1, y: 1, z: 1 };
    const floor = [];
    for (let x = 0; x < 5; x++) for (let z = 0; z < 5; z++) floor.push({ x, y: 0, z, state: "minecraft:stone" });
    await seed({ width: 5, height: 4, length: 5 }, false, [], floor);
    await edit([{ ...positive, state: "minecraft:stone" }]);
    await createImportedFitout({ humanApproval: true });
    await step("review.interior", "configure", { inspection: { rules: { floating_clusters: "warning", circulation_reachability: "error" } } }, "user");
    await step("plan.rooms");
    await approve("plan.rooms");
    const code = 'voxel.block(1,1,1,"minecraft:glass")';
    await step("build.interior", "execute", { partId: "pane", guideId: "imported-room", code });
    await step("review.interior");
    const { candidateId, baseMarker, baseGeneration, diffDigest } = (await persisted()).artifacts["build.interior"].candidate.shellConflictDiff;
    const deny = fn => fn.then(() => "", e => e.message);
    const blocked = async () => {
      const checks = [await deny(rawEdit(positive, "minecraft:glass")), await deny(preview(code)), await deny(checkout(0))];
      for (const mode of ["save", "prepared", "queue"]) checks.push(await deny(inferredSave(mode, positive, "minecraft:glass")));
      return checks;
    };
    const before = read().revision;
    const unsigned = await blocked();
    await step("review.interior", "configure", { operation: "approveShellDiff", candidateId, baseMarker, baseGeneration, diffDigest }, "user");
    const signed = await blocked();
    const after = read().revision;
    const applied = await approve("review.interior");
    const completed = await rawEdit(positive, "minecraft:bricks");
    return { unsigned, signed, before, after, applied: applied.status, completed: completed.changed };
  });
  for (const [raw, program, ...inferred] of [result.unsigned, result.signed]) {
    for (const message of [raw, ...inferred]) assert.match(message, /active workflow protects shell cell \(1,1,1\)/);
    assert.match(program, /workflow/i);
  }
  assert.equal(result.before, result.after);
  assert.equal(result.applied, "succeeded");
  assert.equal(result.completed, 1);
});

test("the active N5 shell rejects free programs while direct empty-cell edits and user edits remain available", async t => {
  const { page } = await sandbox(t);
  await genericTools(page);
  const result = await page.evaluate(async () => {
    await seed();
    await plan({ humanApproval: true });
    await approve("plan.shell");
    await buildHouse("build.shell"); await step("review.shell"); await approve("review.shell");
    const s = scene();
    const part = s.ownership.find(p => s.shellLock.partIds.includes(p.partId) && p.spans.some(span => span.state !== "minecraft:air"));
    const { start, state } = part.spans.find(span => span.state !== "minecraft:air");
    const next = state === "minecraft:glass" ? "minecraft:bricks" : "minecraft:glass";
    const denied = await rawEdit(start, next).then(() => "", e => e.message);
    const programDenied = await preview('voxel.block(0,25,0,"minecraft:stone")').then(() => "", e => e.message);
    const added = await rawEdit({ x: 0, y: 25, z: 0 }, "minecraft:stone");
    // A non-shell occupied cell can be edited through the inferred-agent queue, including a lost response.
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const db = libraryStorage(), commit = db.commitProject, attempts = [];
    db.commitProject = async encoded => {
      attempts.push(encoded);
      const receipt = await commit.call(db, encoded);
      if (attempts.length === 1) throw Error("Lost response after durable commit");
      return receipt;
    };
    try { await inferredSave("queue", { x: 0, y: 25, z: 0 }, "minecraft:glass"); }
    finally { db.commitProject = commit; }
    await reload();
    const queued = read().blocks.find(b => b.x === 0 && b.y === 25 && b.z === 0).state;
    await edit([{ ...start, state: next }]);
    const visible = read().blocks.find(b => b.x === start.x && b.y === start.y && b.z === start.z).state;
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await archiveWorkflowRun(read().projectId, (await persisted()).runVersion);
    const archived = await rawEdit(start, state);
    return { denied, programDenied, added: added.changed, queued, retried: attempts.length === 2 && attempts[0] === attempts[1],
      visible, next, archived: archived.changed };
  });
  assert.match(result.denied, /active workflow protects shell cell/);
  assert.match(result.programDenied, /workflow/i);
  assert.equal(result.added, 1);
  assert.ok(result.retried);
  assert.equal(result.queued, "minecraft:glass");
  assert.equal(result.visible, result.next);
  assert.equal(result.archived, 1);
});

test("a generic writer racing a new imported-shell run conflicts in the existing project transaction", async t => {
  const { page } = await sandbox(t);
  await genericTools(page);
  const result = await page.evaluate(async () => {
    const { libraryStorage } = await import("/src/libraryStorage.ts");
    const p = { x: 1, y: 1, z: 1 };
    await seed({ width: 4, height: 4, length: 4 }, false, [], [{ ...p, state: "minecraft:stone" }]);
    const db = libraryStorage(), commit = db.commitProject;
    async function race(connect) {
      let expected;
      db.commitProject = async encoded => {
        const request = JSON.parse(encoded);
        if (request.writeOrigin === "agent") {
          db.commitProject = commit;
          expected = request.expectedWorkflow;
          await connect();
        }
        return commit.call(db, encoded);
      };
      try {
        const denied = await rawEdit(p, "minecraft:glass").then(() => "", e => e.message);
        return { expected, denied };
      } finally { db.commitProject = commit; }
    }
    const created = await race(() => create({ template: "imported_fitout" }));
    await reload();
    const retry = await rawEdit(p, "minecraft:glass").then(() => "", e => e.message);
    const imported = await persisted();
    const { archiveWorkflowRun } = await import("/src/workflowStorage.ts");
    await archiveWorkflowRun(imported.projectId, imported.runVersion);
    await create(authoredShellGraph({ interior: false }));
    const old = await persisted();
    const reconnected = await race(() => step("plan.shell", "configure", { graph: createTemplateGraph("imported_fitout") }, "user"));
    return { created, retry, reconnected, guard: { runId: old.runId, runVersion: old.runVersion },
      revision: read().revision, state: read().blocks[0].state };
  });
  assert.equal(result.created.expected, null);
  assert.ok(result.created.denied);
  assert.match(result.retry, /active workflow protects shell cell/);
  assert.deepEqual(result.reconnected.expected, result.guard);
  assert.ok(result.reconnected.denied);
  assert.equal(result.revision, 1);
  assert.equal(result.state, "minecraft:stone");
});
