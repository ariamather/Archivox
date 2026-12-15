import type { EditHost } from "../../agentEditCandidates.ts";
import type { AgentAuthority } from "../../agentOperations.ts";
import { withBuildContext } from "../../buildContext.ts";
import { context, matchesBuild } from "./scope.ts";
import type { ToolCall } from "./types.ts";

export function agentAuthority(call: ToolCall, projectId: string): AgentAuthority {
  return {
    projectId, owner: call.owner, windowId: call.operationWindowId, mountId: call.connection?.mountId,
    caller: call.local ? "provider" : "mcp",
    verify() {
      if (call.verify().model.buildContext.projectId !== projectId) throw new Error("工程已切换，请重新连接。");
    },
  };
}

export function editHost(call: ToolCall, projectId: string): EditHost {
  return {
    ...agentAuthority(call, projectId),
    read() {
      const selection = context(call);
      const build = call.verify().model.buildContext;
      if (!matchesBuild(build, selection)) throw new Error("工程正在更新，请重新读取。");
      return { build: withBuildContext(build, { projectScene: selection.projectScene }), selection };
    },
  };
}
