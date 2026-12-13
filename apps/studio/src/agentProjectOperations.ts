import { EditOperationError, editError, type EditGuards } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { creationState, runProjectTool, type ProjectHost, type ProjectTool } from "./agentProjects.ts";
import { recoverProjectOperation, runAgentOperation, runSessionAgentAction, type AgentAuthority } from "./agentOperations.ts";

export type KeyedProjectTool = Exclude<ProjectTool, "project.list" | "history.list" | "project.export" | "scene_viewport">;

async function runDurableProjectTool(name: KeyedProjectTool, args: Record<string, unknown>, host: ProjectHost,
  operation: NonNullable<Parameters<typeof runProjectTool>[3]>) {
  const { authority, request, guards } = operation;
  if (guards.projectId !== authority.projectId) throw editError("owner_mismatch", "This authorization is bound to another project.");
  if (name !== "project.resize" && host.current().finished) throw editError("collaboration_finished", "Wait for a new user request.");
  try {
    return { result: await runProjectTool(name, args, host, operation) };
  } catch (error) {
    if (name === "project.resize" && error instanceof EditOperationError &&
        ["stale_guards", "op_id_conflict", "result_unknown"].includes(error.code)) {
      const recovered = await recoverProjectOperation(authority, request, name);
      if (recovered) return recovered;
    }
    throw error;
  }
}

export async function runKeyedProjectTool(name: KeyedProjectTool, input: Record<string, unknown> & { opId: string; guards: EditGuards },
  host: ProjectHost, authority: AgentAuthority) {
  const snapshot = structuredClone(input);
  const { opId, guards, ...payload } = snapshot;
  const args = { ...payload, expectedProjectId: guards.projectId, expectedRevision: guards.revision,
    expectedContextRevision: guards.contextRevision };
  const call = { opId, action: name, args: snapshot };
  if (name === "project.select") return runSessionAgentAction(authority, call, "session", () => runProjectTool(name, args, host));
  return runAgentOperation(authority, call, async request => {
    const attempt = await runDurableProjectTool(name, args, host, { authority, request, guards });
    if ("receipt" in attempt) return attempt;
    const { result } = attempt;
    const status = result && typeof result === "object" && "deleted" in result && result.deleted === false ? "declined" : "committed";
    return { result, receipt: { ...request.receipt, status, scope: status === "declined" ? "session" : "durable" } };
  }, saved => name === "project.create" ? creationState(host, saved.receipt.resultRef!) : saved.result);
}
