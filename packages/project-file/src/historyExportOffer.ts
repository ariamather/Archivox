import { ProjectArchiveBudgetError } from "./archive.ts";
import { ProjectHistoryBudgetError, type ProjectHistoryBudgetItem } from "./historyExport.ts";

/** Preserve the codec diagnostic and distinguish a bad retained timeline from other file errors. */
class ProjectHistoryValidationError extends TypeError {}

export function validateExportHistory<T>(normalize: () => T) {
  try { return normalize(); }
  catch (cause) {
    if (!(cause instanceof TypeError || cause instanceof RangeError)) throw cause;
    throw new ProjectHistoryValidationError(cause.message, { cause });
  }
}

export type HistoryExportIssue = {
  kind: "history-export-issue";
  mode: "full" | "current";
  exceeded: ProjectHistoryBudgetItem[];
  historyError?: string;
};

function canFlattenFailure(error: unknown): error is Error {
  return [ProjectHistoryValidationError, ProjectArchiveBudgetError].some(type => error instanceof type);
}

/** Only a verified current snapshot of a stored generation qualifies for legacy recovery. */
export function historyExportIssue(error: unknown, currentFits?: () => boolean): HistoryExportIssue | undefined {
  if (error instanceof ProjectHistoryBudgetError) {
    return { kind: "history-export-issue", mode: error.mode, exceeded: error.exceeded };
  }
  if (canFlattenFailure(error) && currentFits?.()) {
    return { kind: "history-export-issue", mode: "full", exceeded: [], historyError: error.message };
  }
}
