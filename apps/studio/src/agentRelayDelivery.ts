import { ScopedEditError } from "../../../packages/agent-tools/src/index.ts";
import { BuildEditError } from "../../../packages/agent-tools/src/build-edit.ts";
import { EditOperationError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import { ProjectConflictError, ProjectWriteUnconfirmedError } from "./projectWriteSet.ts";
import { WorkflowInputError } from "./workflowEndpoint.ts";

export function relayToolError(error: unknown) {
  if (error instanceof WorkflowInputError) return error.response();
  return { error: {
    code: error instanceof BuildEditError || error instanceof ScopedEditError || error instanceof EditOperationError
      ? error.code : projectWriteErrorCode(error),
    message: error instanceof Error ? error.message : "工作台工具执行失败。",
  } };
}

function projectWriteErrorCode(error: unknown) {
  if (error instanceof ProjectConflictError) return "project_conflict";
  if (error instanceof ProjectWriteUnconfirmedError) return "result_unknown";
  return "studio_tool_failed";
}

export type RetainDeliveryCheck = (check: () => Promise<void>) => void;

/** Dispatch checks the first delivery. Each later POST of this call must revalidate the retained result. */
export class RelayResultDelivery {
  private attempted = false;
  private check?: () => Promise<void>;
  private failure?: ReturnType<typeof relayToolError>;

  retain: RetainDeliveryCheck = check => { this.check = check; };

  async forPost(value: unknown) {
    if (this.failure) return this.failure;
    if (this.attempted) {
      try { await this.check?.(); }
      catch (error) { return this.failure = relayToolError(error); }
    }
    this.attempted = true;
    return value;
  }
}
