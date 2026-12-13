// Run with the Studio Vite server. Environment variables match storage.browser.cjs.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { viteFsUrl } = require('../support/test-host.mjs');

const url = new URL('/__agent-storage-test__.html', process.env.STUDIO_URL || 'http://127.0.0.1:5173').href;
const packagesUrl = viteFsUrl(resolve(__dirname, '../../packages') + '/');

async function initialize(page) {
  await page.goto(url);
  await page.evaluate(async (path) => {
    const store = await import('/src/storage.ts');
    const { SceneHistory, SceneOverlay } = await import(path + 'core/src/index.ts');
    const { buildOperationsId, parseBuildOperationsRequest } = await import(path + 'agent-tools/src/build-operations.ts');
    window.store = store;
    window.SceneHistory = SceneHistory;
    window.SceneOverlay = SceneOverlay;
    window.projectId = 'row-with-stairs';
    window.stair = { x: 0, y: 1, z: 0, state: 'minecraft:spruce_stairs[facing=north,half=top,shape=inner_right,waterlogged=true]' };
    window.range = { min: { x: 0, y: 1, z: 0 }, max: { x: 1, y: 1, z: 1 } };
    window.request = (values = {}) => ({
      projectId, windowSessionId: 'window-a', operationId: 'roof', generation: 3, selectionRevision: 2,
      range, fromBlockId: 'minecraft:spruce_stairs', toBlockId: 'minecraft:dark_oak_stairs', ...values,
    });
    window.context = (request, values = {}) => ({
      projectId: request.projectId, windowSessionId: request.windowSessionId, generation: request.generation,
      selectionRevision: request.selectionRevision, selection: range, scene: new SceneHistory(), ...values,
    });
    window.submit = async (values) => {
      const input = request(values);
      try { return await store.commitAgentMaterial(context(input), input); }
      catch (error) { return { error: error.message }; }
    };
    window.submitBuild = async (value, selection, overrides = {}) => {
      const windowSessionId = 'construction-window';
      const operationId = await buildOperationsId(value, windowSessionId);
      const input = parseBuildOperationsRequest(value, { windowSessionId, operationId });
      try { return await store.commitAgentBuildOperations(context(input, { selection, ...overrides }), input); }
      catch (error) { return { error: error.message, code: error.code }; }
    };
    window.snapshot = async (id = projectId) => {
      const row = await store.loadProject(id);
      const history = SceneHistory.fromSnapshot(row.snapshot);
      return { generation: row.generation, blocks: history.blocks(), canRedo: history.canRedo, version: history.version };
    };
  }, packagesUrl);
}

async function verifyBuildOperations(page, other) {
  const id = 'reference-window';
  const referencePosition = { x: 0, y: 1, z: 1 };
  const reference = { ...referencePosition, state: 'minecraft:glass' };
  const selection = { min: { x: 3, y: 1, z: 1 }, max: { x: 5, y: 2, z: 1 } };
  const baseline = await page.evaluate(async ({ id, reference, selection }) => {
    const blocks = [reference];
    for (let x = selection.min.x; x <= selection.max.x; x++) {
      for (let y = selection.min.y; y <= selection.max.y; y++) blocks.push({ x, y, z: 1, state: 'minecraft:stone_bricks' });
    }
    const history = new SceneHistory(blocks);
    await store.createProject({ id, title: '开窗', size: { width: 8, height: 5, length: 3 },
      snapshot: history.exportSnapshot(), updated: Date.now() });
    return snapshot(id);
  }, { id, reference, selection });
  const args = { expectedProjectId: id, expectedRevision: baseline.generation, expectedContextRevision: 2, label: '在 B 墙开窗',
    operations: [{ type: 'fill', from: selection.min, to: selection.max, block: 'air' }] };
  const send = (target, value, overrides) => target.evaluate(
    ({ value, selection, overrides }) => submitBuild(value, selection, overrides), { value, selection, overrides });

  const mixed = { ...args, operations: [...args.operations, { type: 'set', from: referencePosition, block: 'air' }] };
  assert.equal((await send(page, mixed)).code, 'position_outside_selection');
  assert.deepEqual(await page.evaluate(snapshotId => snapshot(snapshotId), id), baseline);

  const alternate = { ...args, operations: [{ ...args.operations[0], block: 'minecraft:air' }] };
  const copies = await Promise.all([send(page, args), send(other, alternate)]);
  assert.deepEqual(copies.map(({ replayed }) => replayed).sort(), [false, true]);
  assert.deepEqual(copies[0].receipt, copies[1].receipt);
  const applied = copies[0].receipt;
  assert.equal(applied.changed, 6);
  assert.equal(applied.label, args.label);
  assert.equal(applied.generationAfter, baseline.generation + 1);
  assert.deepEqual(await page.evaluate(snapshotId => snapshot(snapshotId), id), {
    generation: applied.generationAfter, canRedo: false, version: 1, blocks: [reference],
  });

  const versioned = block => ({ ...args, expectedRevision: applied.generationAfter, label: '补窗框',
    operations: [{ type: 'set', from: selection.min, block }] });
  const competitors = await Promise.all([send(page, versioned('glass')), send(other, versioned('stone'))]);
  assert.equal(competitors.filter(attempt => attempt.receipt).length, 1);
  assert.match(competitors.find(attempt => attempt.error).error, /另一个窗口/);
  const after = await page.evaluate(snapshotId => snapshot(snapshotId), id);
  assert.equal(after.version, 2);
  assert.equal(after.generation, applied.generationAfter + 1);

  const afterUndo = await page.evaluate(async snapshotId => {
    const scene = await store.loadProjectScene(snapshotId);
    const patch = new SceneOverlay(scene.history).stageMove(0);
    await store.saveProjectPatch({ head: scene.head, projectScene: scene, patch, moveTitle: scene.history.titleAtVersion(scene.head.summary.title, patch.to.cursor), opId: crypto.randomUUID() });
    return snapshot(snapshotId);
  }, id);
  assert.deepEqual(afterUndo.blocks, baseline.blocks);
  assert.equal(afterUndo.canRedo, true);
  const replay = await send(other, alternate, { generation: afterUndo.generation, selectionRevision: 3, selection: null });
  assert.deepEqual(replay, { receipt: applied, replayed: true });
  assert.deepEqual(await page.evaluate(snapshotId => snapshot(snapshotId), id), afterUndo);
}

async function seedProject(page) {
  await page.evaluate(async () => {
    const second = { ...stair, x: 1 };
    const history = new SceneHistory([stair, second]);
    const size = { width: 2, height: 2, length: 2 };
    history.apply([{ ...stair, state: 'minecraft:stone' }]);
    history.undo();
    await store.createProject({ id: projectId, title: '屋顶', size, source: Uint8Array.of(1, 2, 3),
      snapshot: history.exportSnapshot(), updated: 120 });
    await store.saveAsset({ projectId, expectedGeneration: 1, title: '屋顶素材', size, blocks: [stair] });
    const head = await store.readProjectHead(projectId);
    await store.saveProjectPatch({ head, summary: { title: '已保存屋顶' }, opId: 'save-roof-title' });
  });
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  try {
    const browserContext = await browser.newContext();
    await browserContext.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Agent storage tests</title>' }));
    const page = await browserContext.newPage();
    const other = await browserContext.newPage();
    await initialize(page);
    await initialize(other);
    await seedProject(page);

    const reopened = await page.evaluate(async () => ({
      snapshot: await snapshot(), bytes: [...(await store.loadProject(projectId)).source],
      assets: (await store.listAssets(projectId)).map(({ title }) => title),
    }));
    assert.equal(reopened.snapshot.generation, 3);
    assert.equal(reopened.snapshot.canRedo, true);
    assert.deepEqual(reopened.bytes, [1, 2, 3]);
    assert.deepEqual(reopened.assets, ['屋顶素材']);

    const empty = await page.evaluate(async () => ({
      ...(await submit({ operationId: 'no-op', toBlockId: 'minecraft:spruce_stairs' })), current: await snapshot(),
    }));
    assert.equal(empty.replayed, false);
    assert.equal(empty.receipt.changed, 0);
    assert.equal(empty.receipt.generationBefore, 3);
    assert.equal(empty.receipt.generationAfter, 3);
    assert.deepEqual(empty.current, reopened.snapshot);

    const lateFailure = await page.evaluate(async () => {
      const originalAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name === 'agentReceipts') throw new DOMException('receipt write denied', 'QuotaExceededError');
        return originalAdd.apply(this, args);
      };
      let failure;
      try { failure = await submit({ operationId: 'late-failure' }); }
      finally { IDBObjectStore.prototype.add = originalAdd; }
      return { failure, receipt: await store.getAgentReceipt(projectId, 'window-a', 'late-failure'), current: await snapshot() };
    });
    assert.match(lateFailure.failure.error, /receipt write denied/);
    assert.equal(lateFailure.receipt, undefined);
    assert.deepEqual(lateFailure.current, reopened.snapshot);

    const attempts = await Promise.all([
      page.evaluate(() => submit({})),
      other.evaluate(() => submit({ windowSessionId: 'window-b', toBlockId: 'minecraft:oak_stairs' })),
    ]);
    const success = attempts.find((attempt) => attempt.receipt);
    assert.equal(attempts.filter((attempt) => attempt.receipt).length, 1);
    assert.match(attempts.find((attempt) => attempt.error).error, /另一个窗口/);
    assert.equal(success.receipt.changed, 2);
    assert.equal(success.receipt.generationBefore, 3);
    assert.equal(success.receipt.generationAfter, 4);
    assert.equal(success.receipt.diff.examples.changed[0].after.includes('[facing=north,half=top,shape=inner_right,waterlogged=true]'), true);
    const missingSession = success.receipt.windowSessionId === 'window-a' ? 'window-b' : 'window-a';
    assert.equal(await page.evaluate((session) => store.getAgentReceipt(projectId, session, 'roof'), missingSession), undefined);

    const undo = await page.evaluate(async () => {
      const scene = await store.loadProjectScene(projectId);
      const patch = new SceneOverlay(scene.history).stageMove(0);
      return (await store.saveProjectPatch({ head: scene.head, projectScene: scene, patch, moveTitle: scene.history.titleAtVersion(scene.head.summary.title, patch.to.cursor), opId: crypto.randomUUID() })).head.generation;
    });
    assert.equal(undo, 5);
    await initialize(other);
    const repeated = await other.evaluate(async (session) => {
      const toBlockId = session === 'window-a' ? 'minecraft:dark_oak_stairs' : 'minecraft:oak_stairs';
      const input = request({ windowSessionId: session, toBlockId });
      const reversed = Object.fromEntries(Object.entries(input).reverse());
      const live = context(input, { generation: 5, selectionRevision: 7, selection: null });
      const replay = await store.commitAgentMaterial(live, reversed);
      let wrongWindow;
      try { await store.commitAgentMaterial({ ...live, windowSessionId: 'unpaired-window' }, reversed); }
      catch (error) { wrongWindow = error.message; }
      const changed = await submit({ windowSessionId: session, toBlockId: 'minecraft:birch_stairs' });
      const noOpReplayed = await submit({ operationId: 'no-op', toBlockId: 'minecraft:spruce_stairs' });
      return { replay, wrongWindow, changed, noOpReplayed, current: await snapshot() };
    }, success.receipt.windowSessionId);
    assert.match(repeated.wrongWindow, /另一个窗口或工程/);
    assert.deepEqual(repeated.replay, { replayed: true, receipt: success.receipt });
    assert.match(repeated.wrongWindow, /另一个窗口或工程/);
    assert.match(repeated.changed.error, /操作 ID 已用于不同/);
    assert.deepEqual(repeated.noOpReplayed, { replayed: true, receipt: empty.receipt });
    assert.equal(repeated.current.generation, 5);
    assert.deepEqual(repeated.current.blocks, reopened.snapshot.blocks);
    assert.equal(repeated.current.canRedo, true);

    const duplicates = await Promise.all([
      page.evaluate(() => submit({ operationId: 'network-retry', generation: 5 })),
      other.evaluate(() => submit({ operationId: 'network-retry', generation: 5 })),
    ]);
    assert.deepEqual(duplicates.map(({ replayed }) => replayed).sort(), [false, true]);
    assert.deepEqual(duplicates[0].receipt, duplicates[1].receipt);
    assert.equal(duplicates[0].receipt.generationAfter, 6);

    await verifyBuildOperations(page, other);

    const cleanup = await page.evaluate(async () => {
      const saved = await store.loadProject(projectId);
      const bundle = await store.loadProjectBundle(projectId);
      const copy = await store.copyProject(saved);
      const copyReceipt = await store.getAgentReceipt(copy.id, 'window-a', 'network-retry');
      const own = await submit({ projectId: copy.id, operationId: 'copy-own-no-op', generation: 1 });
      await store.removeProject(projectId, saved.generation);
      return {
        bundleKeys: Object.keys(bundle), copyReceipt,
        removed: await store.getAgentReceipt(projectId, 'window-a', 'network-retry'),
        removedNoOp: await store.getAgentReceipt(projectId, 'window-a', 'no-op'),
        copyOwn: await store.getAgentReceipt(copy.id, 'window-a', 'copy-own-no-op'),
        own: own.receipt,
      };
    });
    assert.equal(cleanup.bundleKeys.some((key) => key.toLowerCase().includes('receipt')), false);
    assert.equal(cleanup.copyReceipt, undefined);
    assert.equal(cleanup.removed, undefined);
    assert.equal(cleanup.removedNoOp, undefined);
    assert.ok(cleanup.copyOwn);
    assert.deepEqual(cleanup.copyOwn, cleanup.own);
    console.log('current project reopen, atomic receipts, two-window CAS, empty-history preservation and receipt cleanup passed');
    console.log('six-cell construction, mixed-scope atomic rejection, concurrent retry and conflict, and replay after undo passed');
  } finally {
    await browser.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
