import {
  Box3, BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, GLSL3, InterleavedBuffer, InterleavedBufferAttribute,
  IntType, Mesh, ShaderLib, ShaderMaterial, Sphere, UniformsUtils, Vector3, type ColorRepresentation,
} from "three";
import { scenePageCoordsFromKey, SCENE_PAGE_SIZE, type Batch, type ClipBounds, type JobKey, type Layout } from "../../../packages/core/src/renderProtocol.ts";
import type { BuildTextures } from "./buildTextures.ts";

export function createAtlasUniforms() {
  return {
    diffuse: { value: new Color(0xffffff) },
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
export type AtlasUniforms = ReturnType<typeof createAtlasUniforms>;
const intMin = -0x80000000;
const intMax = 0x7fffffff;

export function setOwnerClip(uniforms: AtlasUniforms, bounds: ClipBounds | null) {
  if (!bounds) {
    uniforms.uClipEnabled.value = 0;
    return;
  }
  const min = [bounds.minX, bounds.minY, bounds.minZ];
  const max = [bounds.maxX, bounds.maxY, bounds.maxZ];
  // Clip bounds are safe integers. Intersect them with the packed owners' signed int32 domain.
  const empty = min.some((value, axis) => value > max[axis] || value > intMax || max[axis] < intMin);
  uniforms.uClipEnabled.value = empty ? 2 : 1;
  uniforms.uClipMin.value.set(min.map(value => Math.max(intMin, Math.min(intMax, value))));
  uniforms.uClipMax.value.set(max.map(value => Math.max(intMin, Math.min(intMax, value))));
}

export function setAtlasTextures(uniforms: AtlasUniforms, textures: BuildTextures) {
  const { layout, lookup, texture } = textures.logicalAtlasSnapshot();
  uniforms.uAtlasLookup.value = lookup;
  uniforms.uAtlasLookupSize.value.set([lookup.image.width, lookup.image.height]);
  uniforms.uAtlasMap.value = texture;
  uniforms.uAtlasSize.value.set([layout.textureWidth, layout.textureHeight]);
  uniforms.uAtlasSpriteSize.value = layout.slotSize - 2 * layout.padding;
}

export function setAtlasColor(uniforms: AtlasUniforms, color: ColorRepresentation) {
  uniforms.diffuse.value.set(color);
}

const packedVertex = /* glsl */`
  uniform ivec3 uPageOrigin;
  uniform float uCellScale;
  uniform bool uPageLocal;
  uniform int uClipEnabled;
  uniform ivec3 uClipMin;
  uniform ivec3 uClipMax;
  uniform highp sampler2D uAtlasLookup;
  uniform ivec2 uAtlasLookupSize;
  uniform ivec2 uAtlasSize;
  out vec2 vLocalUv;
  flat out ivec2 vTileOrigin;
  flat out int vOwnerClipped;
  flat out int vRepeat;
  flat out vec2 vRepeatMax;
  flat out vec4 vShade;

  vec2 tangentUV(vec3 d, uint axis) {
    if (axis == 0u) return vec2(d.z, -d.y);
    if (axis == 1u) return d.xz;
    return vec2(d.x, -d.y);
  }
`;

const clipPackedFace = /* glsl */`
  uint cell = flags & 4095u;
  ivec3 ownerLocal = ivec3(int(cell & 15u), int(cell >> 8u), int((cell >> 4u) & 15u));
  ivec3 owner = uPageOrigin + ownerLocal;
  uint axis = (flags >> 13u) & 3u;
  int a = axis == 0u ? 1 : 0;
  int b = axis == 2u ? 1 : 2;
  ivec3 extent = ivec3(0);
  bool repeatTile = (flags & 32768u) == 0u;
  if (repeatTile) {
    extent[a] = int((meta >> 8u) & 15u);
    extent[b] = int(meta >> 12u);
  }
  vec3 lo = vec3(0.0);
  vec3 hi = vec3(extent) + 1.0;
  vOwnerClipped = 0;
  if (uClipEnabled != 0) {
    ivec3 first = max(owner, uClipMin);
    ivec3 last = min(owner + extent, uClipMax);
    if (uClipEnabled == 2 || any(greaterThan(first, last))) vOwnerClipped = 1;
    else {
      lo = vec3(first - owner);
      hi = vec3(last - owner) + 1.0;
    }
  }
  vRepeat = repeatTile ? 1 : 0;
  vRepeatMax = vec2(0.0);
  if (repeatTile) {
    // UV deltas use the canonical basis of the unrotated face. The fixed axis
    // keeps its original coordinate and winding even at the high owner plane.
    vec3 corner = localPosition - vec3(ownerLocal);
    vec3 clipped = clamp(corner, lo, hi);
    vec3 delta = clipped - corner;
    localPosition[a] += delta[a];
    localPosition[b] += delta[b];
    vLocalUv += tangentUV(delta, axis);
    vec3 highUV = hi;
    if (axis != 1u) highUV.y = lo.y;
    vRepeatMax = tangentUV(highUV, axis);
    if (axis != 1u) vRepeatMax.y += float(extent.y + 1);
  }
  int tileCount = max(1, uAtlasLookupSize.x * uAtlasLookupSize.y);
  int tileId = logicalTile < uint(tileCount) ? int(logicalTile) : 0;
  int lookupWidth = max(1, uAtlasLookupSize.x);
  ivec2 slot = ivec2(tileId % lookupWidth, tileId / lookupWidth);
  vec2 topLeft = texelFetch(uAtlasLookup, slot, 0).xy;
  vTileOrigin = ivec2(round(topLeft * vec2(uAtlasSize))) - ivec2(0, 1);
`;

export function createAtlasMaterial(uniforms: AtlasUniforms, transparent: boolean, layout: Layout) {
  const packed = layout === "P16";
  const attributes = packed ? "in uvec4 aPacked; in uvec4 bPacked;" :
    "in vec3 aXYZ; in vec2 aUV; in uvec2 aTileColor; in uvec2 aMetaFlags;";
  const decode = packed ? /* glsl */`
    vec3 localPosition = vec3(aPacked.xyz) / 2048.0 - 8.0;
    vLocalUv = vec2(aPacked.w, bPacked.x) / 2048.0;
    uint logicalTile = bPacked.y, meta = bPacked.z, flags = bPacked.w;
    vShade = vec4(vec3(float(meta & 255u) / 255.0), 1.0);
  ` : /* glsl */`
    vec3 localPosition = uPageLocal ? aXYZ : aXYZ - vec3(uPageOrigin);
    vLocalUv = aUV;
    uint logicalTile = aTileColor.x, meta = aMetaFlags.x, flags = aMetaFlags.y;
    vShade = vec4(uvec4(aTileColor.y, aTileColor.y >> 8u, aTileColor.y >> 16u, aTileColor.y >> 24u) & 255u) / 255.0;
  `;
  // Ordinary E32 batches retain their original world f32 for unmerged faces.
  const position = packed ? "localPosition + vec3(uPageOrigin)" :
    "repeatTile ? localPosition + vec3(uPageOrigin) : aXYZ";
  const material = new ShaderMaterial({
    glslVersion: GLSL3, fog: true, clipping: true, transparent, depthWrite: !transparent, alphaTest: 0.5 / 255,
    uniforms: { ...UniformsUtils.clone(ShaderLib.basic.uniforms), ...uniforms,
      alphaTest: { value: 0.5 / 255 }, uPageOrigin: { value: new Int32Array(3) }, uCellScale: { value: 1 }, uPageLocal: { value: false } },
    vertexShader: attributes + packedVertex + ShaderLib.basic.vertexShader
      .replace("#include <begin_vertex>", decode + clipPackedFace + `vec3 transformed = uPageLocal ? localPosition * uCellScale : (${position});`)
      .replace("#include <project_vertex>", "#include <project_vertex>\nif (vOwnerClipped != 0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);"),
    fragmentShader: /* glsl */`
      layout(location = 0) out highp vec4 atlasColor;
      #define gl_FragColor atlasColor
      uniform highp sampler2D uAtlasMap;
      uniform int uAtlasSpriteSize;
      in vec2 vLocalUv;
      flat in ivec2 vTileOrigin;
      flat in int vOwnerClipped;
      flat in int vRepeat;
      flat in vec2 vRepeatMax;
      flat in vec4 vShade;
    ` + ShaderLib.basic.fragmentShader.replace("#include <map_fragment>", /* glsl */`
      if (vOwnerClipped != 0) discard;
      vec2 localUv = clamp(vLocalUv, 0.0, 1.0);
      if (vRepeat != 0) localUv = mix(fract(vLocalUv), vec2(1.0), greaterThanEqual(vLocalUv, vRepeatMax));
      ivec2 texel = ivec2(floor(localUv * float(uAtlasSpriteSize)));
      diffuseColor *= texelFetch(uAtlasMap, vTileOrigin + ivec2(texel.x, -texel.y), 0);
      diffuseColor *= vShade;
    `),
  });
  material.customProgramCacheKey = () => `logical-atlas-${layout}`;
  return material;
}

export function atlasBatchGeometry(batch: Batch, dynamicIndices = false) {
  const geometry = new BufferGeometry();
  const integer = (array: Uint16Array | Uint32Array, size: number) => {
    const attribute = new BufferAttribute(array, size);
    attribute.gpuType = IntType;
    return attribute;
  };
  if (batch.layout === "P16") {
    geometry.setAttribute("aPacked", integer(batch.a, 4));
    geometry.setAttribute("bPacked", integer(batch.b, 4));
  } else {
    const xyzuv = new InterleavedBuffer(batch.xyzuv, 5);
    geometry.setAttribute("aXYZ", new InterleavedBufferAttribute(xyzuv, 3, 0));
    geometry.setAttribute("aUV", new InterleavedBufferAttribute(xyzuv, 2, 3));
    geometry.setAttribute("aTileColor", integer(batch.tileColor, 2));
    geometry.setAttribute("aMetaFlags", integer(batch.metaFlags, 2));
  }
  const index = new BufferAttribute(dynamicIndices ? batch.indices.slice() : batch.indices, 1);
  if (dynamicIndices) index.setUsage(DynamicDrawUsage);
  geometry.setIndex(index);
  const { min, max } = batch.bounds;
  geometry.boundingBox = new Box3(new Vector3(min.x, min.y, min.z), new Vector3(max.x, max.y, max.z));
  geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new Sphere());
  return geometry;
}

/** Set the exact integer origin even when consecutive draws share the same material. */
export function bindAtlasBatch(mesh: Mesh, { key, lod, kind, unitId }: JobKey) {
  const { px, py, pz } = scenePageCoordsFromKey(key);
  const origin = new Int32Array([px * SCENE_PAGE_SIZE, py * SCENE_PAGE_SIZE, pz * SCENE_PAGE_SIZE]);
  // Three computes modelView (including camera subtraction) in float64.
  const local = kind === "chunk-base" && !!(unitId || lod);
  if (local) mesh.position.fromArray(lod?.origin ?? origin);
  if (lod) {
    const box = mesh.geometry.boundingBox!;
    box.min.multiplyScalar(lod.scale);
    box.max.multiplyScalar(lod.scale);
    box.getBoundingSphere(mesh.geometry.boundingSphere!);
  }
  mesh.onBeforeRender = (_renderer, _scene, _camera, _geometry, material) => {
    if (!(material instanceof ShaderMaterial) || !material.uniforms.uPageOrigin) return;
    material.uniforms.uPageOrigin.value = origin;
    material.uniforms.uPageLocal.value = local;
    material.uniforms.uCellScale.value = lod?.scale ?? 1;
    material.uniformsNeedUpdate = true;
  };
}
