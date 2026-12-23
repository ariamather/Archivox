import { editError, type EditReceipt } from "../../../../packages/agent-tools/src/edit-transaction.ts";
import { canonicalJsonBytes, sha256Hex } from "../../../../packages/project-file/src/v6Records.ts";
import type { ProjectLiveScope } from "./scope.ts";
import { isCounter, isIdentifier, type Commit, type Expected } from "./records.ts";

export type SiteUnitAction = "site.focus_unit" | "site.unfocus_unit";

export function isSiteUnitAction(action?: string): action is SiteUnitAction {
  return action === "site.focus_unit" || action === "site.unfocus_unit";
}

export function isUnitId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

export type UnitReceipt = EditReceipt & { siteId: string; unitId: string; siteRev: number };

export type UnitReservation = Readonly<{
  siteId: string;
  unitId: string;
  siteRev: number;
  unitRevision: number;
  contractHash: string;
  targetId: string;
  importOpId?: string;
  updated?: number;
  mode: "full" | "current";
  originalManifestHash: string;
  originalRoot: string;
  originProjectId: string;
  originRevision: number;
  sourceExpected: Expected;
  sourceWorkflow: Commit["guard"];
  reusedExpected?: Expected;
  reusedWorkflow?: Commit["guard"];
  siteRoot: string;
}>;

export type SiteUnitGrant = Readonly<{
  action: SiteUnitAction;
  owner: string;
  opId: string;
  digest: string;
  eventId?: string;
  source: string;
  reservation: UnitReservation;
}>;

export type SiteUnitStage = SiteUnitGrant & (
  | { phase: "register" | "import" | "resume" }
  | { phase: "checkout"; target: Expected; targetWorkflow: Commit["guard"]; manifestHash?: string }
  | { phase: "settle"; target: Expected; targetWorkflow: Commit["guard"]; siteRoot: string; siteRev: number; contextRevision: number; editorScope?: string }
);

export type SiteUnitWrite = SiteUnitStage & { verifyCurrent: ProjectLiveScope["verifyCurrent"] };

export type UnitIndex = { sourceProjectId: string; storageOpId: string; digest: string };

export function siteUnitKey(owner: string, opId: string) {
  return "unit/" + sha256Hex(canonicalJsonBytes([owner, opId]));
}

export function unitEvidenceError(): never {
  throw editError("result_unknown", "The Unit operation evidence is incomplete. Check the saved projects and Site before requesting another transition.");
}

export function checkedUnitReceipt(value: EditReceipt, status: "unknown" | "committed"): UnitReceipt {
  const row = value as UnitReceipt;
  if (!isSiteUnitAction(row.action) || row.scope !== "durable" || row.status !== status || !isIdentifier(row.siteId) ||
      !isUnitId(row.unitId) || !isCounter(row.siteRev) || !isIdentifier(row.resultRef) ||
      !isCounter(row.before) || row.before !== row.after || row.changed !== 0) unitEvidenceError();
  return row;
}

export function publicUnitReceipt(row: UnitReceipt, replayed: boolean): EditReceipt {
  const { opId, action, scope, status, projectId, before, after, changed, resultRef } = row;
  return { opId, action, scope, status, projectId, before, after, changed, resultRef, replayed };
}

export function wireSiteUnit(proof: SiteUnitWrite): SiteUnitStage {
  const { verifyCurrent, ...wire } = proof;
  verifyCurrent();
  return wire;
}
