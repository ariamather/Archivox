import type { EditTarget } from "../../../../../packages/agent-tools/src/edit-transaction";
import type { AgentAuthority } from "../../agentOperations";
import { AgentProjectWriteUnknown } from "../../projectStore/agentWrites.ts";
import { checkProjectLiveScope } from "../../projectStore/scope.ts";
import { ProjectWriteSupersededError } from "../../projectWriteSet.ts";
import type { AgentBuildBinding } from "../useAgentScope";
import { readAgentSettlement } from "./settlement.ts";

export async function applyCandidate(build: AgentBuildBinding, authority: AgentAuthority, input: EditTarget) {
  const { handle } = build;
  const { commitEdit } = await import("../../agentEditCandidates");
  return commitEdit({ ...authority, verify: () => { authority.verify(); build.verify(); },
    read: () => ({ build: build.readBuild(true), selection: build.readEdit(true) }),
  }, input, async write => {
    const operation = handle.beginOperation("正在保存 Agent 改动", { saving: true });
    const owner = { signal: authority.signal ?? handle.signal, verifyCurrent: authority.verify };
    const delivery = { ...owner, verifyCurrent() { owner.verifyCurrent(); build.verify(); } };
    let saved = false;
    try {
      const committed = await write(operation.scope, handle.id, { signal: handle.writerSignal ?? handle.signal, verifyCurrent: build.verify });
      saved = true;
      const { change, receipt, superseded } = committed;
      if (superseded) operation.refreshAfterRelease();
      if (change) await operation.refresh(change, delivery);
      else if (!superseded && receipt.generationAfter > (handle.readProject()?.generation ?? 0)) {
        const evidence = await readAgentSettlement(authority, operation.scope, committed);
        if (evidence.superseded) throw new ProjectWriteSupersededError(null);
        const restored = await operation.restoreCommitted(evidence.receipt, owner);
        authority.beforeDelivery?.(async () => checkProjectLiveScope(restored));
        return committed;
      }
      await operation.awaitReadable(delivery);
      authority.beforeDelivery?.(async () => checkProjectLiveScope(delivery));
      return committed;
    } catch (error) {
      if (saved || error instanceof AgentProjectWriteUnknown || error instanceof ProjectWriteSupersededError) operation.refreshAfterRelease();
      throw error;
    } finally { operation.release(); }
  });
}
