import { createContext, lazy, Suspense } from "react";
import type { BlockPreviewResource } from "../../../packages/mod-resources/src/models.ts";
import type { PageScene } from "./projectSceneProjection.ts";
import type { Size } from "./scene.ts";
import type { WalkOverlay } from "./workflowGuideOverlay.ts";

export type FloorScene = { scene: PageScene; size: Size; blockPreviews: ReadonlyMap<string, BlockPreviewResource>; templateDataVersion?: number };
export type FloorPickerProps = {
  source: FloorScene; planning: boolean; flags: WalkOverlay["flags"]; label: string;
  onPick: (feet: string[]) => void; close: () => void;
};
export const FloorSceneContext = createContext<FloorScene | null>(null);
const FloorDialog = lazy(() => import("./WorkflowFloorDialog.tsx"));

export function WorkflowFloorPicker(props: FloorPickerProps) {
  return <Suspense fallback={<p role="status">正在加载三维画布…</p>}><FloorDialog {...props} /></Suspense>;
}
