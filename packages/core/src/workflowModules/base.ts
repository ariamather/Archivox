import { choice, integer, label, record } from "../workflowGeometry.ts";
import { readDigest } from "../workflowReplicationValidation.ts";
import { noHumanCommands, noWrites, readArtifactEnvelope } from "./shared.ts";
import type { WorkflowArtifactMap, WorkflowNodeModule } from "./types.ts";

export const baseModule: WorkflowNodeModule<"base", WorkflowArtifactMap["base"]> = {
  typeId: "base",
  libraryGroup: "输入参考",
  readConfig(raw) {
    const path = "base.config";
    const { source } = record(raw, path, ["source"]);
    return Object.freeze({ source: choice(source, path + ".source", ["imported_shell"]) });
  },
  ports: () => ({ inputs: [], outputs: ["SHELL_LOCK"] }),
  commands: () => ({ commands: ["execute"], humanCommands: noHumanCommands, writes: noWrites }),
  validateArtifact(artifact, config, ctx) {
    const value = readArtifactEnvelope(artifact, "base", ctx);
    const base = record(value.base, "base", ["source", "projectId", "baseMarker", "baseGeneration",
      "blockCount", "entityCount", "blockDigest", "entityDigest"]);
    const blockCount = integer(base.blockCount, "base.blockCount", 1);
    choice(base.source, "base.source", [config.source]);
    label(base.projectId, "base.projectId");
    label(base.baseMarker, "base.baseMarker");
    integer(base.baseGeneration, "base.baseGeneration");
    integer(base.entityCount, "base.entityCount", 0, blockCount);
    readDigest(base.blockDigest, "base.blockDigest");
    readDigest(base.entityDigest, "base.entityDigest");
    return artifact as WorkflowArtifactMap["base"];
  },
  contract: ({ instanceId }) => ({ nodeId: instanceId, action: "execute", required: [], exampleInput: {},
    hint: "Import a nonempty .schem in Studio. This step captures a read-only summary of its blocks and entities." }),
  projectArtifact: ({ base }) => ({ base: { ...base } }),
  label: () => "导入外壳",
};
