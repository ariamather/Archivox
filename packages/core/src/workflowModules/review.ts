import { booleanField, choice, integer, invalid, label, list, object, optionalFields, readOptionalField, record } from "../workflowGeometry.ts";
import { inspectionLevels, inspectionRules, resolveInspectionSettings, validateWorkflowAssessment, validateWorkflowDelivery } from "../workflowInspection.ts";
import { shellCandidateBindingFields } from "../workflowShellConflict.ts";
import { automaticApproval, humanApproval as humanApprovalInput, moduleApproval, moduleInstanceId, readBoundArtifactPayload,
  required, stageCapabilitiesWith, strictReference, styleReferenceContract } from "./shared.ts";
import type { NodeConfigMap, PolicySnapshot, WorkflowArtifactMap, WorkflowArtifactValidationContext, WorkflowContractContext, WorkflowModuleGate, WorkflowNodeCommand, WorkflowNodeModule } from "./types.ts";

const diffCommands = ["approveShellDiff", "rejectShellDiff"] as const;
const g2ReviewQuery = 'workflow.get({review:{scopeId:"root"}})';
const candidateViewHint = "Use workflow.view({runId,candidateId,viewId}) with the candidateId and viewId from the current report";
const candidateToolHint = 'Use run.candidateId for scene_inspect({candidateId,routes}) and scene_render({source:"scene",candidateId,view}). Batch up to 16 routes with floating_clusters in the same inspection. Disclose floating unknown, exhausted route searches and missing images.';
const photoReviewHint = "Check candidate floating clusters and use at most 2 images: match the reference camera and frame, then check a low oblique rear view. State approximations when camera parameters are missing. Check projection, occlusion and rear support.";
const fitoutReviewHint = "Check routes and floating clusters. Use 2 images: a horizontal section and an entrance or key eye-level view. Add one image for another level if needed.";
const wholeReviewHint = "Batch routes and floating clusters. Use at most 3 images: an isometric overview, a horizontal section at a key level and an entrance or upper-level eye-height view.";
const shellReviewHint = "Check review.shellConflictDiff, nodeContract.shellReview and stopReason for shell differences. A pending shell decision belongs to the Studio user.";
const repairReviewHint = "If a defect is found and a targeted rerun is offered, use rerun(input:{partIds:[…]}) at most once. Resubmit complete jobs for exactly the published stalePartIds, review again and recheck affected routes, floating clusters and shell differences. Use the latest run.candidateId and allowedVerdicts. Stop and report unresolved defects.";
type ReviewConfig = NodeConfigMap["review"];
type ReviewModule = WorkflowNodeModule<"review", WorkflowArtifactMap["review"]>;
const finishShell = "G2";
const reviewModes = {
  shell: {
    label: "验收并锁定外壳",
    strict: finishShell,
    ports: () => ({ inputs: [required("CANDIDATE_SCENE"), strictReference], outputs: ["INSPECTION_REPORT", "SHELL_LOCK"] }),
    commands: diff => stageCapabilitiesWith(["critic", "waive", finishShell, ...diff], ["voxels", "shell_lock"],
      ["evidence", "critic", "waive", "repair", finishShell, ...diff]),
  },
  none: {
    label: "验收并提交",
    strict: undefined,
    ports: () => ({ inputs: [required("CANDIDATE_SCENE")], outputs: ["INSPECTION_REPORT"] }),
    commands: diff => stageCapabilitiesWith(["waive", ...diff], ["voxels"], ["waive", ...diff]),
  },
} satisfies Record<ReviewConfig["lock"], { label: string; strict: "G2" | undefined; ports: ReviewModule["ports"];
  commands: (diff: readonly WorkflowNodeCommand[]) => ReturnType<ReviewModule["commands"]> }>;

const reviewMode = ({ lock }: ReviewConfig) => lock === "shell" ? reviewModes.shell : reviewModes.none;
const reviewGate = (config: ReviewConfig): WorkflowModuleGate & { kind: "review" } =>
  ({ kind: "review", strict: reviewMode(config).strict });

function candidateReviewHint(template: WorkflowContractContext<ReviewConfig>["reviewTemplate"], config: ReviewConfig) {
  switch (template) {
    case "photo_replica": return photoReviewHint;
    case "imported_fitout": return fitoutReviewHint;
    case "whole_build": return wholeReviewHint;
    case "shell_then_interior": return config.lock === "shell"
      ? "Check exterior support and floating clusters. Use an overview and a view of the areas that will be locked."
      : fitoutReviewHint;
    default: return "Choose checks and views relevant to this candidate and its configured delivery.";
  }
}

function ordinaryReviewHint(humanApproval: boolean, config: ReviewConfig,
  template: WorkflowContractContext<ReviewConfig>["reviewTemplate"], candidateSceneTools?: boolean) {
  const verdict = humanApproval
    ? `${candidateViewHint} before giving a visual verdict. Only the Studio user can waive findings.`
    : `A candidateId alone requests structural acceptance when pass is available. ${candidateViewHint} before giving a visual verdict.`;
  return [verdict, "For walkable delivery, read the candidate inspection's route assessment.",
    config.shellDiff === "review" ? shellReviewHint : "",
    candidateSceneTools ? `${candidateToolHint} ${candidateReviewHint(template, config)}` :
      "Use saved reports and authorized views. Disclose unknown checks or missing evidence. A structural pass alone does not establish a visual pass.",
    repairReviewHint].filter(Boolean).join(" ");
}

function readInspection(raw: unknown, path: string): PolicySnapshot {
  const value = record(raw, path, ["rules", "doorSweep"]);
  const settings = optionalFields(value, path, {
    rules(raw, path) {
      const rules = record(raw, path, inspectionRules);
      return Object.fromEntries(Object.entries(rules).map(([rule, level]) => [rule, choice(level, path + "." + rule, inspectionLevels)]));
    },
    doorSweep: (raw, path) => choice(raw, path, inspectionLevels),
  });
  const { rules, doorSweep } = resolveInspectionSettings(settings);
  return Object.freeze({ rules: Object.freeze(rules), doorSweep });
}

function readReviewDelivery(raw: unknown) {
  const delivery = validateWorkflowDelivery(raw);
  if (delivery.kind === "walkable") {
    Object.freeze(delivery.entry);
    for (const target of delivery.targets) {
      Object.freeze(target.feet);
      Object.freeze(target);
    }
    Object.freeze(delivery.targets);
  }
  return Object.freeze(delivery);
}

function readReviewConfig(raw: unknown): NodeConfigMap["review"] {
  const path = "review.config";
  const value = record(raw, path, ["lock", "shellDiff", "inspection", "delivery"]);
  return Object.freeze({
    lock: choice(value.lock, path + ".lock", ["shell", "none"]),
    shellDiff: choice(value.shellDiff, path + ".shellDiff", ["off", "review"]),
    inspection: readInspection(value.inspection, path + ".inspection"),
    ...optionalFields(value, path, { delivery: readReviewDelivery }),
  });
}

export function validateReviewArtifact(artifact: unknown, ctx?: WorkflowArtifactValidationContext) {
  const report = readBoundArtifactPayload(artifact, "report", ctx);
  label(report.candidateId, "report.candidateId");
  readOptionalField(report, "resourceFingerprint", "report.resourceFingerprint", label);
  readOptionalField(report, "assessment", "report.assessment", raw => {
    const assessment = validateWorkflowAssessment(raw, ctx?.size);
    if (assessment.source !== "candidate") invalid("report.assessment.source", "expected candidate assessment");
  });
  const coverage = object(report.coverage, "report.coverage", ["visited", "complete"]);
  integer(coverage.visited, "report.coverage.visited");
  booleanField(coverage.complete, "report.coverage.complete");
  const issues = list(report.issues, "report.issues", Infinity) as { severity?: unknown; rule?: unknown; repairNode?: unknown }[];
  for (const issue of issues) {
    choice(issue?.severity, "report.issue.severity", ["error", "warning", "unknown"]);
    choice(issue.rule, "report.issue.rule", inspectionRules);
    moduleInstanceId(issue.repairNode, "report.issue.repairNode");
  }
  for (const [rule, count] of Object.entries(record(report.counts, "report.counts", inspectionRules))) {
    integer(count, "report.counts." + rule);
  }
  list(report.views, "report.views", Infinity);
  return artifact as WorkflowArtifactMap["review"];
}

export const reviewModule: ReviewModule = {
  typeId: "review",
  libraryGroup: "验收提交",
  readConfig: readReviewConfig,
  ports: config => reviewMode(config).ports(),
  gate: reviewGate,
  commands(config) {
    const diffReview = config.shellDiff === "review" ? diffCommands : [];
    return reviewMode(config).commands(diffReview);
  },
  validateArtifact: (artifact, _config, ctx) => validateReviewArtifact(artifact, ctx),
  contract({ instanceId, config, strictReference, candidateId, allowedVerdicts = [], shellConflictDiff, candidateSceneTools, reviewTemplate,
    styleReference, humanApproval = true, requiresHuman = humanApproval,
    approval = moduleApproval(reviewGate(config), { strict: strictReference }) }) {
    const step = { nodeId: instanceId, action: "execute" as const, required: [], exampleInput: {} };
    if (approval === finishShell) {
      return { ...step,
        hint: requiresHuman
          ? `Read ${g2ReviewQuery} and page through the current checks and inspectionRepairs. Use workflow.view for Check-2 pairs or crops. Configure with operation=evidence and a receipt containing version 1, scopeId, the four current hashes and observed items for the checklist. Use independent critic evidence when required.`
          : "Use the published G2 operation to request structural acceptance of the current candidate. Read inspectionRepairs for blocking findings.",
        approve: requiresHuman ? humanApprovalInput(["operation=" + finishShell, "receipt.version=1", "receipt.scopeId", "receipt.hashes", "receipt.items[]"], {
          source: `Review every checklist item using the current evidence from ${g2ReviewQuery}.`,
        }) : automaticApproval("G2"),
        rerun: { required: ["operation=repair", "exactly one current failing checkId or hard inspection rule"],
          source: `Select a ready repair route from ${g2ReviewQuery}. Submit exactly the returned stalePartIds at the paired build, then inspect again.` } };
    }
    const structural = !humanApproval && allowedVerdicts.includes("pass");
    return { ...step,
      ...styleReferenceContract(styleReference),
      ...(allowedVerdicts.length > 0 && { approve: {
        required: structural ? ["candidateId"] : [`verdict: ${allowedVerdicts.join("|")}`, "candidateId for provider visual approval"],
        ...(structural && { optional: [`verdict: ${allowedVerdicts.join("|")} for explicit visual approval`] }),
        requiresHuman: false, allowedVerdicts,
        exampleInput: structural ? { candidateId } : { verdict: allowedVerdicts[0], candidateId },
      } }),
      rerun: { required: [], exampleInput: {} },
      hint: ordinaryReviewHint(humanApproval, config, reviewTemplate, candidateSceneTools),
      ...(config.shellDiff === "review" && shellConflictDiff && { shellReview: { action: "configure" as const, operations: diffCommands,
        requiresHuman: true, required: [...shellCandidateBindingFields, "diffDigest"],
        source: "Bind to the current run.candidateId and shell difference digest. Only a Studio user can decide the pending difference." } }),
    };
  },
  projectArtifact: ({ report }) => ({ report: structuredClone(report) }),
  label: config => config.shellDiff === "review" ? "审查外壳改动" : reviewMode(config).label,
};
