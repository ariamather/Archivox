import { profiles } from "../../relay/catalog.mjs";
import { isNonBlankText, isWorkflowObject as providerRecord } from "../../../packages/core/src/workflowGeometry.ts";

// Fixed guidance only. Malformed arguments, identifiers and credentials never enter a retry transcript.
const guidance = {
  json: "Send valid JSON for the function arguments.",
  batch: "Send one mutation alone, or a batch of permitted independent reads.",
  schema: "Check the advertised tool schema, required fields, types, enum values and bounds.",
  protocol: "Use an advertised function with valid JSON arguments. Send a mutation alone.",
};

export class ToolProtocolError extends Error {
  readonly code: keyof typeof guidance;
  constructor(code: keyof typeof guidance, fieldPath?: string) {
    super(fieldPath ? guidance[code] + " Check " + fieldPath.slice(0, 120) + "." : guidance[code]);
    this.code = code;
  }
}

export { providerRecord };

/** Both tool surfaces receive the same Chat Completions envelope. Their callers retain their own tool and read budgets. */
export function readProviderTurn(reply: unknown, parallel: number, invalid: () => Error) {
  if (!providerRecord(reply) || !Array.isArray(reply.choices) || reply.choices.length !== 1) throw invalid();
  const [choice] = reply.choices;
  if (!providerRecord(choice) || !providerRecord(choice.message) || choice.finish_reason === "length" || choice.finish_reason === "content_filter") throw invalid();
  const { tool_calls: calls, refusal, content } = choice.message;
  if (calls == null || Array.isArray(calls) && calls.length === 0) {
    const text = isNonBlankText(refusal) ? refusal : content;
    if (!isNonBlankText(text, 6000)) throw invalid();
    return { message: text.trim() };
  }
  if (!Array.isArray(calls) || calls.length > parallel) throw new ToolProtocolError("batch");
  return { calls: calls as unknown[] };
}

export function readProviderCall(value: unknown, invalid: () => Error) {
  if (!providerRecord(value) || value.type !== "function" || !providerRecord(value.function)) throw invalid();
  const { name, arguments: raw } = value.function;
  if (typeof name !== "string" || typeof raw !== "string") throw invalid();
  return { id: value.id, name, raw };
}

export function readProviderArguments(input: string, sensitive: (args: unknown) => boolean, invalid: () => Error) {
  let args: unknown;
  try { args = JSON.parse(input); } catch { throw new ToolProtocolError("json"); }
  if (sensitive(args)) throw invalid();
  if (!providerRecord(args)) throw new ToolProtocolError("schema");
  return args;
}

export function canonicalCall(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } };
}

export function registerCallId(id: unknown, batch: Set<string>, seen: Set<string>, sensitive: (id: string) => boolean, invalid: () => Error) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,192}$/u.test(id) || batch.has(id) || seen.has(id) || sensitive(id)) throw invalid();
  batch.add(id);
  return id;
}

export class ModelCorrections {
  private remaining = profiles.general.corrections;

  consume(failure: () => Error) {
    if (!this.remaining) throw failure();
    this.remaining--;
  }

  async request<T>(attempt: (feedback?: string) => Promise<T>, failure: () => Error): Promise<T> {
    let feedback: string | undefined;
    for (;;) {
      try { return await attempt(feedback); }
      catch (error) {
        if (!(error instanceof ToolProtocolError)) throw error;
        this.consume(failure);
        feedback = JSON.stringify({ error: { code: error.code, message: error.message } });
      }
    }
  }
}

// The native bridge reconstructs the user message from task and rejects standalone transcript messages.
export function correctedNativeTask(task: string, feedback?: string) {
  if (!feedback) return task;
  const corrected = task + "\n" + feedback;
  return corrected.length <= 4000 ? corrected : task;
}
