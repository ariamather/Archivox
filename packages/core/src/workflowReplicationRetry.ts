import { choice, integer, invalid, label, optionalFields, uniqueBy } from "./workflowGeometry.ts";
import { entries, readId, readObserved, readRoute, record, replicationCheckLimit } from "./workflowReplicationValidation.ts";
import type { ReplicationCheckResult, ReplicationRepairRoute, ReplicationRetryIssue as RetryIssue,
  ReplicationRetryLedger, ReplicationRetryProgress } from "./workflowReplicationTypes.ts";

export type { ReplicationRetryLedger } from "./workflowReplicationTypes.ts";

type AutomaticRoute = Extract<ReplicationRepairRoute, { kind: "Layout" | "Build" }>;

type RetryDecision =
  | { kind: "retry"; checkId: string; route: AutomaticRoute; automaticRound: number }
  | { kind: "escalate"; checkId: string; route: Exclude<ReplicationRepairRoute, { kind: "none" }>;
      reason: "unchanged_issue" | "retry_limit" | "unresolved_route" };

const retryLimit = 2;
const scopeLimit = 64;
const routes = ["Layout", "Build"] as const;
const escalations = ["unchanged_issue", "retry_limit"] as const;
const keyFor = ({ route, checkId }: Pick<RetryIssue, "route" | "checkId">) => JSON.stringify([route, checkId]);

export function advanceReplicationRetryProgress(prior: ReplicationRetryProgress | undefined, fingerprint: string): ReplicationRetryProgress {
  const automaticRounds = prior?.automaticRounds ?? 0;
  const escalated = prior?.escalated ?? (prior?.lastFingerprint === fingerprint ? "unchanged_issue" :
    automaticRounds >= retryLimit ? "retry_limit" : undefined);
  return { automaticRounds: automaticRounds + Number(!escalated), lastFingerprint: fingerprint, ...(escalated && { escalated }) };
}

export function validateReplicationRetryLedger(input: unknown): ReplicationRetryLedger {
  const value = record(input, "ledger", ["version", "scopes"]);
  integer(value.version, "ledger.version", 1, 1);
  const scopes = entries(value.scopes, "ledger.scopes", scopeLimit, (input, path) => {
    const value = record(input, path, ["scopeId", "sequence", "issues"]);
    const issues = entries(value.issues, `${path}.issues`, replicationCheckLimit * routes.length, (input, path): RetryIssue => {
      const value = record(input, path, ["checkId", "route", "automaticRounds", "lastFingerprint", "escalated"]);
      return { checkId: readId(value.checkId, `${path}.checkId`), route: choice(value.route, `${path}.route`, routes),
        automaticRounds: integer(value.automaticRounds, `${path}.automaticRounds`, 0, retryLimit),
        ...optionalFields(value, path, {
          lastFingerprint: (value, at) => label(value, at, 1024), escalated: (value, at) => choice(value, at, escalations),
        }) };
    });
    uniqueBy(issues, keyFor, `${path}.issues`);
    return { scopeId: readId(value.scopeId, `${path}.scopeId`), sequence: integer(value.sequence, `${path}.sequence`), issues };
  });
  uniqueBy(scopes, scope => scope.scopeId, "ledger.scopes");
  return { version: 1, scopes };
}

/**
 * Supply the server-derived results selected for automatic repair and a monotonically increasing
 * observation sequence per scope. Store the new ledger and apply the decisions in one transaction.
 */
export function advanceReplicationRetryLedger(
  prior: unknown, scopeInput: string, sequenceInput: number, results: readonly ReplicationCheckResult[],
): { ledger: ReplicationRetryLedger; decisions: RetryDecision[] } {
  const scopeId = readId(scopeInput, "scopeId"), sequence = integer(sequenceInput, "sequence");
  const ledger = validateReplicationRetryLedger(prior);
  let scope = ledger.scopes.find(scope => scope.scopeId === scopeId);
  if (scope && sequence < scope.sequence) invalid("sequence", "stale retry observation");
  if (scope?.sequence === sequence) return { ledger, decisions: [] };
  if (!scope) {
    if (ledger.scopes.length >= scopeLimit) invalid("ledger.scopes", "retry scope limit exceeded");
    scope = { scopeId, sequence, issues: [] };
    ledger.scopes.push(scope);
  }
  scope.sequence = sequence;
  const normalized = entries(results, "results", replicationCheckLimit, (input, path) => {
    const value = record(input, path, ["checkId", "priority", "budget", "expected", "observed", "verdict", "route", "disposition",
      "waiverId", "refBox", "candBox", "candBoxSource"]);
    return { checkId: readId(value.checkId, `${path}.checkId`), route: readRoute(value.route, `${path}.route`),
      observed: readObserved(value.observed, `${path}.observed`), verdict: choice(value.verdict, `${path}.verdict`, ["pass", "fail", "unknown"]),
      disposition: choice(value.disposition, `${path}.disposition`, ["checked", "omitted", "waived"]) };
  });
  uniqueBy(normalized, result => result.checkId, "results");

  const issues = new Map(scope.issues.map(issue => [keyFor(issue), issue]));
  const active = new Set<string>();
  const decisions: RetryDecision[] = [];
  for (const { checkId, route, disposition, verdict, observed } of normalized) {
    if (verdict === "pass" || disposition !== "checked") continue;
    if (route.kind === "none" || route.kind === "Human") {
      decisions.push({ kind: "escalate", checkId, route: { kind: "Human" }, reason: "unresolved_route" });
      continue;
    }
    const key = keyFor({ checkId, route: route.kind });
    active.add(key);
    const fingerprint = JSON.stringify([checkId, verdict, observed]);
    const issue: RetryIssue = { checkId, route: route.kind, ...advanceReplicationRetryProgress(issues.get(key), fingerprint) };
    if (issue.escalated) decisions.push({ kind: "escalate", checkId, route, reason: issue.escalated });
    else decisions.push({ kind: "retry", checkId, route, automaticRound: issue.automaticRounds });
    issues.set(key, issue);
  }
  if (issues.size > replicationCheckLimit * routes.length) invalid("ledger.issues", "retry issue limit exceeded");
  scope.issues = [...issues].map(([key, issue]) => {
    if (!active.has(key)) delete issue.lastFingerprint;
    return issue;
  });
  return { ledger, decisions };
}

/** Use from a human review action when explicitly reopening this issue for automatic repair. */
export function reopenReplicationRetryIssue(prior: unknown, scopeId: string, route: AutomaticRoute["kind"], checkId: string) {
  const ledger = validateReplicationRetryLedger(prior);
  readId(scopeId, "scopeId");
  readId(checkId, "checkId");
  choice(route, "route", routes);
  const scope = ledger.scopes.find(scope => scope.scopeId === scopeId);
  if (scope) scope.issues = scope.issues.filter(issue => issue.route !== route || issue.checkId !== checkId);
  return ledger;
}
