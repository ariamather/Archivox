import type { AgentBuildBinding } from "./agent/useAgentScope.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import { sameUnitVersion } from "../../../packages/agent-tools/src/unit-binding.ts";

export class ReadPublicationChanged extends Error {}

export type Publication = ReturnType<AgentBuildBinding["acquireConfirmedRead"]>;
export type ReadPin = Publication & {
  verify(): void;
  verifyRow(row?: ExecutionRow, changed?: () => Error): void;
  beforeDelivery(check: () => Promise<void>): void;
};

export function publicationPin(acquire: () => Publication, beforeDelivery: ReadPin["beforeDelivery"]): ReadPin {
  const publication = acquire();
  const { model, resources, snapshot } = publication;
  function verifyPresentation(current: Publication) {
    if (!publication.isCurrentSession() || current.snapshot.pageScene !== snapshot.pageScene ||
        current.model.scopeKey !== model.scopeKey || current.scope.selectionRevision !== publication.scope.selectionRevision ||
        !sameUnitVersion(current.model.buildContext.unitScope, model.buildContext.unitScope)) {
      throw new ReadPublicationChanged("选区或工程已更改，请重新读取。");
    }
    if (current.resources.previews !== resources.previews || current.resources.catalog !== resources.catalog ||
        current.model.buildContext.blockCatalog !== model.buildContext.blockCatalog ||
        current.model.buildContext.templateDataVersion !== model.buildContext.templateDataVersion) {
      throw new ReadPublicationChanged("方块资源已改变，请重新读取。");
    }
  }
  function verifyRow(row?: ExecutionRow, changed = () => new Error("Workflow changed. Read the current workflow.")) {
    const current = acquire();
    const latest = current.snapshot;
    const expected = snapshot.workflow ?? row?.run;
    if (latest.head !== snapshot.head || latest.runRead &&
        (latest.workflow?.runVersion !== expected?.runVersion || latest.workflow?.runId !== expected?.runId)) throw changed();
    verifyPresentation(current);
  }
  return { ...publication, verify: () => verifyPresentation(acquire()), verifyRow, beforeDelivery };
}
