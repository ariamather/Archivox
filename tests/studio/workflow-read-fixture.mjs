// Loaded by Vite inside the workflow service browser. The writer and reader use the same real IDB.
export async function readFixture(session, projectScene, build, selection) {
  const { ConfirmedReadPublication } = await import("/src/project/confirmedRead.ts");
  const { pinnedBuildSnapshot, confirmedScope } = await import("/src/agent/confirmedPresentation.ts");
  const { sessionCandidateRead } = await import("/src/workflowCandidateRead.ts");
  const { head, history } = projectScene;
  const handle = { id: session, signal: new AbortController().signal };
  const publication = new ConfirmedReadPublication(session, head, history, undefined, () => true, () => "idle");
  const resources = { catalog: null, previews: new Map(), baseReady: false };
  const { blocks, ...fields } = build;
  let model, scope;
  const presentScope = (write = build) => {
    const { snapshot } = publication.acquireConfirmedRead();
    const buildContext = pinnedBuildSnapshot(fields, snapshot, { contextRevision: write.contextRevision,
      writeMask: write.writeMask, writeRange: write.writeRange }, { agentRange: selection }, 1);
    model = { buildContext, selectionKey: "selection", scopeKey: [head.generation, write.contextRevision, "selection"].join(":") };
    scope = confirmedScope(buildContext, session);
  };
  presentScope();
  function acquireConfirmedRead() {
    const lease = publication.acquireConfirmedRead();
    return { ...lease, model, scope, resources: { ...resources }, view: { filter: {} }, candidates: sessionCandidateRead(handle),
      project: { id: head.id, title: head.summary.title, generation: head.generation, size: head.summary.size } };
  }
  return { acquireConfirmedRead, presentScope, publication, handle, resources };
}

export async function installReader() {
  const { loadProjectScene } = await import("/src/storage.ts");

  const { relayDispatch } = await import("/src/agent/router/dispatch.ts");
  const { prepareAgentScene } = await import("/src/agent/commands/project.ts");
  const { saveStudioFile } = await import("/src/projectFiles.ts");
  const { readPublishedWorkflow } = await import("/src/workflowPinnedGet.ts");
  const counters = { runs: 0, keys: 0, arrays: 0, saves: 0, histories: 0 };
  const { libraryStorage } = await import("/src/libraryStorage.ts");
  const storage = libraryStorage(), projectHistory = storage.projectHistory;
  storage.projectHistory = (...args) => { counters.histories++; return projectHistory(...args); };
  const get = IDBObjectStore.prototype.get, key = IDBIndex.prototype.openKeyCursor;
  const blocks = SceneHistory.prototype.blocks;
  IDBObjectStore.prototype.get = function(...args) {
    if (this.name === "workflowRuns") counters.runs++;
    return get.apply(this, args);
  };
  IDBIndex.prototype.openKeyCursor = function(...args) {
    if (this.objectStore.name === "workflowRuns") counters.keys++;
    return key.apply(this, args);
  };
  SceneHistory.prototype.blocks = function(...args) {
    counters.arrays++;
    return blocks.apply(this, args);
  };
  const session = "workflow-reader", owner = "reader-connection";
  const relay = { id: owner, controller: new AbortController(), binding: { session, projectId: undefined } };
  let fixture, workspace, boardRead;
  const gates = {};
  const previews = { staged: { current: undefined }, show() {}, discard() { this.staged.current = undefined; } };
  const host = { readLatest: () => workspace, mounted: () => true, readRelay: () => relay, providerOwner: "board" };
  async function pause(name) {
    if (!gates[name]) return;
    gates[name].entered.resolve();
    await gates[name].release.promise;
  }
  async function open(representBoard = false) {
    const build = read();
    relay.binding.projectId = build.projectId;
    const projectScene = await loadProjectScene(build.projectId);
    fixture = await readFixture(session, projectScene, build, build.projectBounds);
    if (representBoard) fixture.publication.present(true, boardRead);
    const acquire = fixture.acquireConfirmedRead;
    const tools = { acquireConfirmedRead: acquire, read: () => ({ ...acquire().scope, projectScene }), readyRender: async () => {},
      decorateInboxResult: async (_session, _name, result) => { await pause("decoration"); return result; },
      prepareScene: (_session, args, guard, candidate) => prepareAgentScene({ handle: fixture.handle }, {
        async saveExport(_project, kind, title, bytes) {
          await pause("save");
          const saved = await saveStudioFile(kind, title, bytes);
          if (saved) counters.saves++;
          return saved;
        },
      }, args, guard, () => {
        const scene = candidate();
        const base = guard.pin.snapshot.pageRoot;
        window.reader.lastRenderShared = [...base.pageKeys()].filter(k => base.page(k) === scene.scene.pageRoot.page(k)).length;
        return scene;
      }),
    };
    workspace = { session, get model() { return acquire().model; }, tools,
      runWorkflowTool: (_name, args, caller, signal, _owner, _mutation, _window, pin) => readPublishedWorkflow(acquire, pin, args, caller, signal) };
  }
  const dispatch = relayDispatch(host, { previews }, relay);
  const send = (name, args) => dispatch(name, args, fixture.handle.signal);
  const target = candidateId => candidateId === undefined
    ? { revision: fixture.acquireConfirmedRead().snapshot.head.generation } : { candidateId };
  async function publish() {
    const acquired = fixture.acquireConfirmedRead();
    const read = await acquired.candidates.refresh(acquired.snapshot.projectId);
    boardRead = read;
    fixture.publication.publishWorkflow(read);
    return read.row?.run;
  }
  await open();
  window.reader = { send, publish, open, counters, dispatch,
    get binding() { return fixture.acquireConfirmedRead().snapshot; },
    scope: value => fixture.presentScope(value),
    changeResources() { fixture.resources.previews = new Map(); },
    hold(name) { gates[name] = { entered: Promise.withResolvers(), release: Promise.withResolvers() }; },
    entered: name => gates[name].entered.promise,
    release(name) { gates[name].release.resolve(); delete gates[name]; },
    get: args => send("domain_call", { domain: "workflow", action: "get", args }),
    inspect: (id, extra) => send("scene_inspect", { ...target(id), ...extra }),
    render: (id, extra) => send("scene_render", { source: "scene", ...target(id),
      view: { width: 640, height: 360 }, ...extra }),
  };
}
