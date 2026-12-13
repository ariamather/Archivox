import { axes, choice, guideLimit, integer, invalid, label, list, matchingFields, object, optionalFields, readOptionalField, record } from "../workflowGeometry.ts";
import { readDigest, readUniqueEntries } from "../workflowReplicationValidation.ts";
import { maxShellConflictCells, shellCandidateBindingFields } from "../workflowShellConflict.ts";
import { feedback, readBoundArtifactPayload, required, stageCapabilities, styleReference, styleReferenceContract } from "./shared.ts";
import type { NodeConfigMap, WorkflowArtifactMap, WorkflowArtifactValidationContext, WorkflowContractContext, WorkflowInputPort, WorkflowNodeModule } from "./types.ts";

type BuildConfig = NodeConfigMap["build"];

function readBuildConfig(raw: unknown): BuildConfig {
  const path = "build.config";
  const value = record(raw, path, ["phase", "materials", "guideSelector", "partPrefix"]);
  return Object.freeze({
    phase: choice(value.phase, path + ".phase", ["whole", "exterior", "interior"]),
    materials: choice(value.materials, path + ".materials", ["catalog", "roles"]),
    ...optionalFields(value, path, {
      guideSelector: (raw, path) => Object.freeze(readUniqueEntries(raw, path, guideLimit, label, id => id, 1)),
      partPrefix: (prefix, path) => label(prefix, path, 255),
    }),
  });
}

const buildPhases = {
  whole: { defaultGuide: "plot", kind: "mass", label: "整栋施工" },
  exterior: { defaultGuide: "hall", kind: "shell", label: "外壳施工" },
  interior: { defaultGuide: "room", kind: "room", label: "室内施工" },
} satisfies Record<BuildConfig["phase"], { defaultGuide: string; kind: string; label: string }>;
const stone = "minecraft:stone";
type BuildMaterials = {
  inputs: () => WorkflowInputPort[];
  exampleState: (context: WorkflowContractContext<BuildConfig>) => string;
  hint: string;
};

function roleExampleState({ palette, plan }: WorkflowContractContext<BuildConfig>) {
  return palette?.roles[0]?.roleId ?? plan?.roles[0] ?? stone;
}

const materialModes = {
  catalog: { inputs: () => [], exampleState: () => stone,
    hint: "Use materials.search with limit 24 for exact local block states, materials.gradient for measured OKLab color ramps, and materials.family for available block forms." },
  roles: { inputs: () => [required("ROLE_PALETTE")], exampleState: roleExampleState,
    hint: "Use approved @role bindings for materials." },
} satisfies Record<BuildConfig["materials"], BuildMaterials>;
const jobPartFields = ["jobs: nonempty array", "jobs[].partId: distinct part ID"];
const jobCodeField = "jobs[].code: voxel program string";
const guideField = "jobs[].guideId: approved guide ID";
const defaultGuideField = (guideId: string) => `jobs[].guideId: ${JSON.stringify(guideId)} (default)`;
const programHint = "For curved paths, shells, surface detail or stairs, use program.capabilities({topic}) with curves, shells, surface or circulation respectively. List runnable patterns with program.example({}) and read one with program.example({id}).";
const repairHint = "Build the complete task on the first pass. Use stable and distinct jobs[].partId values for independently repairable functions. Keep coordinates disjoint where possible. For intentional overlap, submit jobs from lowest to highest priority using voxel.scope(target, {priority}, callback). On repair, submit complete jobs for all and only run.nodeContract.stalePartIds on their original guides. If the selection is omitted with counts.stalePartIds, read the full node before building.";

function selectedBuildParts(stalePartIds?: readonly string[]) {
  return stalePartIds?.length ? stalePartIds : undefined;
}

function interiorShellHint({ shellReviewId, shellSource, permittedApertures }: WorkflowContractContext<BuildConfig>) {
  if (shellReviewId) {
    return `To propose removing a shell cell within your guide, use voxel.carve(x,y,z). ${shellReviewId} requires a Studio user to approve the shell difference.`;
  }
  if (shellSource === "shell_lock" && permittedApertures) {
    return "Within your selected guide, use voxel.carve(apertureId,x,y,z) only inside the approved permit's boxes on its locked host.";
  }
  return shellSource === "imported_shell" ? "Preserve the imported shell." : "Preserve the locked shell.";
}

function constructionJob(partId: string, guideId: string, offset: number[], state: string, defaultGuide?: string) {
  const block = `voxel.block(${offset.join(",")},${JSON.stringify(state)})`;
  if (guideId === defaultGuide) return { partId, code: block };
  return { partId, guideId, code: `voxel.scope(${JSON.stringify(guideId)}, () => ${block})` };
}

function defaultPartId(config: BuildConfig, guideId: string) {
  return guideId === "plot" && config.phase === "whole" && config.materials === "catalog" ? "floor" : guideId;
}

function plotDefaultGuide(usesPlot: boolean | undefined, phase: BuildConfig["phase"]) {
  if (usesPlot && phase !== "interior") return "plot";
}

function preferredGuide(guides: WorkflowContractContext<BuildConfig>["guides"], kind: string, id?: string) {
  return guides?.find(guide => id === undefined ? guide.kind === kind : guide.guideId === id) ?? guides?.[0];
}

function constructionGuideHint(implicit: boolean) {
  return implicit ? "Program coordinates are local to the default guide's origin." :
    'Read approved guides with workflow.get({layout:{nodeId,collection:"guides"}}). Use nextOffset as offset on the next page.';
}

function interiorHints(context: WorkflowContractContext<BuildConfig>) {
  if (context.config.phase !== "interior") return [];
  return [context.implicitGuide ? "The shell bounds limit construction, and shell protection still applies." :
    "Build within selected room and circulation guides and respect clearances.", interiorShellHint(context)];
}

export function validateBuildArtifact(artifact: unknown, phase: BuildConfig["phase"], ctx?: WorkflowArtifactValidationContext) {
  const value = readBoundArtifactPayload(artifact, "candidate", ctx);
  label(value.candidateId, "candidate.candidateId");
  label(value.projectId, "candidate.projectId");
  label(value.baseMarker, "candidate.baseMarker");
  integer(value.baseGeneration, "candidate.baseGeneration");
  readOptionalField(value, "shellConflictDiff", "shellConflictDiff", (raw, path) => {
    const diff = object(raw, path, [...shellCandidateBindingFields, "shellSource", "diffDigest", "cells", "clusters"]);
    if (phase !== "interior" || !matchingFields(diff, value, shellCandidateBindingFields)) {
      invalid("shellConflictDiff", "requires this interior candidate and base");
    }
    choice(diff.shellSource, "shellConflictDiff.shellSource", ["imported_shell", "shell_lock"]);
    readDigest(diff.diffDigest, "shellConflictDiff.diffDigest");
    const cells = list(diff.cells, "shellConflictDiff.cells", maxShellConflictCells, 1);
    list(diff.clusters, "shellConflictDiff.clusters", cells.length, 1);
  });
  readOptionalField(value, "catalogHash", "candidate.catalogHash", label);
  choice(value.engine, "candidate.engine", ["scoped_v2"]);
  if (![value.changes, value.ownership, value.affectedPartIds].every(Array.isArray)) {
    invalid("candidate", "requires scene changes, ownership and affected part IDs");
  }
  const summary = object(value.summary, "candidate.summary", ["added", "removed", "replaced"]);
  for (const key of ["added", "removed", "replaced"]) integer(summary[key], "candidate.summary." + key);
  return artifact as WorkflowArtifactMap["build"];
}

export const buildModule: WorkflowNodeModule<"build", WorkflowArtifactMap["build"]> = {
  typeId: "build",
  libraryGroup: "施工生成",
  inputEditor: "build",
  readConfig: readBuildConfig,
  ports({ phase, materials }) {
    const layout = phase === "interior"
      ? [{ type: "INTERIOR_GUIDES" as const }, required("SHELL_LOCK")]
      : [{ type: "MACRO_GUIDES" as const }, { type: "INTERIOR_GUIDES" as const }, { type: "SHELL_LOCK" as const }];
    return { inputs: [...materialModes[materials].inputs(), ...layout, styleReference, feedback], outputs: ["CANDIDATE_SCENE"] };
  },
  commands: () => stageCapabilities,
  validateArtifact: (artifact, { phase }, ctx) => validateBuildArtifact(artifact, phase, ctx),
  contract(context) {
    const { instanceId, config, guides, ownership, stalePartIds, usesPlot } = context;
    const { phase, materials, guideSelector, partPrefix } = config;
    const repairs = selectedBuildParts(stalePartIds);
    const material = materialModes[materials];
    const optionalGuide = context.defaultGuideId ?? plotDefaultGuide(usesPlot, phase);
    const allowed = guides?.filter(guide => !guideSelector || guideSelector.includes(guide.guideId));
    const profile = buildPhases[phase];
    const fallback = optionalGuide ?? guideSelector?.[0] ?? profile.defaultGuide;
    const defaultGuide = preferredGuide(allowed, profile.kind, optionalGuide);
    const state = material.exampleState(context);
    const jobs = (repairs ?? [defaultPartId(config, defaultGuide?.guideId ?? fallback)]).map(partId => {
      const owner = ownership?.find(part => part.partId === partId);
      const guide = allowed?.find(guide => guide.guideId === owner?.guideId) ?? defaultGuide;
      const guideId = guide?.guideId ?? fallback;
      const jobId = partPrefix && repairs && partId.startsWith(partPrefix) ? partId.slice(partPrefix.length) : partId;
      const corner = guide?.boxes[0]?.min;
      const offset = corner && guide ? axes.map(axis => corner[axis] - Math.min(...guide.boxes.map(box => box.min[axis]))) : [0, 0, 0];
      return constructionJob(jobId, guideId, offset, state, optionalGuide);
    });
    return { nodeId: instanceId, action: "execute", required: [...jobPartFields, ...(optionalGuide ? [] : [guideField]), jobCodeField],
      ...(repairs && { stalePartIds: [...repairs] }),
      ...styleReferenceContract(context.styleReference),
      ...(optionalGuide && { optional: [defaultGuideField(optionalGuide)] }),
      hint: [material.hint, programHint, repairHint,
        constructionGuideHint(context.implicitGuide ?? Boolean(usesPlot)),
        ...interiorHints(context),
        ...(guideSelector ? ["Select a guide listed in this instance's guideSelector."] : []),
        ...(partPrefix ? [`The workflow prepends ${JSON.stringify(partPrefix)} to job part IDs. Select repairs using their prefixed IDs and submit jobs with local IDs.`] : [])].join(" "),
      exampleInput: { jobs } };
  },
  projectArtifact: ({ candidate }) => ({ candidate: structuredClone(candidate) }),
  label: ({ phase }) => buildPhases[phase].label,
};
