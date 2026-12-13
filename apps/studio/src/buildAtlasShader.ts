import { Box3, BufferAttribute, BufferGeometry, DynamicDrawUsage, IntType, MeshBasicMaterial, Sphere, Vector3 } from "three";
import type { ClipBounds, MeshBounds, MeshBucketBuffers } from "../../../packages/core/src/renderProtocol.ts";
import type { BuildTextures } from "./buildTextures.ts";

export function createAtlasUniforms() {
  return {
    uClipEnabled: { value: 0 },
    uClipMin: { value: new Int32Array(3) },
    uClipMax: { value: new Int32Array(3) },
    uAtlasLookupSize: { value: new Int32Array(2) },
    uAtlasLookup: { value: null as BuildTextures["lookupTexture"] | null },
    uAtlasMap: { value: null as BuildTextures["atlasTexture"] | null },
    uAtlasSize: { value: new Int32Array(2) },
    uAtlasSpriteSize: { value: 0 },
  };
}

type AtlasUniforms = ReturnType<typeof createAtlasUniforms>;
const intMin = -0x80000000;
const intMax = 0x7fffffff;

export function setOwnerClip(uniforms: AtlasUniforms, bounds: ClipBounds | null) {
  if (!bounds) {
    uniforms.uClipEnabled.value = 0;
    return;
  }
  const min = [bounds.minX, bounds.minY, bounds.minZ];
  const max = [bounds.maxX, bounds.maxY, bounds.maxZ];
  // Clip bounds are safe integers. Intersect them with the owner attribute's signed int32 domain.
  const empty = min.some((value, axis) => value > max[axis] || value > intMax || max[axis] < intMin);
  uniforms.uClipEnabled.value = empty ? 2 : 1;
  uniforms.uClipMin.value.set(min.map(value => Math.max(intMin, Math.min(intMax, value))));
  uniforms.uClipMax.value.set(max.map(value => Math.max(intMin, Math.min(intMax, value))));
}

export function setAtlasTextures(uniforms: AtlasUniforms, textures: BuildTextures) {
  const layout = textures.atlasLayout;
  const lookup = textures.lookupTexture;
  uniforms.uAtlasLookup.value = lookup;
  uniforms.uAtlasLookupSize.value.set([lookup.image.width, lookup.image.height]);
  uniforms.uAtlasMap.value = textures.atlasTexture;
  uniforms.uAtlasSize.value.set([layout.textureWidth, layout.textureHeight]);
  uniforms.uAtlasSpriteSize.value = layout.slotSize - 2 * layout.padding;
}

export function createAtlasMaterial(uniforms: AtlasUniforms, transparent: boolean) {
  const material = new MeshBasicMaterial({ vertexColors: true, alphaTest: 0.5 / 255, transparent, depthWrite: !transparent });
  material.customProgramCacheKey = () => "logical-atlas";
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = /* glsl */`
      in uint aTileId;
      in ivec3 aOwner;
      uniform int uClipEnabled;
      uniform ivec3 uClipMin;
      uniform ivec3 uClipMax;
      uniform highp sampler2D uAtlasLookup;
      flat out int vOwnerClipped;
      uniform ivec2 uAtlasLookupSize;
      uniform ivec2 uAtlasSize;
      out vec2 vLocalUv;
      flat out ivec2 vTileOrigin;
    ` + shader.vertexShader.replace("#include <project_vertex>", /* glsl */`
      #include <project_vertex>
      bool inside = uClipEnabled == 0 || (uClipEnabled == 1 &&
        all(greaterThanEqual(aOwner, uClipMin)) && all(lessThanEqual(aOwner, uClipMax)));
      vOwnerClipped = inside ? 0 : 1;
      if (!inside) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      int maxTile = uAtlasLookupSize.x * uAtlasLookupSize.y - 1;
      int tileId = aTileId <= uint(maxTile) ? int(aTileId) : 0;
      ivec2 slot = ivec2(tileId % uAtlasLookupSize.x, tileId / uAtlasLookupSize.x);
      vec2 topLeft = texelFetch(uAtlasLookup, slot, 0).xy;
      vTileOrigin = ivec2(round(topLeft * vec2(uAtlasSize))) - ivec2(0, 1);
      vLocalUv = uv;
    `);
    shader.fragmentShader = /* glsl */`
      uniform highp sampler2D uAtlasMap;
      uniform int uAtlasSpriteSize;
      in vec2 vLocalUv;
      flat in ivec2 vTileOrigin;
      flat in int vOwnerClipped;
    ` + shader.fragmentShader.replace("#include <map_fragment>", /* glsl */`
      if (vOwnerClipped != 0) discard;
      // Resolve nearest texels in sprite space so a texture's atlas slot cannot
      // change the rounding of an interpolated UV on a texel boundary.
      ivec2 texel = ivec2(floor(clamp(vLocalUv, 0.0, 1.0) * float(uAtlasSpriteSize)));
      diffuseColor *= texelFetch(uAtlasMap, vTileOrigin + ivec2(texel.x, -texel.y), 0);
    `);
  };
  return material;
}

export function atlasBufferGeometry(bucket: MeshBucketBuffers, bounds: MeshBounds,
  onUpload: (bytes: number) => void, sortQuads = false) {
  const geometry = new BufferGeometry();
  const attribute = (array: Float32Array | Uint8Array | Uint16Array | Uint32Array | Int32Array, width: number, normalized = false) =>
    new BufferAttribute(array, width, normalized).onUpload(() => onUpload(array.byteLength));
  const tile = attribute(bucket.tileIds, 1);
  const owner = attribute(bucket.ownerCoords, 3);
  tile.gpuType = owner.gpuType = IntType;
  geometry.setAttribute("position", attribute(bucket.positions, 3));
  geometry.setAttribute("color", attribute(bucket.colors, 3, bucket.colors instanceof Uint8Array));
  geometry.setAttribute("uv", attribute(bucket.uvs, 2));
  geometry.setAttribute("aTileId", tile);
  geometry.setAttribute("aOwner", owner);
  const index = attribute(sortQuads ? bucket.indices.slice() : bucket.indices, 1);
  if (sortQuads) index.setUsage(DynamicDrawUsage);
  geometry.setIndex(index);
  const { min, max } = bounds;
  geometry.boundingBox = new Box3(new Vector3(min.x, min.y, min.z), new Vector3(max.x, max.y, max.z));
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new Sphere());
  return geometry;
}

export function createTransparentQuadSort(positions: ArrayLike<number>, indices: ArrayLike<number>, index: BufferAttribute) {
  const count = indices.length / 6;
  const order = new Uint32Array(count);
  const centers = new Float32Array(count * 3);
  const depths = new Float64Array(count);
  for (let quad = 0; quad < count; quad++) {
    order[quad] = quad;
    const first = indices[quad * 6] * 3;
    for (let axis = 0; axis < 3; axis++) {
      centers[quad * 3 + axis] = (positions[first + axis] + positions[first + 3 + axis] +
        positions[first + 6 + axis] + positions[first + 9 + axis]) / 4;
    }
  }
  const previous = new Vector3();
  const compare = (a: number, b: number) => depths[b] - depths[a] || a - b;
  return (view: Vector3) => {
    if (view.equals(previous)) return;
    previous.copy(view);
    // Camera translation shifts all depths by the same amount. Only the view axis changes their order.
    for (let quad = 0; quad < count; quad++) {
      const at = quad * 3;
      depths[quad] = centers[at] * view.x + centers[at + 1] * view.y + centers[at + 2] * view.z;
    }
    order.sort(compare);
    let changed = false;
    for (let quad = 0; quad < count; quad++) {
      const to = quad * 6;
      const from = order[quad] * 6;
      if (index.array[to] === indices[from]) continue;
      for (let i = 0; i < 6; i++) index.array[to + i] = indices[from + i];
      changed = true;
    }
    if (changed) {
      index.clearUpdateRanges();
      index.addUpdateRange(0, indices.length);
      index.needsUpdate = true;
    }
  };
}
