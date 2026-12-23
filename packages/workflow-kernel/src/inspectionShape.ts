import type { PartBox } from "../../core/src/parts.ts";
import type { BlockPreviewResource } from "../../mod-resources/src/models.ts";
import { fullCell } from "./blockGeometry.ts";
import { vanillaCollision } from "./blockCollision.ts";
import { shapeSources, type WorkflowShape } from "./workflowGeometryShapes.ts";

export type CollisionShape = Readonly<{
  boxes: readonly PartBox[];
  height: number;
  approximation?: "preview" | "unmodeled";
}>;

export type InspectionShape = Omit<WorkflowShape, "walkBoxes" | "height" | "approximation">
  & { readonly collision: CollisionShape };

function hasVolume({ min, max }: PartBox): boolean {
  return min.x < max.x && min.y < max.y && min.z < max.z;
}

function collisionShape(boxes: readonly PartBox[], approximation?: CollisionShape["approximation"]): CollisionShape {
  const height = boxes.reduce((highest, box) => Math.max(highest, box.max.y), 0);
  return { boxes, height, ...(approximation && { approximation }) };
}

function selectCollision({ facts, projection, template, preview }: ReturnType<typeof shapeSources>): CollisionShape {
  const known = template ?? vanillaCollision(facts);
  if (known !== undefined) return collisionShape(known);
  if (preview) return collisionShape(preview.filter(hasVolume), "preview");
  return collisionShape(facts.id === "create:shaft" ? projection.boxes : [fullCell], "unmodeled");
}

export function inspectionShape(state: string, previews?: ReadonlyMap<string, BlockPreviewResource>,
  dataVersion?: number): InspectionShape {
  const sources = shapeSources(state, previews, dataVersion);
  const { id, properties, boxes, passable, glass, full, nonGridStair } = sources.projection;
  return { id, properties, boxes, passable, glass, full, ...(nonGridStair && { nonGridStair: true }),
    collision: selectCollision(sources) };
}
