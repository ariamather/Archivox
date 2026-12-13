export interface EditGuards {
  projectId: string;
  revision: number;
  contextRevision: number;
  selectionRevision?: number;
}

export interface EditTarget {
  opId: string;
  previewId: string;
}

export function readOpId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) {
    throw editError("invalid_op_id", "Supply an opId of 1–128 ASCII letters, digits, dots, underscores, colons or hyphens.");
  }
  return value;
}

export class EditOperationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export function editError(code: string, message: string) {
  return new EditOperationError(code, message);
}

export function checkEditGuards(guards: EditGuards, current: EditGuards, needsSelection = false) {
  if (guards.projectId !== current.projectId || guards.revision !== current.revision ||
      guards.contextRevision !== current.contextRevision ||
      (guards.selectionRevision !== undefined || needsSelection) && guards.selectionRevision !== current.selectionRevision) {
    throw editError("stale_guards", "Read the current scene, context and selection before preparing a new edit.");
  }
}

export type EditReceipt = {
  opId: string;
  action?: string;
  scope?: "durable" | "session";
  status: "staged" | "committed" | "discarded" | "declined" | "unknown" | "expired";
  projectId: string;
  before?: number;
  after?: number;
  changed?: number;
  resultRef?: string;
  replayed: boolean;
};
