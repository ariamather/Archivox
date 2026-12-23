import { publicationPin } from "../confirmedReadPin.ts";
import { verifySavedHead } from "../projectWriteSet.ts";
import { vanillaKey } from "../resourceLibrary.ts";
import type { CaptureGuard } from "../agentCapture.ts";
import { captureSignal, checkCapture } from "../agentCapture.ts";
import type { AgentBuildBinding } from "./useAgentScope.ts";
import type { ReadPin } from "./router/readBinding.ts";
import type { AgentViewportCapture, AgentViewportMemory, ViewportFraming } from "../BuildViewport.tsx";
import type { Size } from "../scene.ts";
import type { useAgentMaterials } from "./useAgentMaterials.ts";

export function downloadRevision(input: Record<string, unknown>, current: number) {
  return input.candidateId === undefined ? input.revision as number : current;
}

export function pinnedRenderTarget(build: AgentBuildBinding, guard: CaptureGuard) {
  // Direct viewport callers have no dispatch queue. Their capture guard verifies the pin before returning.
  const { pin = publicationPin(build.acquireConfirmedRead, () => {}) } = guard;
  const signal = captureSignal(guard.signal, build.handle.signal) ?? build.handle.signal;
  checkCapture(signal);
  pin.verify();
  const { verifyNow = pin.verify, saveCheck = () => verifySavedHead(pin.snapshot.head, { signal, verifyCurrent: pin.verify }) } = guard;
  return { ...guard, saveCheck, verifyNow, pin, project: pin.project, signal };
}

export async function renderMaterials(settle: ReturnType<typeof useAgentMaterials>["settle"], guard: CaptureGuard) {
  if (!guard.pin) return settle(guard.signal);
  guard.pin.verify();
  const { previews, baseReady } = guard.pin.resources;
  return { previews, baseMaterials: baseReady ? vanillaKey : "unavailable" };
}

export function viewportFraming(memory: AgentViewportMemory, session: string, filter: ViewportFraming["filter"], size: Size): ViewportFraming {
  const remembered = memory.current;
  const live = memory.frame?.(session, filter, size);
  if (live?.frame?.width && live.frame.height) return live;
  return { frame: remembered?.key === session ? remembered.frame : undefined, filter };
}

export function captureGeometry(project: ReadPin["project"], pin?: ReadPin) {
  return pin?.snapshot.pageScene ?? project.history;
}

export function captureLiveViewport(mode: string, capture: AgentViewportCapture, guard: CaptureGuard) {
  return mode === "3d" ? capture.current?.(guard.signal, guard.pin) : undefined;
}
