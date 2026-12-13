import type { CursorTarget } from "./projectCursorNavigation.ts";
import { readColdCursorMove } from "./projectIdbNavigation.ts";
import { readLegacyRunGuard } from "./projectIndexedRun.ts";
import { readGuardedReceiptIdb } from "./projectWorkflowStamp.ts";
import type { ActiveWorkflowState, ProjectCommitContext, ProjectHead } from "./projectPersistenceProtocol.ts";

type Lookup =
  | { kind: "cursor"; head: ProjectHead; target: CursorTarget }
  | { kind: "run"; id: string }
  | { kind: "receipt"; id: string; opId: string };

export type LookupResult<T extends Lookup> = T extends { kind: "cursor" } ? ProjectHead :
  T extends { kind: "run" } ? ActiveWorkflowState | undefined : ProjectCommitContext;
export type PersistenceLookup = <T extends Lookup>(query: T) => Promise<LookupResult<T>>;

export function readPersistenceLookup<T extends Lookup>(query: T): Promise<LookupResult<T>>;
export function readPersistenceLookup(query: Lookup) {
  switch (query.kind) {
    case "cursor": return readColdCursorMove(query.head, query.target);
    case "run": return readLegacyRunGuard(query.id);
    case "receipt": return readGuardedReceiptIdb(query.id, query.opId);
  }
}

export type LookupTask = { kind: "lookup"; query: Lookup };
