import type { WorldColumns } from "./worldColumns.ts";

type Visit = () => void;

/** Vertex-disjoint four-face paths across one cut layer measure the discrete throat width. */
export function loftThroatWidth(grid: WorldColumns, cells: readonly number[], minWidth: number,
  exterior: (at: number) => boolean, cavity: (at: number) => boolean, visit: Visit) {
  if (cells.length < minWidth) return 0;
  const ids = new Int32Array(grid.plane);
  const roles = new Uint8Array(grid.plane);
  const row = [...cells];
  for (let i = 0; i < row.length; i++) { visit(); ids[row[i] % grid.plane] = i + 1; }
  for (const at of cells) for (let side = 0; side < 4; side++) {
    visit();
    const neighbor = at + grid.offsets[side], slot = neighbor % grid.plane;
    if (ids[slot]) continue;
    const role = exterior(neighbor) ? 1 : cavity(neighbor) ? 2 : 0;
    if (!role) continue;
    ids[slot] = row.push(neighbor);
    roles[slot] = role;
  }
  const count = row.length;
  const source = 2 * count, sink = source + 1, nodes = sink + 1;
  const head = new Int32Array(nodes).fill(-1);
  const next = new Int32Array(14 * count), to = new Int32Array(next.length), capacity = new Uint8Array(next.length);
  let edges = 0;
  function edge(from: number, target: number) {
    to[edges] = target; capacity[edges] = 1; next[edges] = head[from]; head[from] = edges++;
    to[edges] = from; next[edges] = head[target]; head[target] = edges++;
  }
  for (let i = 0; i < count; i++) {
    visit();
    const input = 2 * i, output = input + 1;
    edge(input, output);
    const role = roles[row[i] % grid.plane];
    if (role === 1) { edge(source, input); continue; }
    if (role === 2) { edge(output, sink); continue; }
    for (let side = 0; side < 4; side++) {
      visit();
      const slot = (row[i] + grid.offsets[side]) % grid.plane;
      if (!ids[slot]) continue;
      const adjacent = 2 * (ids[slot] - 1);
      if (roles[slot] === 1) edge(adjacent + 1, input);
      else edge(output, adjacent);
    }
  }
  const parent = new Int32Array(nodes), queue = new Int32Array(nodes);
  let width = 0;
  while (width < minWidth) {
    for (let i = 0; i < nodes; i++) { visit(); parent[i] = -1; }
    parent[source] = -2;
    queue[0] = source;
    let end = 1;
    for (let start = 0; start < end && parent[sink] === -1; start++) {
      for (let e = head[queue[start]]; e !== -1; e = next[e]) {
        visit();
        const target = to[e];
        if (!capacity[e] || parent[target] !== -1) continue;
        parent[target] = e;
        queue[end++] = target;
      }
    }
    if (parent[sink] === -1) break;
    for (let node = sink; node !== source; node = to[parent[node] ^ 1]) {
      visit();
      capacity[parent[node]] = 0;
      capacity[parent[node] ^ 1] = 1;
    }
    width++;
  }
  return width;
}
