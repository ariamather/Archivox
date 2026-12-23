import type { StudioProjectLifecycle } from "./scope.ts";
import type { StudioProjectOperations } from "./operations.ts";

type Binding = Readonly<{ lifecycle: StudioProjectLifecycle; operations?: Promise<StudioProjectOperations> }>;
type OperationsFactory = (lifecycle: StudioProjectLifecycle) => Promise<StudioProjectOperations>;

let binding: Binding | undefined;

function checkLifecycle(lifecycle: StudioProjectLifecycle) {
  lifecycle.signal.throwIfAborted();
  lifecycle.verifyCurrent();
}

/** Bind the backend once for this lifetime, including while it is opening. */
export function initializeProjectStorage(lifecycle: StudioProjectLifecycle, factory: OperationsFactory): Promise<StudioProjectOperations> {
  checkLifecycle(lifecycle);
  if (binding?.operations && !binding.lifecycle.signal.aborted) {
    if (binding.lifecycle !== lifecycle) throw new Error("Studio project storage is already bound to this document.");
    return binding.operations;
  }

  const operations = factory(lifecycle).then(result => {
    checkLifecycle(lifecycle);
    return result;
  });
  const entry = { lifecycle, operations };
  binding = entry;
  void operations.catch(() => {
    // The document scope still reports its lifetime's abort reason after the backend fails to open.
    if (binding === entry) binding = lifecycle.document ? { lifecycle } : undefined;
  });
  return operations;
}

export function getProjectStorageLifecycle(): StudioProjectLifecycle | undefined {
  return binding?.lifecycle;
}

/** Library, session, Agent and side routes share this document's operations and principal. */
export async function getProjectStorageOperations(): Promise<StudioProjectOperations> {
  const entry = binding;
  if (entry) checkLifecycle(entry.lifecycle);
  if (!entry?.operations) throw new Error("Studio project storage has no document binding.");
  const result = await entry.operations;
  checkLifecycle(entry.lifecycle);
  return result;
}
