import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import type { PartBox, Position, SceneBlock } from "../../../src/index.ts";
import type { MacroSpatialSpec, OwnedSpan, PartOwnershipRecord, WorkflowGuide } from "../../../src/workflow.ts";
import type { ReplicationChecklistItem, ReplicationGeometry, ReplicationLayout, StrictReplicationPack } from "../../../src/workflowReplication.ts";

export const point = (x: number, y: number, z: number): Position => ({ x, y, z });
export const box = (x: number, y: number, z: number, X: number, Y: number, Z: number): PartBox =>
  ({ min: point(x, y, z), max: point(X, Y, Z) });
export const panel = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
export const candidateBox = panel(0.25, 0.25, 0.25, 0.25);
export const size = { width: 95, height: 42, length: 187 };
type FixtureCell = SceneBlock & { group: string };
type Program = "hall" | "landmarks";
const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
export const referenceBytes = (name: string) => readFileSync(new URL(name, import.meta.url));

/** Replays the original checked-in programs with last-write semantics. Runs only trusted fixture code. */
function run(name: Program): FixtureCell[] {
  const blocks = new Map<string, FixtureCell>();
  function block(group: string, x: number, y: number, z: number, state: string) {
    x = Math.round(x); y = Math.round(y); z = Math.round(z);
    if (state === "minecraft:air") blocks.delete(key(x, y, z));
    else blocks.set(key(x, y, z), { group, x, y, z, state });
  }
  function fill(group: string, x: number, y: number, z: number, X: number, Y: number, Z: number, state: string) {
    for (let a = Math.round(x); a <= Math.round(X); a++) for (let b = Math.round(y); b <= Math.round(Y); b++) {
      for (let c = Math.round(z); c <= Math.round(Z); c++) block(group, a, b, c, state);
    }
  }
  function line(group: string, x: number, y: number, z: number, X: number, Y: number, Z: number, state: string) {
    const steps = Math.ceil(Math.max(Math.abs(X - x), Math.abs(Y - y), Math.abs(Z - z)));
    for (let i = 0; i <= steps; i++) {
      const t = steps ? i / steps : 0;
      block(group, x + (X - x) * t, y + (Y - y) * t, z + (Z - z) * t, state);
    }
  }
  function ellipsoid(group: string, x: number, y: number, z: number, rx: number, ry: number, rz: number, state: string) {
    for (let a = Math.round(x - rx); a <= Math.round(x + rx); a++) for (let b = Math.round(y - ry); b <= Math.round(y + ry); b++) {
      for (let c = Math.round(z - rz); c <= Math.round(z + rz); c++) {
        if (((a - x) / rx) ** 2 + ((b - y) / ry) ** 2 + ((c - z) / rz) ** 2 <= 1) block(group, a, b, c, state);
      }
    }
  }
  const voxel = `const voxel = {
    block: (...args) => write.block(groupName, ...args),
    box: (...args) => write.fill(groupName, ...args),
    line: (...args) => write.line(groupName, ...args),
    ellipsoid: (...args) => write.ellipsoid(groupName, ...args)
  };`;
  runInNewContext(`${voxel}\n${read("common.js")}\n${read(`${name}.js`)}`, { write: { block, fill, line, ellipsoid } }, { timeout: 5000 });
  return [...blocks.values()];
}

function hallLabel({ group, x, y, z, state }: FixtureCell) {
  if (group === "arcade") {
    if (y <= 6 && state.includes("_stairs")) return "hall-stairs";
    if (y >= 7 && y <= 19 && z >= 121 && z <= 124) return "hall-posts";
    if (y === 25 && z <= 125) return "hall-arcade-roof";
    if (y >= 19 && y <= 24 && z <= 124) return "hall-porch";
  }
  if (group === "shell") {
    if (y === 6 && x >= 19 && x <= 75 && z >= 122 && z <= 123) return "hall-facade";
    if (x >= 19 && x <= 31 && y >= 7 && y <= 30 && z >= 122 && z <= 138) return "hall-tower";
  }
  return `hall-other-${group}`;
}

function pavilionLabel({ group, x, y, z, state }: FixtureCell) {
  if (group === "pavilion") {
    if (y >= 20 && y <= 26 && Math.abs(x - 47) <= 6 && Math.abs(z - 21) <= 6) return "pavilion-roof";
    if (y >= 7 && y <= 14 && state === "minecraft:red_terracotta") return "pavilion-posts";
  }
  if (group === "pbase") {
    if (z >= 33 && state.includes("_stairs")) return "pavilion-stairs";
    if (y === 5 && state === "minecraft:polished_diorite") return "pavilion-platform";
  }
  return `pavilion-other-${group}`;
}

export const hallProgram = () => run("hall").map(block => ({ ...block, group: hallLabel(block) }));
export const pavilionProgram = () => run("landmarks").map(block => ({ ...block, group: pavilionLabel(block) }));

/** An explicit fixture repair of the three reference discrepancies in the original hall program. */
export function correctedHall(cells: readonly FixtureCell[]): FixtureCell[] {
  const blocks = new Map<string, FixtureCell>();
  for (const block of cells) {
    const { group, x, y, z } = block;
    if (group === "hall-arcade-roof" || group === "hall-posts" && (x < 40 || x > 54) ||
        group === "hall-stairs" && (x < 40 || x > 54)) continue;
    blocks.set(key(x, y, z), block);
  }
  for (let x = 32; x <= 62; x++) for (let z = 120; z <= 130; z++) {
    const y = 25 + Math.min(z - 120, 130 - z);
    blocks.set(key(x, y, z), { x, y, z, state: "minecraft:dark_prismarine", group: "hall-arcade-roof" });
  }
  return [...blocks.values()];
}

export function partRecord(guideId: string, spans: OwnedSpan[] = []): PartOwnershipRecord {
  return { partId: `part-${guideId}`, guideId, engineVersion: "scoped_v2", seed: 0, inputHash: "saved-program-replay", historyMarker: "replay", spans };
}

export function ownershipFromCells(cells: readonly FixtureCell[]): PartOwnershipRecord[] {
  const parts = new Map<string, PartOwnershipRecord>();
  for (const { group, x, y, z, state } of [...cells].sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x)) {
    let part = parts.get(group);
    if (!part) { part = partRecord(group); parts.set(group, part); }
    const previous = part.spans.at(-1);
    if (previous && previous.state === state && previous.start.y === y && previous.start.z === z && previous.start.x + previous.length === x) {
      previous.length++;
    } else part.spans.push({ start: point(x, y, z), state, length: 1, priority: 0, under: [] });
  }
  return [...parts.values()];
}

export function guide(id: string, kind: WorkflowGuide["kind"], boxes: PartBox[], roofProfile?: WorkflowGuide["roofProfile"]): WorkflowGuide {
  return { guideId: id, name: id, kind, boxes, ...(roofProfile && { roofProfile }) };
}

function check(checkId: string, geometry: ReplicationGeometry, expected: ReplicationChecklistItem["expected"],
  guideIds: string[], refBox: ReplicationChecklistItem["refBox"]): ReplicationChecklistItem {
  return { checkId, label: checkId, priority: "P0", layer: "layout", refId: "front", refBox, expected, guideIds, geometry };
}

export const hallPack: StrictReplicationPack = {
  mode: "strict",
  datum: { origin: point(47, 3, 117), front: "-z", blocksPerMeter: 1 },
  references: [{ refId: "front", source: "Archivox synthetic hall elevation, ref-front.png",
    sha256: "ab9b0322de4fd3d58eac7ecd4e4249e5ed3bc0e416b49ad1139cff08a9276b8b", width: 700, height: 393, facing: "-z" }],
  checklist: [
    check("pitched-portico", { kind: "roofForm", roof: "hall-arcade-roof" }, { kind: "enum", value: "gable" },
      ["hall-arcade-roof"], panel(0.34, 0.39, 0.16, 0.1)),
    check("independent-posts", { kind: "columnCount", columns: "hall-posts" }, { kind: "count", value: 2 },
      ["hall-posts"], panel(0.34, 0.5, 0.17, 0.28)),
    check("narrow-stair", { kind: "stairWidthRatio", stairs: "hall-stairs", facade: "hall-facade" },
      { kind: "ratio", value: 0.26, tolerance: 0.05 }, ["hall-stairs", "hall-facade"], panel(0.36, 0.77, 0.1, 0.07)),
    check("tower-proportion", { kind: "towerRatio", tower: "hall-tower" }, { kind: "ratio", value: 1.85, tolerance: 0.12 },
      ["hall-tower"], panel(0.22, 0.31, 0.11, 0.47)),
    check("porch-projection", { kind: "porchProtrusion", porch: "hall-porch", facade: "hall-facade" }, { kind: "enum", value: "protruding" },
      ["hall-porch", "hall-facade"], panel(0.34, 0.45, 0.17, 0.32)),
  ],
  overrides: [],
};

export function hallLayout(wrong = false): ReplicationLayout {
  const macro: MacroSpatialSpec = { front: "-z", storeys: [], guides: [
    guide("hall-mass", "mass", [box(7, 3, 117, 87, 39, 184)]),
    wrong ? guide("hall-arcade-roof", "roof", [box(32, 25, 122, 62, 25, 125)]) :
      guide("hall-arcade-roof", "roof", [box(32, 25, 120, 62, 30, 130)], { style: "gable", ridgeAxis: "x", pitch: 1, eaveY: 25 }),
    guide("hall-posts", "shell", (wrong ? [32, 42, 52, 62] : [42, 52]).map(x => box(x, 7, 122, x, 19, 124))),
    guide("hall-stairs", "foundation", [wrong ? box(33, 3, 117, 61, 6, 122) : box(40, 3, 117, 54, 6, 122)]),
    guide("hall-facade", "shell", [box(19, 6, 122, 75, 6, 122)]),
    guide("hall-tower", "shell", [box(19, 7, 122, 31, 30, 138)]),
    guide("hall-porch", "shell", [box(32, 19, 121, 62, 24, 124)]),
  ] };
  return { macro, budgets: [], camera: { refId: "front", eye: point(47, 18, 70), target: point(47, 18, 130),
    fov: 42, referenceBaseline: 0.83, anchors: [{ anchorId: "threshold", reference: { x: 0.42, y: 0.77 }, world: point(47, 6, 122) }] } };
}

export const pavilionPack: StrictReplicationPack = {
  mode: "strict",
  datum: { origin: point(47, 3, 35), front: "+z", blocksPerMeter: 1 },
  references: [{ refId: "front", source: "Archivox synthetic pavilion elevation, ref-114.png",
    sha256: "444618e2a60e2ed8190a95d795c4bcbde426aad4bf0cc72fd8d3b4c3c07ec2a3", width: 600, height: 450, facing: "+z" }],
  checklist: [
    check("hip-roof", { kind: "roofForm", roof: "pavilion-roof" }, { kind: "enum", value: "hip" },
      ["pavilion-roof"], panel(0.25, 0.35, 0.29, 0.17)),
    check("octagonal-posts", { kind: "columnCount", columns: "pavilion-posts" }, { kind: "count", value: 8 },
      ["pavilion-posts"], panel(0.26, 0.49, 0.24, 0.17)),
    check("narrow-platform-entry", { kind: "stairWidthRatio", stairs: "pavilion-stairs", facade: "pavilion-platform" },
      { kind: "ratio", value: 0.22, tolerance: 0.04 }, ["pavilion-stairs", "pavilion-platform"], panel(0.13, 0.63, 0.13, 0.14)),
    { checkId: "eave-count", label: "Roof tier count", refId: "front", refBox: panel(0.25, 0.35, 0.29, 0.17), priority: "P1",
      layer: "build", expected: { kind: "count", value: 1 }, guideIds: ["pavilion-roof"] },
  ],
  overrides: [{ overrideId: "approved-double-eave", name: "Double eave adaptation", checkId: "eave-count",
    reason: "Keep the alternate double-eaved design used for this construction replay.", expected: { kind: "count", value: 2 } }],
};

export function pavilionLayout(): ReplicationLayout {
  const columns = Array.from({ length: 8 }, (_, index) => {
    const angle = (index + 0.5) * Math.PI / 4;
    const x = 47 + Math.round(6.7 * Math.cos(angle)), z = 21 + Math.round(6.7 * Math.sin(angle));
    return box(x, 7, z, x, 14, z);
  });
  return { budgets: [], camera: { refId: "front", eye: point(47, 15, 75), target: point(47, 15, 21),
    fov: 40, anchors: [], referenceBaseline: 0.76 }, macro: { front: "+z", storeys: [], guides: [
    guide("pavilion-mass", "mass", [box(32, 3, 6, 62, 28, 36)]),
    guide("pavilion-roof", "roof", [box(41, 20, 15, 53, 26, 27)], { style: "hip", ridgeAxis: "x", pitch: 1, eaveY: 21 }),
    guide("pavilion-posts", "shell", columns),
    guide("pavilion-stairs", "foundation", [box(45, 3, 33, 49, 5, 35)]),
    guide("pavilion-platform", "foundation", [box(36, 5, 10, 58, 5, 32)]),
  ] } };
}
