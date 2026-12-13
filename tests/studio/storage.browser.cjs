// Start the Studio Vite dev server, then run node tests/studio/storage.browser.cjs.
// Set STUDIO_URL for another port, PLAYWRIGHT_PATH for a preinstalled runtime,
// and CHROME_PATH to use an existing Chrome executable.
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright');
const { viteFsUrl } = require('../support/test-host.mjs');

const url = new URL('/__storage-test__.html', process.env.STUDIO_URL || 'http://127.0.0.1:5173').href;
const packagesUrl = viteFsUrl(resolve(__dirname, '../../packages') + '/');

async function initialize(page) {
  await page.goto(url);
  await page.evaluate(async (path) => {
    const store = await import('/src/storage.ts');
    const { SceneHistory, SceneOverlay } = await import(path + 'core/src/index.ts');
    const { createSchematic, encodeSchematic } = await import(path + 'schematic/src/index.ts');
    const { encodeProjectFile, decodeProjectFile } = await import(path + 'project-file/src/index.ts');
    Object.assign(window, { store, SceneHistory, SceneOverlay, createSchematic, encodeSchematic, encodeProjectFile, decodeProjectFile });
  }, packagesUrl);
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true });
  const context = await browser.newContext();
  // A blank test surface isolates the production storage transactions from the UI.
  await context.route(url, (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Storage tests</title>' }));
  const page = await context.newPage();
  const another = await context.newPage();
  try {
    await initialize(page);
    const initial = await page.evaluate(async () => {
      const size = { width: 5, height: 3, length: 4 };
      const block = { x: 0, y: 0, z: 0, state: 'minecraft:stone' };
      const source = await encodeSchematic(createSchematic(size), [block]);
      window.original = source;
      const history = new SceneHistory([block]);
      history.apply([{...block, state: 'minecraft:oak_stairs[facing=east,half=top,shape=straight,waterlogged=false]'}]);
      history.undo();
      await store.createProject({ id: 'original-project', title: '初始工程', size, source, snapshot: history.exportSnapshot(), updated: 120 });
      const [loaded, own, bundle, summaries] = await Promise.all([
        store.loadProject('original-project'),
        store.listAssets('original-project'),
        store.loadProjectBundle('original-project', 1),
        store.listProjects(),
      ]);
      return {
        generation: loaded.generation, canRedo: SceneHistory.fromSnapshot(loaded.snapshot).canRedo,
        source: [...loaded.source], original: [...source], own,
        packageAssetCount: bundle.assets.length, summaries,
      };
    });
    assert.equal(initial.generation, 1);
    assert.equal(initial.canRedo, true);
    assert.deepEqual(initial.source, initial.original);
    assert.deepEqual(initial.own, []);
    assert.equal(initial.packageAssetCount, 0);
    assert.deepEqual(initial.summaries.map(({ id, generation, snapshot }) => ({ id, generation, snapshot })), [
      { id: 'original-project', generation: 1, snapshot: undefined },
    ]);
    console.log('IndexedDB creation preserved project, redo and source bytes');

    const created = await page.evaluate(async () => {
      const target = await store.loadProject('original-project');
      const id = 'second-project';
      await store.createProject({ ...target, id, title: '另一工程', source: undefined });
      const size = { width: 2, height: 2, length: 1 };
      const entity = Uint8Array.from([2, 11, 170, 255]);
      const v1 = await store.saveAsset({projectId:target.id, expectedGeneration:target.generation, title:'房屋', size, blocks:[{x:0,y:1,z:0,state:'minecraft:chest[facing=north,type=single,waterlogged=false]',entity}]});
      entity[0] = 99;
      const v2 = await store.saveAsset({projectId:target.id, expectedGeneration:v1.generation, title:'不会替换当前标题', assetId:v1.asset.id, expectedVersion:1, size, blocks:[{x:1,y:0,z:0,state:'minecraft:bricks'}]});
      const copy = await store.copyAssetVersion({sourceProjectId:target.id, sourceAssetId:v1.asset.id, version:1, targetProjectId:id});
      window.assetId = v1.asset.id;
      return { versions: v2.asset.versions.map(x => x.version), localIndependentId: copy.asset.id !== v1.asset.id,
        copyVersion: copy.asset.versions[0].version, sourceVersion: copy.asset.versions[0].source.version, sourceId: copy.asset.versions[0].source.projectId,
        bytes: [...copy.asset.versions[0].blocks[0].entity], title: v2.asset.title,
        originalGeneration: (await store.loadProject(target.id)).generation, newGeneration: copy.generation,
      };
    });
    assert.deepEqual(created, {versions:[1,2], localIndependentId:true, copyVersion:1, sourceVersion:1, sourceId:'original-project', bytes:[2,11,170,255], title:'房屋', originalGeneration:3, newGeneration:2});
    console.log('explicit copy of a prior asset version committed independent IDs and unchanged NBT');

    await initialize(another);
    const editing = (tab, state) => tab.evaluate(async (state) => {
      const scene = await store.loadProjectScene('original-project');
      const patch = new SceneOverlay(scene.history).stageEdit({ blocks: [{x:0,y:0,z:0,state}] });
      try { return (await store.saveProjectPatch({ head: scene.head, patch, opId: crypto.randomUUID() })).head.generation; }
      catch (error) { return error.message; }
    }, state);
    const competing = await Promise.all([editing(page,'minecraft:dirt'), editing(another,'minecraft:granite')]);
    assert.equal(competing.filter((x) => x === 4).length, 1);
    assert.match(competing.find((x) => typeof x === 'string'), /另一个窗口/);
    const transactional = await page.evaluate(async () => {
      const current = await store.loadProject('original-project');
      const bundle = await store.loadProjectBundle(current.id, 4);
      const encoded = encodeProjectFile(bundle);
      const before = (await store.listProjects()).length;
      const originalAdd = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        if (this.name === 'projectPayloads' && args[0]?.kind === 'asset') throw new DOMException('forced write fail', 'QuotaExceededError');
        return originalAdd.apply(this,args);
      };
      let error;
      try { await store.createProjectBundle(decodeProjectFile(encoded)); }
      catch (failure) { error = failure.message; }
      finally { IDBObjectStore.prototype.add = originalAdd; }
      const afterFailed = (await store.listProjects()).length;
      let invalidSourceError;
      try { await store.createProjectBundle({ ...decodeProjectFile(encoded), source: Uint8Array.of(1, 2, 3) }); }
      catch (failure) { invalidSourceError = failure.message; }
      const afterInvalidSource = (await store.listProjects()).length;
      const first = await store.createProjectBundle(decodeProjectFile(encoded));
      const second = await store.createProjectBundle(decodeProjectFile(encoded));
      const projectAssets = await store.listAssets(first.id);
      await store.removeProject(current.id, 4);
      const surviving = await store.listAssets('second-project');
      const sourceOwnAfterDelete = await store.listAssets(current.id);
      const sourceProjectAfterDelete = (await store.listProjects()).some(({id}) => id === current.id);
      return {
        oldId: current.id, origin: first.origin, importedIds: [first.id,second.id],
        originalAssetId: window.assetId, importedVersions: projectAssets.find(x => x.title === '房屋').versions.map(x => x.version),
        importedAssetIds: projectAssets.map(({id}) => id),
        sourceEqual: [...first.source].every((byte, index) => byte === original[index]) && first.source.length === original.length,
        error, invalidSourceError, before, afterFailed, afterInvalidSource, survivingEntity: [...surviving[0].versions[0].blocks[0].entity],
        sourceOwnAfterDelete, sourceProjectAfterDelete,
      };
    });
    assert.match(transactional.error, /forced write fail/);
    assert.ok(transactional.invalidSourceError);
    assert.equal(transactional.before, transactional.afterFailed);
    assert.equal(transactional.before, transactional.afterInvalidSource);
    assert.equal(new Set([transactional.oldId, ...transactional.importedIds]).size, 3);
    assert.deepEqual(transactional.origin, {projectId:'original-project',revision:4});
    assert.equal(transactional.sourceEqual, true);
    assert.deepEqual(transactional.importedVersions,[1,2]);
    assert.ok(!transactional.importedAssetIds.includes(transactional.originalAssetId));
    assert.deepEqual(transactional.survivingEntity,[2,11,170,255]);
    assert.deepEqual(transactional.sourceOwnAfterDelete,[]);
    assert.equal(transactional.sourceProjectAfterDelete,false);
    console.log('multi-window writes conflicted safely; bundle transport, atomic rollback and deletion independence passed');

    const recovery = await page.evaluate(async () => {
      const saved = await store.loadProject('second-project');
      const draft = { ...saved, snapshot: new SceneHistory([{ x: 1, y: 0, z: 0, state: 'minecraft:granite' }]).exportSnapshot() };
      const archiveGeneration = await store.setProjectArchived(saved.id, saved.generation, true);
      let conflict;
      try { await store.copyProject(saved); }
      catch (error) { conflict = error.message; }
      const copy = await store.copyProject(draft, { draft: true });
      const original = await store.loadProject(saved.id);
      const copiedAssets = await store.listAssets(copy.id);
      return {
        archiveGeneration, archived: original.archived, distinct: original.id !== copy.id,
        conflict, draftState: SceneHistory.fromSnapshot(copy.snapshot).blocks()[0].state,
        originalState: SceneHistory.fromSnapshot(original.snapshot).blocks()[0].state,
        copiedAssetCount: copiedAssets.length,
      };
    });
    assert.equal(recovery.archiveGeneration, 3);
    assert.equal(recovery.archived, true);
    assert.equal(recovery.distinct, true);
    assert.match(recovery.conflict, /另一个窗口/);
    assert.equal(recovery.draftState, 'minecraft:granite');
    assert.equal(recovery.originalState, 'minecraft:stone');
    assert.equal(recovery.copiedAssetCount, 1);
    console.log('project archive, stale clone rejection and explicit draft recovery passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
