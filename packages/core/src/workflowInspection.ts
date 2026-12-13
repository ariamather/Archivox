import { choice, integer, invalid, label, matchingFields, optionalFields, readOptional, uniqueBy, workflowExtents, type Extents } from "./workflowGeometry.ts";
import { entries, readUniqueEntries, record } from "./workflowReplicationValidation.ts";
import type { WorkflowInspectionSettings, WorkflowSize } from "./workflow.ts";

export const inspectionRules = ["floating_clusters", "door_clearance", "stair_headroom", "enclosure_seal", "facade_symmetry", "circulation_reachability"] as const;
export type InspectionRule = typeof inspectionRules[number];
export const inspectionLevels = ["off", "warning", "error"] as const;
export type InspectionLevel = typeof inspectionLevels[number];

type Feet = [number, number, number];
type Destination = { id: string; name: string; feet: Feet };
export type WorkflowDelivery = { kind: "structure" } | { kind: "walkable"; entry: Feet; targets: Destination[] };
const ruleStatuses = ["checked", "not_applicable", "missing_input", "off", "unknown"] as const;
const targetStatuses = ["reached", "blocked", "unknown"] as const;
type RuleResult = { status: typeof ruleStatuses[number]; tested: number; eligible: number; reason?: string };
type TargetResult = Destination & { status: typeof targetStatuses[number]; reason?: string; blockingPartIds?: string[] };
export interface WorkflowAssessment {
  source: "scene" | "candidate";
  model: "grounded_static_v1";
  delivery: WorkflowDelivery["kind"];
  /** Measured entrance for walkable declarations, in project foot cells. */
  entry?: Feet;
  rules: Record<InspectionRule, RuleResult>;
  targets: TargetResult[];
  reached: number;
  total: number;
}

const targetFields = ["id", "name", "feet"];
const targetLimit = 32;

function feet(input: unknown, path: string, extents: Extents): Feet {
  const [x, y, z] = entries(input, path, 3, value => value, 3);
  return [integer(x, path, 0, extents.x - 1), integer(y, path, 0, extents.y - 1), integer(z, path, 0, extents.z - 1)];
}

function destination(value: Record<string, unknown>, path: string, extents: Extents): Destination {
  return { id: label(value.id, path + ".id", 128), name: label(value.name, path + ".name", 64),
    feet: feet(value.feet, path + ".feet", extents) };
}

function uniqueDestinations(targets: Destination[], path: string) {
  uniqueBy(targets, target => target.id, path);
  return uniqueBy(targets, target => target.feet.join(","), path);
}

function requireSeparateEntry(entry: Feet, targetsByFeet: ReadonlyMap<string, Destination>, path: string) {
  if (targetsByFeet.has(entry.join(","))) invalid(path, "entry cannot be a destination");
}

export function validateWorkflowDelivery(input: unknown, size?: WorkflowSize): WorkflowDelivery {
  const path = "delivery";
  const value = record(input, path, ["kind", "entry", "targets"]);
  const kind = choice(value.kind, path + ".kind", ["structure", "walkable"]);
  if (kind === "structure") {
    record(input, path, ["kind"]);
    return { kind };
  }
  const extents = workflowExtents(size);
  const entry = feet(value.entry, path + ".entry", extents);
  const targets = entries(value.targets, path + ".targets", targetLimit,
    (input, at) => destination(record(input, at, targetFields), at, extents), 1);
  requireSeparateEntry(entry, uniqueDestinations(targets, path + ".targets"), path);
  return { kind, entry, targets };
}

const reasonField = { reason: (value: unknown, path: string) => label(value, path, 512) };

const unmeasured = { matches: (tested: number) => tested === 0, message: "unmeasured rule has a tested count" };
const ruleCoverage: Record<RuleResult["status"], {
  matches: (tested: number, eligible: number) => boolean; message: string;
} | undefined> = {
  checked: { matches: (tested, eligible) => tested === eligible, message: "checked rule has incomplete coverage" },
  not_applicable: { matches: (_, eligible) => eligible === 0, message: "rule has eligible subjects" },
  off: unmeasured,
  missing_input: unmeasured,
  unknown: undefined,
};

function ruleResult(input: unknown, path: string): RuleResult {
  const value = record(input, path, ["status", "tested", "eligible", "reason"]);
  const status = choice(value.status, path + ".status", ruleStatuses);
  const eligible = integer(value.eligible, path + ".eligible");
  const tested = integer(value.tested, path + ".tested", 0, eligible);
  const coverage = ruleCoverage[status];
  if (coverage && !coverage.matches(tested, eligible)) invalid(path, coverage.message);
  return { status, tested, eligible, ...optionalFields(value, path, reasonField) };
}

function blockingPartIds(input: unknown, path: string) {
  return readUniqueEntries(input, path, 32, label, id => id);
}

function targetResult(input: unknown, path: string, extents: Extents): TargetResult {
  const value = record(input, path, [...targetFields, "status", "reason", "blockingPartIds"]);
  return { ...destination(value, path, extents), status: choice(value.status, path + ".status", targetStatuses),
    ...optionalFields(value, path, { ...reasonField, blockingPartIds }) };
}

export function validateWorkflowAssessment(input: unknown, size?: WorkflowSize): WorkflowAssessment {
  const path = "report.assessment";
  const value = record(input, path, ["source", "model", "delivery", "entry", "rules", "targets", "reached", "total"]);
  const source = choice(value.source, path + ".source", ["scene", "candidate"]);
  const model = choice(value.model, path + ".model", ["grounded_static_v1"]);
  const delivery = choice(value.delivery, path + ".delivery", ["structure", "walkable"]);
  const rows = record(value.rules, path + ".rules", inspectionRules);
  const rules = Object.fromEntries(inspectionRules.map(key => [key, ruleResult(rows[key], path + ".rules." + key)])) as WorkflowAssessment["rules"];
  const extents = workflowExtents(size);
  const walkable = delivery === "walkable";
  const targets = entries(value.targets, path + ".targets", walkable ? targetLimit : 0,
    (input, at) => targetResult(input, at, extents), Number(walkable));
  const byFeet = uniqueDestinations(targets, path + ".targets");
  const total = targets.length, reached = targets.filter(target => target.status === "reached").length;
  if (!matchingFields({ total, reached }, value, ["total", "reached"])) invalid(path, "counts do not match the target results");
  if (walkable) {
    const entry = feet(value.entry, path + ".entry", extents);
    requireSeparateEntry(entry, byFeet, path);
    const walk = rules.circulation_reachability;
    const measured = targets.filter(target => target.status !== "unknown").length;
    if (walk.eligible < total || measured > walk.tested) invalid(path, "target results disagree with rule coverage");
    if (walk.status === "checked" && measured !== total) invalid(path, "checked route still has an unknown destination");
    return { source, model, delivery, entry, rules, targets, reached, total };
  }
  if (value.entry !== undefined) invalid(path, "structure assessment cannot declare an entry");
  return { source, model, delivery, rules, targets, reached, total };
}

export const defaultInspectionLevels: Readonly<Record<InspectionRule, InspectionLevel>> = {
  floating_clusters: "error", door_clearance: "error", stair_headroom: "error",
  enclosure_seal: "off", facade_symmetry: "off", circulation_reachability: "warning",
};

export function resolveInspectionSettings(settings?: WorkflowInspectionSettings) {
  return { rules: { ...defaultInspectionLevels, ...settings?.rules }, doorSweep: settings?.doorSweep ?? "off" as const };
}

export type InspectionReason = "empty_build" | "evidence_error" | "incomplete" | "error_issue" | "required_unknown" |
  "required_rule_off" | "delivery_mismatch" | "target_blocked" | "scene_report";
export interface InspectionFacts {
  coverage: { complete: boolean };
  issues: readonly { rule: InspectionRule; severity: "error" | "warning" | "unknown" }[];
  emptyBuild?: boolean;
  evidenceError?: string;
  delivery?: WorkflowDelivery;
  assessment?: WorkflowAssessment;
}
export type InspectionPolicy = WorkflowInspectionSettings | "replicationStructuralGate";
type WalkStatus = "unassessed" | "passed" | "blocked" | "unknown";
const requiredCoverageReasons = new Map<RuleResult["status"], InspectionReason>([
  ["unknown", "required_unknown"], ["off", "required_rule_off"],
]);

function matchesTargets(declaration: Extract<WorkflowDelivery, { kind: "walkable" }>, assessment: WorkflowAssessment) {
  if (declaration.entry.join(",") !== assessment.entry?.join(",")) return false;
  const byId = new Map(assessment.targets.map(target => [target.id, target]));
  return declaration.targets.length === assessment.total && declaration.targets.every(({ id, name, feet }) => {
    const measured = byId.get(id);
    return measured?.name === name && measured.feet.join(",") === feet.join(",");
  });
}

function assessWalk(delivery: WorkflowDelivery | undefined, assessment: WorkflowAssessment | undefined, level: InspectionLevel,
  reasons: Set<InspectionReason>): WalkStatus {
  const assessedKind = assessment?.delivery ?? "structure";
  const matching = delivery?.kind === "walkable"
    ? assessment?.delivery === "walkable" && matchesTargets(delivery, assessment)
    : delivery === undefined || assessedKind === "structure";
  if (!matching) {
    reasons.add("delivery_mismatch");
    return "unknown";
  }
  if (assessment?.delivery !== "walkable") return "unassessed";
  const rule = assessment.rules.circulation_reachability;
  if ([level, rule.status].includes("off")) {
    reasons.add("required_rule_off");
    return "unknown";
  }
  if (assessment.targets.some(target => target.status === "blocked")) {
    reasons.add("target_blocked");
    return "blocked";
  }
  // The interior layout can contribute extra probes. A tentative room route is governed by its configured
  // rule level, while every destination in the approved declaration requires a definite route.
  const additionalUnknown = rule.status === "unknown" && rule.eligible > assessment.total;
  if (assessment.reached !== assessment.total || rule.status !== "checked" && !additionalUnknown) {
    reasons.add("required_unknown");
    return "unknown";
  }
  return "passed";
}

export function evaluateInspection(facts: InspectionFacts, policy?: InspectionPolicy, expectedSource: WorkflowAssessment["source"] = "candidate") {
  const reasons = new Set<InspectionReason>();
  const incomplete = !facts.coverage.complete, evidenceError = facts.evidenceError !== undefined;
  if (incomplete) reasons.add("incomplete");
  if (facts.issues.some(issue => issue.severity === "error")) reasons.add("error_issue");
  const replicationStructuralGate = policy === "replicationStructuralGate";
  const { rules } = resolveInspectionSettings(replicationStructuralGate ? undefined : policy);
  let walkStatus: WalkStatus = "unknown";
  try {
    const delivery = readOptional(facts.delivery, "delivery", value => validateWorkflowDelivery(value));
    const assessment = readOptional(facts.assessment, "report.assessment", value => validateWorkflowAssessment(value));
    if (!replicationStructuralGate) {
      if (facts.emptyBuild) reasons.add("empty_build");
      if (evidenceError) reasons.add("evidence_error");
      const required = new Set(inspectionRules.filter(rule => rules[rule] === "error"));
      if (facts.issues.some(issue => issue.severity === "unknown" && required.has(issue.rule))) reasons.add("required_unknown");
      if (assessment) {
        for (const rule of required) {
          const reason = requiredCoverageReasons.get(assessment.rules[rule].status);
          if (reason) reasons.add(reason);
        }
      }
    }
    if (assessment?.source === "scene" && (replicationStructuralGate || expectedSource === "candidate")) reasons.add("scene_report");
    else if (expectedSource === "scene" && assessment?.source !== "scene") reasons.add("evidence_error");
    else walkStatus = assessWalk(delivery, assessment, rules.circulation_reachability, reasons);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    reasons.add("evidence_error");
  }
  const incompleteWalk = incomplete || evidenceError || facts.emptyBuild;
  if (walkStatus === "passed" && incompleteWalk) {
    walkStatus = "unknown";
  }
  return { eligible: reasons.size === 0, reasons: [...reasons], walkStatus };
}
