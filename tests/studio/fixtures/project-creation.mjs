export async function exerciseProjectCreation({ agentProjects, storage, library }) {
  const { runProjectTool } = agentProjects;
  const { createAgentProject, loadProjectScene, removeProject, setProjectArchived } = storage;
  const size = { width: 9, height: 9, length: 9 };
  const add = title => createAgentProject(title, size, () => {});
  const original = await add("Original");
  const third = await add("Third");
  const readScene = async id => {
    const { head, history } = await loadProjectScene(id);
    return { head, history };
  };
  const origin = await readScene(original);
  const other = await readScene(third);
  const args = (opId, name) => ({
    opId, name, expectedProjectId: original, expectedRevision: origin.head.generation, expectedContextRevision: 0,
  });
  function verify(condition, explanation) {
    if (!condition) throw new Error(explanation);
  }
  function createHost() {
    return {
      scene: origin, attempts: 0, contextRevision: 0,
      current() {
        return { projectId: this.scene.head.id, revision: this.scene.head.generation, contextRevision: this.contextRevision,
          projectScene: this.scene };
      },
      activeProject() { return this.scene; },
      async activate(id, verifyCurrent) {
        this.attempts++;
        const target = await readScene(id);
        this.beforeActivation?.();
        verifyCurrent();
        this.scene = target;
        return target;
      },
    };
  }
  const create = (host, input) => runProjectTool("project.create", input, host);

  const l = library.libraryStorage();
  const host = createHost();
  const request = args("retry-create", "  Keep me  ");
  host.beforeActivation = () => { throw new Error("injected activation failure"); };
  let lost = false;
  const tauri = window.__TAURI__;
  const commit = l.commitProject;
  // Lose one reply after the backend has returned from the committed transaction.
  if (tauri) {
    window.__TAURI__ = { ...tauri, core: { ...tauri.core, async invoke(command, input) {
      const result = await tauri.core.invoke(command, input);
      if (command === "library_commit" && input?.projectCreation?.opId === request.opId) {
        lost = true;
        throw new Error("lost native commit response");
      }
      return result;
    } } };
  } else {
    l.commitProject = async (encoded, key) => {
      const result = await commit(encoded, key);
      if (key?.opId === request.opId) {
        lost = true;
        throw new Error("lost IndexedDB commit response");
      }
      return result;
    };
  }
  let first;
  try {
    first = await create(host, request);
  } finally {
    if (tauri) window.__TAURI__ = tauri;
    else l.commitProject = commit;
  }
  verify(lost, "commit response was not lost");
  verify(first.status === "committed" && first.activation === "failed" && host.scene.head.id === original,
    "activation failure did not preserve the commit and original window");
  const saved = await library.libraryStorage().projectCreationReceipt(request.opId);
  verify(saved.receipt.projectId === first.targetId && saved.requestDigest.length === 64, "missing durable creation receipt");

  const reopened = createHost();
  const retry = await create(reopened, { ...request, name: "Keep me" });
  verify(retry.status === "active" && retry.switched && retry.targetId === first.targetId, "original context could not resume activation");
  const active = await create(reopened, request);
  verify(active.status === "active" && !active.switched && reopened.attempts === 1, "already active retry attempted to switch");
  reopened.scene = other;
  const elsewhere = await create(reopened, request);
  verify(elsewhere.status === "committed" && elsewhere.activation === "context_changed" && elsewhere.targetId === first.targetId
    && reopened.scene.head.id === third && reopened.attempts === 1, "retry moved the third-project window");

  let conflict;
  try { await create(reopened, { ...request, name: "Different title" }); }
  catch (error) { conflict = String(error); }
  verify(conflict?.includes("操作 ID"), "renamed request did not conflict");
  const savedTarget = await readScene(first.targetId);
  const archivedGeneration = await setProjectArchived(first.targetId, savedTarget.head.generation, true);
  verify((await create(reopened, request)).status === "archived", "retry failed to report the archived target");
  await removeProject(first.targetId, archivedGeneration);
  const deleted = await create(reopened, request);
  verify(deleted.status === "deleted" && deleted.targetId === first.targetId && reopened.scene.head.id === third,
    "retry failed to report the deleted target");

  const race = args("same-key", "One concurrent build");
  const [a, b] = await Promise.all([create(createHost(), race), create(createHost(), race)]);
  verify(a.status === "active" && b.status === "active" && a.targetId === b.targetId, "concurrent requests created different projects");
  const inFlight = createHost();
  inFlight.beforeActivation = () => { inFlight.scene = other; };
  const changed = await create(inFlight, args("activation-race", "Save during switch"));
  verify(changed.status === "committed" && changed.activation === "context_changed" && inFlight.scene.head.id === third,
    "in-flight activation replaced the third-project window");
  const projects = await storage.listProjects();
  verify(projects.length === 4 && projects.filter(project => project.title === race.name).length === 1
    && projects.every(project => project.id !== first.targetId), "create retried by adding an extra project");
  return { deleted: first.targetId, concurrent: a.targetId, detached: changed.targetId };
}
