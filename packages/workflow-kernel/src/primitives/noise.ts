/** Serialized into QuickJS. Keep all dependencies inside this guest function. */
export function createVoxelNoise(seed: number) {
  const { floor, imul } = Math;
  const finite = Number.isFinite;
  const smooth = (t: number) => t * t * (3 - 2 * t);
  const blend = (a: number, b: number, t: number) => a + (b - a) * t;
  return (x: number, y = 0, z = 0) => {
    if (!finite(x) || !finite(y) || !finite(z)) throw new RangeError("Noise coordinates must be finite numbers.");
    const ix = floor(x), iy = floor(y), iz = floor(z);
    const tx = smooth(x - ix), ty = smooth(y - iy), tz = smooth(z - iz);
    const value = (dx: number, dy: number, dz: number) => {
      const state = ((seed ^ imul(ix + dx, 73856093) ^ imul(iy + dy, 19349663) ^ imul(iz + dz, 83492791)) + 0x6d2b79f5) | 0;
      let sample = imul(state ^ (state >>> 15), state | 1);
      sample ^= sample + imul(sample ^ (sample >>> 7), sample | 61);
      return ((sample ^ (sample >>> 14)) >>> 0) / 0x100000000;
    };
    const lower = blend(blend(value(0, 0, 0), value(1, 0, 0), tx), blend(value(0, 1, 0), value(1, 1, 0), tx), ty);
    const upper = blend(blend(value(0, 0, 1), value(1, 0, 1), tx), blend(value(0, 1, 1), value(1, 1, 1), tx), ty);
    return blend(lower, upper, tz);
  };
}
