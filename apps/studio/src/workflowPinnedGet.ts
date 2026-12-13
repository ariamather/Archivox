import { ReadPublicationChanged, publicationPin, type Publication, type ReadPin } from "./confirmedReadPin.ts";
import type { WorkflowCaller } from "./workflowEndpoint.ts";

async function executePinnedGet(pin: ReadPin, args: Record<string, unknown>,
  caller: WorkflowCaller, signal?: AbortSignal) {
  const { executeWorkflowTool } = await import("./workflowService.ts");
  const unsupported = () => { throw new Error("A workflow read cannot change the project."); };
  const host = { pin, read: () => pin.model.buildContext, verify: pin.verify,
    previews: () => pin.resources.previews, refresh: unsupported, render: unsupported };
  pin.verify();
  return executeWorkflowTool(host, "workflow.get", args, caller, signal);
}

export async function readPublishedWorkflow(acquire: () => Publication, bound: ReadPin | undefined, args: Record<string, unknown>,
  caller: WorkflowCaller, signal?: AbortSignal) {
  const checks: (() => Promise<void>)[] = [];
  const pin = bound ?? publicationPin(acquire, check => checks.push(check));
  try {
    const result = await executePinnedGet(pin, args, caller, signal);
    await Promise.all(checks.map(check => check()));
    signal?.throwIfAborted();
    pin.verify();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    if (caller !== "user" || !args.assessment || !(error instanceof ReadPublicationChanged) || !pin.isCurrentSession()) throw error;
    const { projectId, revision, contextRevision } = pin.model.buildContext;
    return { status: "stale", projectId, revision, contextRevision };
  }
}
