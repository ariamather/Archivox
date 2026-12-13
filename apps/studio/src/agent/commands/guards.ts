import type { BuildContext } from "../../buildContext";

export type BuildRevision = Pick<BuildContext, "projectId" | "revision" | "contextRevision">;

export function sameBuildRevision(live: BuildRevision, expected: BuildRevision) {
  return live.projectId === expected.projectId && live.revision === expected.revision &&
    live.contextRevision === expected.contextRevision;
}

export function matchesBuildGuards(args: Record<string, unknown>, build: BuildRevision) {
  return args.expectedProjectId === build.projectId && args.expectedRevision === build.revision &&
    args.expectedContextRevision === build.contextRevision;
}

export function isStructureDialog(value: unknown): value is "new" | "export" | "help" {
  return value === "new" || value === "export" || value === "help";
}
