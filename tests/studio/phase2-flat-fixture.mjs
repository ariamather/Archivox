export async function projectExportRoundTrip({ coreUrl, schematicUrl, workflowUrl, exchange, React, createRoot, flushSync }) {
  const { SceneHistory } = await import(coreUrl);
  const { createSchematic, encodeSchematic } = await import(schematicUrl);
  const { workflowFixture, size } = await import(workflowUrl);
  const { ProjectHistoryExportDialog } = await import("/src/project/ProjectHistoryExportDialog.tsx");
  const { libraryStorage } = await import("/src/libraryStorage.ts");
  const { createProjectBundle, loadProjectScene, saveAsset, createProject, readProjectProgramState } = await import("/src/storage.ts");
  const { workflowExistingShell } = await import("/src/workflowExecutionStorage.ts");
  const { inspectEditCandidate } = await import("/src/agentEditCandidates.ts");
  const { packProjectForExport, packStoredProjectForExport, readBrowserFile, saveStudioFile, unpackProject } = await import("/src/projectFiles.ts");
  const native = Boolean(window.__TAURI__?.core?.invoke);
  const storage = libraryStorage();
  function verify(value, description) { if (!value) throw new Error(description); }
  function equal(actual, expected, description) {
    const stringify = value => JSON.stringify(value, (_key, item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
    const left = stringify(actual), right = stringify(expected);
    verify(left === right, `${description}: ${left?.slice(0, 1200)} !== ${right?.slice(0, 1200)}`);
  }
  const point = (x = 0, y = 0, z = 0) => ({ x, y, z });
  const stone = { ...point(), state: "minecraft:stone" };
  const brass = { ...point(), state: "minecraft:gold_block" };
  const chest = { ...point(1), state: "minecraft:chest", entity: Uint8Array.of(10, 0, 0, 0) };
  const part = { id: "chest", name: "现有部件", min: point(1), max: point(1), note: "现有说明" };
  const marker = `program-${"a".repeat(64)}`;
  const redoMarker = `program-${"b".repeat(64)}`;
  const recipe = { code: "// 建造配方", seed: 7, parts: [] };
  const { accepted } = workflowFixture();
  const { start, state } = accepted.ownership[0].spans[0];
  const view = { id: "view", name: "查看建筑", eye: point(3, 3, 10), target: point(1), projection: "perspective", scale: 2 };
  const inspection = { waypoints: [view], supplies: { "minecraft:stone": 2 }, blocksPerMinute: 33 };
  const title = "当前建筑";
  const source = await encodeSchematic(createSchematic(size), [stone]);
  const history = new SceneHistory([stone]);
  verify(history.apply([chest], [part], { marker }), "initial program edit");
  verify(history.applyWorkflow([{ ...start, state }], accepted, { marker: "workflow-gate-approval" }), "accepted shell edit");
  verify(history.retitle("旧建筑", title), "title edit");
  verify(history.apply([brass, { ...chest, entity: Uint8Array.of(11, 0) }], [{ id: part.id, removed: true }], { marker: redoMarker }), "redo edit");
  verify(history.restoreVersion(3), "undo to selected cursor");
  const id = "portable-source";
  const { generation } = await createProject({ id, title, source, size, inspection, updated: 10,
    snapshot: history.exportSnapshot(),
    programState: [{ marker, recipe, owner: "old-owner", receipt: { projectId: id } }, { marker: redoMarker, recipe }],
  });
  const asset = await saveAsset({ projectId: id, expectedGeneration: generation, title: "素材", size, blocks: [chest] });
  // Seed a legacy timeline through the shared durable protocol after today's guarded
  // creation and asset writers have established the portable payload identities.
  verify(history.redo(), "restore redo tip before seeding legacy history");
  for (let index = 4; index < 32_769; index++) verify(history.apply([index % 2 ? brass : stone]), `edit ${index}`);
  verify(history.restoreVersion(3), "select legacy export cursor");
  const { encodeProjectCommit, projectHeadToken, projectRowsFromSnapshot } = await import("/src/projectPersistenceProtocol.ts");
  const head = await storage.projectHead(id);
  equal(head.generation, asset.generation, "portable attachments committed");
  const legacy = projectRowsFromSnapshot(history.exportSnapshot(), { ...head, baseId: crypto.randomUUID(),
    generation: head.generation + 1, blockRevision: history.blockRevision }, () => crypto.randomUUID());
  const result = await storage.commitProject(encodeProjectCommit({ formatVersion: 2, projectId: id, opId: "legacy",
    expected: projectHeadToken(head), writeOrigin: "user", mutation: { kind: "replace", ...legacy, branchId: "before-legacy" } }));
  equal(result.status, "committed", "legacy fixture stored on the selected backend");
  const current = legacy.head.generation;

  const createDialog = createRoot(document.body.appendChild(document.createElement("div")));
  let decisions = 0;
  function decide(action) {
    return (exceeded, signal) => new Promise(resolve => {
      decisions++;
      equal(exceeded, [{ kind: "steps", value: 32_769, limit: 32_768 }], "all overages are reported");
      const finish = (allow) => {
        flushSync(() => createDialog.render(null));
        resolve(allow);
      };
      flushSync(() => createDialog.render(React.createElement(ProjectHistoryExportDialog, {
        exceeded, onConfirm: () => finish(true), onCancel: () => finish(false),
      })));
      const dialog = document.querySelector("dialog[open]");
      verify(dialog?.querySelector("li").textContent.includes("32,769"), "dialog shows the measured value");
      verify(document.activeElement.textContent === "取消并继续编辑", "cancel action has the initial focus");
      if (action === "escape") dialog.dispatchEvent(new Event("cancel", { cancelable: true }));
      if (action === "confirm") {
        const button = dialog.querySelector(".primary");
        verify(button.textContent === "仅导出当前最终建筑（不含旧历史）", "explicit confirmation text");
        button.click();
      }
      if (action === "abort") signal.addEventListener("abort", () => finish(false), { once: true });
    });
  }

  let publications = 0;
  const exportedSha256 = {};
  const receivedSha256 = {};
  async function sha256(bytes) {
    return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      byte => byte.toString(16).padStart(2, "0")).join("");
  }
  async function publish(bytes, name) {
    if (!bytes) return;
    publications++;
    const response = await fetch(`/flat-archive/${name}`, { method: "POST", body: bytes });
    verify(response.ok, "fixture file persisted");
    exportedSha256[name] = await sha256(bytes);
  }

  const startTime = performance.now();
  await publish(await packStoredProjectForExport(id, current, decide("escape")), "cancelled.voxelproj");
  verify(publications === 0 && !document.querySelector("dialog"), "cancel published no bytes");
  const abort = new AbortController();
  await packStoredProjectForExport(id, current, (items, signal) => {
    const choice = decide("abort")(items, signal);
    abort.abort();
    return choice;
  }, abort.signal).then(() => { throw new Error("Abort unexpectedly succeeded"); }, error => {
    equal(error.name, "AbortError", "abort rejected while waiting for consent");
  });
  const flatBytes = await packStoredProjectForExport(id, current, decide("confirm"));
  if (!native) {
    verify(await saveStudioFile("voxelproj", "served-download", flatBytes), "browser download reached the production save path");
  }
  await publish(flatBytes, "flat.voxelproj");
  equal(publications, 1, "only the confirmed export published");
  equal(decisions, 3, "every over-budget attempt requested a decision");

  async function importFromFile(name) {
    const response = await fetch(`/flat-archive/${name}`);
    verify(response.ok, "fixture file could be read");
    const { bytes } = await readBrowserFile(new File([await response.blob()], name));
    if (name.startsWith("exchange-")) receivedSha256[name.slice("exchange-".length)] = await sha256(bytes);
    const bundle = await unpackProject(bytes);
    const imported = await createProjectBundle(bundle);
    if (bundle.source) {
      const { record } = await loadProjectScene(imported.id);
      equal([...record.source], [...bundle.source], "source bytes in the imported archive remain unchanged");
    }
    return imported;
  }

  const imported = await importFromFile("flat.voxelproj");
  const reopened = await loadProjectScene(imported.id);
  const original = await loadProjectScene(id);
  equal(original.head.generation, current, "export did not advance the original generation");
  equal(original.history.exportSnapshot(), history.exportSnapshot(), "original full history and redo still intact");
  verify(original.history.canRedo, "original can still redo");
  equal(reopened.history.blocks(), history.blocks(), "current visible blocks and entities restored");
  equal(reopened.history.parts(), history.parts(), "only current parts restored");
  equal(reopened.history.workflowState(), history.workflowState(), "effective workflow restored");
  equal(workflowExistingShell(reopened.history), accepted.shellLock.baseMarker, "inherited scene shell lock remains valid");
  equal(reopened.record.title, title, "current title restored");
  equal(reopened.record.inspection, inspection, "camera and supplies restored");
  equal(reopened.record.size, size, "dimensions restored");
  equal([...reopened.record.source], [...source], "source bytes unchanged");
  equal(reopened.record.origin, { projectId: id, revision: current }, "portable source provenance restored");
  verify(!reopened.history.canRedo && reopened.history.latestVersion === 1, "no old steps or redo; only the recipe checkpoint remains");
  equal(reopened.history.entryMeta(1), { marker }, "recipe checkpoint contains only its marker");
  equal(await readProjectProgramState(reopened.head), [{ marker, recipe }], "active recipe restored without old scope or redo recipe");
  await inspectEditCandidate({ projectId: imported.id, owner: "old-owner", windowId: "cold-open", verify: () => {} }, marker)
    .then(() => { throw new Error("imported recipe exposed preview authority"); }, error => {
      verify(String(error).includes("Unknown previewId"), "old preview is outside the imported scope");
    });
  const assets = await storage.listAssets(imported.id);
  equal(assets[0].versions[0].blocks, [chest], "asset block entity restored");
  equal(assets[0].versions[0].source.projectId, id, "asset provenance restored");

  // Once the flat copy has ordinary history, exporting it preserves the full
  // cursor and redo without a flatten confirmation.
  const underBudget = new SceneHistory([stone]);
  underBudget.apply([brass]);
  underBudget.undo();
  const smallId = "portable-full-source";
  const { generation: smallGeneration } = await createProject({ id: smallId, title: "完整建筑", size, updated: 20, snapshot: underBudget.exportSnapshot() });
  await publish(await packStoredProjectForExport(smallId, smallGeneration, () => { throw new Error("unexpected consent"); }), "full.voxelproj");
  const complete = await importFromFile("full.voxelproj");
  const fullHistory = (await loadProjectScene(complete.id)).history;
  verify(fullHistory.canRedo && fullHistory.version === 0, "complete export restored ordinary redo");
  verify(fullHistory.redo(), "restored branch can move");
  equal(fullHistory.blocks(), [brass], "restored redo has correct blocks");
  createDialog.unmount();

  if (exchange) {
    const incomingFlat = await importFromFile("exchange-flat.voxelproj");
    const incomingFull = await importFromFile("exchange-full.voxelproj");
    const otherFlat = await loadProjectScene(incomingFlat.id);
    equal(otherFlat.history.blocks(), history.blocks(), "other backend flat blocks and entities restored");
    equal(otherFlat.history.parts(), history.parts(), "other backend flat parts restored");
    equal(otherFlat.history.workflowState(), history.workflowState(), "other backend flat workflow restored");
    equal(otherFlat.record.inspection, inspection, "other backend inspection restored");
    equal((await storage.listAssets(incomingFlat.id))[0].versions[0].blocks, [chest], "other backend asset recovered");
    verify((await loadProjectScene(incomingFull.id)).history.canRedo, "other backend full history still supports redo");
  }

  if (!native) {
    const entity = Array(9000).fill(255);
    const base = Array.from({ length: 2800 }, (_, x) => ({ ...point(x), state: chest.state, entity }));
    const tooLarge = { sourceProjectId: "oversized-scene", sourceRevision: 1, title, size: { ...size, width: base.length }, assets: [],
      snapshot: { formatVersion: 1, cursor: 0, revision: 0, base, edits: [] } };
    await packProjectForExport(tooLarge, async ([item]) => {
      verify(item.kind === "historyBytes" && item.value > item.limit, "shown the full size overage");
      return true;
    }).then(() => { throw new Error("an oversized flat scene returned publishable bytes"); }, error => {
      verify(error.mode === "current" && error.exceeded[0].kind === "historyBytes", "flatten-specific budget result");
      verify(error.message.includes("当前建筑本身超过"), "flatten-specific budget explanation");
    });
  }

  return { native, userAgent: navigator.userAgent, sourceId: id, importedId: imported.id, completeId: complete.id,
    exchange, steps: original.history.latestVersion, originalCursor: original.history.version, flattenedCursor: reopened.history.version,
    flatBytes: flatBytes.byteLength, exportedSha256, receivedSha256, elapsedMs: Math.round(performance.now() - startTime) };
}
