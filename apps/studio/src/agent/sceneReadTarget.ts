import { integerInRange } from "../../../../packages/core/src/workflowNumbers.ts";
import { inspectEditCandidate, type EditHost } from "../agentEditCandidates.ts";
import { confirmedPatchScene, type PageScene } from "../projectSceneProjection.ts";
import type { ConfirmedReadSnapshot } from "../project/confirmedRead.ts";
import type { ProjectCapacity } from "../project/capacity.ts";
import { agentAuthority } from "./router/edits.ts";
import type { ReadPin } from "./router/readBinding.ts";
import type { ToolCall } from "./router/types.ts";

export type SceneReadTarget = Pick<ConfirmedReadSnapshot, "size" | "parts" | "regions"> & {
  scene: PageScene;
  capacity?: ProjectCapacity;
  binding: { revision: number; runId?: string; candidateId?: string };
  verifyNow: () => void;
  verify: () => void | Promise<void>;
  durable?: () => Promise<void>;
};

export async function resolveSceneTarget(pin: ReadPin, call: ToolCall, args: Record<string, unknown>): Promise<SceneReadTarget> {
  const { snapshot } = pin;
  pin.verify();
  if (args.candidateId !== undefined) {
    if (args.previewId !== undefined || args.expectedRevision !== undefined) throw new Error("Supply candidateId alone.");
    const candidate = await pin.candidates.acquire(pin, args.candidateId, call.signal);
    pin.beforeDelivery(candidate.durable);
    return { ...candidate, verifyNow: candidate.verify };
  }
  const revision = snapshot.head.generation;
  if (args.expectedRevision !== revision) throw new Error("工程修订已改变，请重新读取。");
  const base = { size: snapshot.size, parts: snapshot.parts, regions: snapshot.regions, capacity: snapshot.capacity,
    scene: snapshot.pageScene, binding: { revision }, verifyNow: pin.verify, verify: pin.verify };
  const id = args.previewId;
  if (id === undefined) return base;
  if (typeof id !== "string" || !integerInRange(id.length, 1, 80)) throw new Error("预览 ID 无效。");
  const authority = agentAuthority(call, snapshot.projectId);
  const host: EditHost = { ...authority, signal: call.signal, verify() { authority.verify(); pin.verify(); },
    read: () => ({ build: pin.model.buildContext, selection: pin.scope }) };
  const preview = await inspectEditCandidate(host, id);
  pin.beforeDelivery(preview.durable);
  return { scene: confirmedPatchScene(snapshot.pageScene, preview.patch, snapshot.pageScene.query.token),
    binding: { revision }, parts: preview.overlay.parts(), regions: preview.regions ?? snapshot.regions,
    size: preview.size, capacity: preview.capacity, verifyNow: preview.verify, verify: preview.verify, durable: preview.durable };
}
