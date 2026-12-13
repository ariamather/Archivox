type Point = readonly [number, number, number];
type Material = { id: string; transparent?: boolean };
type Box = { min: Point; max: Point; material?: Material };
type Shape = Material & { full?: boolean; octants?: number; opaqueOctants?: number; octantMaterials?: readonly (string | undefined)[] };

export function templateOctantMaterials(octants: number | undefined, boxes: readonly (Box & { material: Material })[]) {
  if (octants === undefined) return;
  let opaqueOctants = 0;
  const octantMaterials = new Array<string | undefined>(8);
  for (const { min, max, material } of boxes) {
    for (let slot = 0; slot < 8; slot++) {
      const x = (slot & 1) / 2, y = (slot & 2) / 4, z = (slot & 4) / 8;
      // A Copycats+ slot is assembled from eight smaller UV pieces sharing one material.
      if (!(octants & (1 << slot)) || x >= max[0] || x + 0.5 <= min[0] || y >= max[1] || y + 0.5 <= min[1] ||
          z >= max[2] || z + 0.5 <= min[2]) continue;
      if (!material.transparent) opaqueOctants |= 1 << slot;
      octantMaterials[slot] = material.id;
    }
  }
  return { opaqueOctants, octantMaterials };
}

/** A quad can be omitted only when the adjacent material covers its entire footprint. */
export function isVoxelFaceOccluded(shape: Shape, part: Box,
  { axis, sign, u, v }: { axis: number; sign: number; u: number; v: number }, neighbor?: Shape) {
  const edge = sign > 0 ? part.max[axis] : part.min[axis];
  const boundary = edge === (sign > 0 ? 1 : 0);
  const target = boundary ? neighbor : shape;
  if (!target) return false;
  const material = part.material ?? shape;
  if (boundary && target.full) return !target.transparent || material.transparent === true && material.id === target.id;
  if (target.octants === undefined || shape.octants === undefined && !target.octantMaterials || !boundary && edge !== 0.5 ||
      part.min[u] < 0 || part.max[u] > 1 || part.min[v] < 0 || part.max[v] > 1) return false;
  const opaque = target.opaqueOctants ?? (target.transparent ? 0 : target.octants);
  const half = Number(boundary ? sign < 0 : sign > 0);
  for (let i = Math.floor(part.min[u] * 2); i < Math.ceil(part.max[u] * 2); i++) {
    for (let j = Math.floor(part.min[v] * 2); j < Math.ceil(part.max[v] * 2); j++) {
      const slot = (half << axis) | (i << u) | (j << v);
      const bit = 1 << slot;
      if (!(target.octants & bit)) return false;
      if (!(opaque & bit) && !(material.transparent && material.id === (target.octantMaterials?.[slot] ?? target.id))) return false;
    }
  }
  return true;
}
