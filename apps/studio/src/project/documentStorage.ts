import { createProjectDocumentScope } from "../projectStore/scope.ts";
import { initializeProjectStorage } from "../projectStore/binding.ts";
import { openStudioProjectOperations } from "../projectStore/operations.ts";
import { openProjectLiveIdbConnection } from "../projectStore/idb.ts";
import { getNativeBridge } from "../nativeBridge.ts";

let documentHost: { document: Document; signal: AbortSignal; ready: ReturnType<typeof initializeProjectStorage> } | undefined;

function rootLifetime(root: HTMLElement) {
  const doc = root.ownerDocument;
  const view = doc.defaultView;
  const rootId = root.id;
  const bridge = getNativeBridge();
  const invoke = bridge?.invoke;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  function checkBinding() {
    if (!root.isConnected || doc.getElementById(rootId) !== root || view?.document !== doc ||
        getNativeBridge() !== bridge || bridge?.invoke !== invoke) {
      lifetime.abort(new DOMException("工作台文档或存储已切换。", "AbortError"));
    }
  }
  const observer = new MutationObserver(checkBinding);
  observer.observe(root, { attributes: true, attributeFilter: ["id"] });
  for (let ancestor = root.parentNode; ancestor; ancestor = ancestor.parentNode) observer.observe(ancestor, { childList: true });
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  view?.addEventListener("pagehide", event => {
    if (!event.persisted) lifetime.abort(new DOMException("工作台文档已关闭。", "AbortError"));
  }, { signal });
  // The bfcache keeps the physical document and its live drafts. Recheck the binding when it resumes.
  view?.addEventListener("pageshow", checkBinding, { signal });
  return { bridge, lifetime, verifyCurrent() { checkBinding(); signal.throwIfAborted(); } };
}

/** Called by the physical Studio entry before rendering any route. */
export function bindProjectDocumentStorage(root: HTMLElement) {
  const doc = root.ownerDocument;
  if (documentHost?.document === doc) throw new Error("工作台存储已绑定到此文档。");
  const { bridge, lifetime, verifyCurrent } = rootLifetime(root);
  const { signal } = lifetime;
  verifyCurrent();
  const database = bridge ? undefined : openProjectLiveIdbConnection();
  if (database) void database.then(connection => {
    const abort = () => lifetime.abort(connection.signal.reason);
    if (connection.signal.aborted) abort();
    else connection.signal.addEventListener("abort", abort, { once: true, signal });
  }, error => lifetime.abort(error));
  const scope = createProjectDocumentScope({ signal, verifyCurrent }, database);
  let ready;
  try {
    ready = initializeProjectStorage(scope, openStudioProjectOperations);
  } catch (error) {
    lifetime.abort(error);
    throw error;
  }
  documentHost = { document: doc, signal, ready };
  void ready.catch(error => lifetime.abort(error));
  return ready;
}

/** Keep the physical open error available to the startup view. */
export async function projectDocumentReady() {
  if (!documentHost) throw new Error("工作台存储未初始化。");
  const { ready, signal } = documentHost;
  await ready;
  signal.throwIfAborted();
}
