import { asHex } from "../../core/src/workflowEvidenceId.ts";

const encoder = new TextEncoder();

export async function digestWorkflowJson(value: unknown): Promise<string> {
  const bytes = encoder.encode(JSON.stringify(value));
  return asHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** Keep each hash bounded while preserving the original row order and chunk boundaries. */
export async function digestWorkflowRows<T>(rows: readonly T[], chunkSize: number, check: () => void,
  project?: (row: T) => unknown): Promise<string[]> {
  const hashes: string[] = [];
  for (let i = 0; i < rows.length; i += chunkSize) {
    check();
    const chunk = rows.slice(i, i + chunkSize);
    hashes.push(await digestWorkflowJson(project ? chunk.map(project) : chunk));
  }
  return hashes;
}
