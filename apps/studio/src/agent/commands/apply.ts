import type { EditTarget } from "../../../../../packages/agent-tools/src/edit-transaction";
import type { AgentAuthority } from "../../agentOperations";
import type { AgentBuildBinding } from "../useAgentScope";


export async function applyCandidate(build: AgentBuildBinding, authority: AgentAuthority, input: EditTarget) {
  const { handle } = build;
  const { commitEdit } = await import("../../agentEditCandidates");
  return commitEdit({ ...authority, verify: () => { authority.verify(); build.verify(); },
    read: () => ({ build: build.readBuild(true), selection: build.readEdit(true) }),
  }, input, async (write, prepared) => {
    const operation = handle.beginOperation("正在保存 Agent 改动", { saving: true });
    try {
      const committed = await write(operation.verify);
      const { change, receipt } = committed;
      if (change && prepared?.programState) operation.adoptProgram(change, prepared.programState);
      if (receipt.generationAfter > (handle.readProject()?.generation ?? 0)) await operation.refresh(change);
      await handle.awaitSettled();
      operation.verify();
      return committed;
    } finally { operation.release(); }
  });
}
