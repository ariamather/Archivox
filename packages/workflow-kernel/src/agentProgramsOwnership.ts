import { adjacentOwnershipSpans as joins, indexSpan, lastMatchingLayer, ownedSpanAt, rowKey, sameUnder, sortSpanRow, spanEnd, spanTouchesPart, type SpanRows } from "./workflowOwnershipRanges.ts";
import { assertShellReviewBase, finalizeShellConflict, permittedPositions, shellOwners } from "./workflowShellDiff.ts";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import type { OwnedSpan, PartOwnershipRecord, WorkflowCandidate } from "../../core/src/workflow.ts";
import { blockTemplate, editTemplateBlock } from "../../mod-resources/src/block-templates.ts";
import { hashReplicationBytes } from "../../core/src/workflowReplicationEvidence.ts";
import type { TemplateIntent } from "./agentProgramsV2Templates.ts";
import { connectedBlockState } from "../../mod-resources/src/state-connections.ts";
import { horizontalOffsets } from "../../mod-resources/src/state-rotation.ts";
import { assertOccupiedCopycatByte } from "../../mod-resources/src/template-profiles.ts";
import { AIR } from "@voxel-studio/schematic/nbt";
import { compareBuildPositions as order, buildPositionKey, containsBuildPosition } from "./buildInspection.ts";
import { appendIndexed, compareWorkflowText } from "../../core/src/workflowGeometry.ts";
import { assertProgramWrite, expandedProgramExtent, programLimits, programWriteLimit, validBuildPosition } from "./agentProgramsModel.ts";
import { WorkflowCompileError, workflowEngineLimits, workflowWriteTarget, type WorkflowCompileDiagnostic, type CompileWorkflowCandidateRequest, type workflowBudget, type workflowMaterials } from "./agentProgramsV2Model.ts";

type Layer = OwnedSpan["under"][number];
type Draft = { position: Position; layers: Layer[]; apertureId?: string; guarded?: true; replacement?: true };
type Intent = { kind: "place"; state: string; priority: number; template?: TemplateIntent } | { kind: "clearOwn" } |
  { kind: "carve"; apertureId?: string; priority: number };
type GuardedIntent = Exclude<Intent, { kind: "carve" }> | { kind: "carve"; apertureId: string; priority: number };

const last = (layers: readonly Layer[]) => layers[layers.length - 1];
const copyPosition = ({ x, y, z }: Position): Position => ({ x, y, z });
const unownedLayer = (block?: SceneBlock): Layer[] => [{ state: block?.state ?? AIR }];

function rejectWrite(skip: boolean, error: () => Error): undefined {
  if (!skip) throw error();
}

function assertRoomForLayer(layers: readonly Layer[], location: string): void {
  if (layers.length >= workflowEngineLimits.layers) throw new RangeError(`Too many ownership layers at ${location}.`);
}

function ownershipLayers(partId: string, span: OwnedSpan): Layer[] {
  return [...span.under, { state: span.state, partId, priority: span.priority }];
}

/** Returns an isolated cell editor that enforces ownership and produces a complete candidate delta. */
export function createWorkflowOwnership(
  request: CompileWorkflowCandidateRequest, materials: ReturnType<typeof workflowMaterials>, budget: ReturnType<typeof workflowBudget>,
) {
  const { scope, scene, partId } = request;
  const owns = (layer: Layer) => layer.partId === partId;
  const ownedByOthers = (layer: Layer) => !owns(layer);
  const sameState = (first?: string, second?: string) => materials.compare(first) === materials.compare(second);
  const baseline = request.shellBaseline;
  const review = baseline?.source;
  const { guide: target, contains: insideGuide } = workflowWriteTarget(request);
  const reserved = request.phase === "interior" ? scene.interior?.clearances.flatMap(area => area.boxes) ?? [] : [];
  const base = new Map<string, SceneBlock>();
  for (const block of scope.blocks) {
    budget.visit();
    base.set(buildPositionKey(block), block);
  }
  const lock = scene.shellLock;
  if (baseline) {
    assertShellReviewBase(request.phase, scene, baseline);
  }
  const locked = new Set(lock?.partIds);
  const isShell = review && shellOwners(review, scene, request);
  let importedShell: ReturnType<typeof shellOwners> | undefined;
  const insidePermit = permittedPositions(scene, budget.visit);
  const permits = new Map(scene.interior?.permits.map(permit => [permit.apertureId, permit]));
  if (scene.ownership.length > workflowEngineLimits.records || permits.size !== (scene.interior?.permits.length ?? 0)) {
    throw new RangeError("Invalid workflow ownership or aperture count.");
  }
  if (locked.has(partId)) throw new WorkflowCompileError(`Part ${partId} is shell locked.`,
    { reason: "ownership_conflict", stage: "validation", nodeId: request.nodeId, partId });
  const records = new Map<string, PartOwnershipRecord>();
  const indexed: SpanRows = new Map();
  const changes = new Map<string, Draft>();
  const templateIntents = new Map<string, TemplateIntent>();
  const protectedEdits = new Set<string>();
  let ownershipBytes = 0;
  let ownedCells = 0;
  let spanCount = 0;
  function countCells(span: OwnedSpan) {
    ownedCells += span.length;
    if (ownedCells > programLimits.maxBlocks) throw new RangeError("Too many workflow ownership cells.");
  }
  function countSpan(owner: string, span: OwnedSpan) {
    if (++spanCount > workflowEngineLimits.spans) throw new RangeError("Too many workflow ownership spans.");
    ownershipBytes += 48 + owner.length + span.state.length + (span.entityHash?.length ?? 0);
    for (const layer of span.under) ownershipBytes += 24 + layer.state.length + (layer.partId?.length ?? 0);
    if (ownershipBytes > workflowEngineLimits.ownershipBytes) throw new RangeError("Workflow ownership exceeds its byte budget.");
  }
  for (const record of scene.ownership) {
    if (review && record.partId === partId && record.guideId !== request.guideId) throw new Error("The part belongs to another guide.");
    if (records.has(record.partId)) throw new Error(`Duplicate ownership record for ${record.partId}.`);
    records.set(record.partId, record);
    for (const value of record.spans) {
      budget.visit();
      if (!Number.isInteger(value.length) || value.length < 1 || spanEnd(value) > programLimits.maxPlotAxis ||
          !validBuildPosition(value.start) ||
          !Number.isSafeInteger(value.priority) || value.under.length >= workflowEngineLimits.layers) {
        throw new RangeError("Invalid workflow ownership span.");
      }
      countCells(value);
      countSpan(record.partId, value);
      indexSpan(indexed, record.partId, value);
    }
  }
  for (const row of indexed.values()) {
    budget.visit();
    sortSpanRow(row);
    for (let i = 1; i < row.length; i++) {
      if (spanEnd(row[i - 1].span) > row[i].span.start.x) throw new Error("Overlapping visible workflow ownership spans.");
    }
  }

  function ownershipError(position: Position, message: string, reason: WorkflowCompileDiagnostic["reason"] = "protected_position") {
    return new WorkflowCompileError(message, { reason, stage: "program", nodeId: request.nodeId, partId, position: copyPosition(position) });
  }

  function writeBoundaryError(position: Position, error: unknown) {
    return error instanceof RangeError ? ownershipError(position, error.message) : error;
  }

  let extent = { ...scope.projectBounds.max };
  const checkWorkflowExtent = scope.expandable && !request.standalone;
  const limit = request.standalone ? programWriteLimit(scope) : undefined;
  function canWrite(position: Position, skipOutside = true): boolean {
    try { assertProgramWrite(scope, position, limit); }
    catch (error) { if (skipOutside && error instanceof RangeError) return false; throw writeBoundaryError(position, error); }
    return true;
  }

  function originalLayers(entry: ReturnType<typeof ownedSpanAt>, before?: SceneBlock): Layer[] {
    return entry ? ownershipLayers(entry.partId, entry.span) : unownedLayer(before);
  }

  function releaseOwnLayers(layers: readonly Layer[]): Layer[] {
    const remaining = layers.filter(ownedByOthers);
    return remaining.length ? remaining : unownedLayer();
  }

  const isLockedLayer = (layer: Layer) => !!layer.partId && locked.has(layer.partId);
  const shellLayer = (layers: readonly Layer[]) => lastMatchingLayer(layers, isLockedLayer);

  function hasImportedShellLayer(layers: readonly Layer[], position: Position): boolean {
    if (lock || !scene.importedShellMarker) return false;
    const classify = importedShell ??= shellOwners("imported_shell", scene, request);
    return layers.some(layer => !/^(?:minecraft:)?(?:air|cave_air|void_air)$/u.test(layer.state) && classify(layer.partId, position));
  }

  function set(draft: Draft, template?: TemplateIntent): void {
    const key = buildPositionKey(draft.position);
    if (!changes.has(key) && changes.size >= programLimits.maxChanges) {
      throw new RangeError(`A workflow candidate can touch at most ${programLimits.maxChanges} distinct cells.`);
    }
    if (checkWorkflowExtent) extent = expandedProgramExtent(extent, draft.position);
    // Reinstating the shell through this part's overlay releases its claim, including during draft repair.
    if (review && !template && last(draft.layers).partId === partId) {
      const below = draft.layers.at(-2);
      if (below && isShell?.(below.partId, draft.position) &&
          sameState(below.state, last(draft.layers).state)) {
        draft = { position: draft.position, layers: draft.layers.slice(0, -1) };
      }
    }
    changes.set(key, draft);
    if (template) templateIntents.set(key, template);
    else templateIntents.delete(key);
  }

  function replace(): void {
    if (!request.replacePart) return;
    for (const row of indexed.values()) for (const { partId: owner, span } of row) {
      budget.visit();
      const { start } = span;
      if (!spanTouchesPart(span, owner, partId)) continue;
      const layers = ownershipLayers(owner, span);
      for (let x = start.x; x < spanEnd(span); x++) {
        budget.visit();
        const position = { ...start, x };
        const key = buildPositionKey(position);
        const before = base.get(key);
        if (!canWrite(position) || !insideGuide(position)) continue;
        if (span.entityHash !== undefined) {
          if (!before?.entity || !blockTemplate(before.state, scope.templateDataVersion) || !sameState(before.state, span.state)) {
            throw new Error("Cannot replace a missing or externally changed template at (" + key + ").");
          }
        } else if (before?.entity !== undefined || !sameState(before?.state, last(layers).state)) {
          protectedEdits.add(key);
          if (!shellLayer(layers) && !(review && owner !== partId)) set({ position, layers: unownedLayer(before) });
          continue;
        }
        set({ position, layers: releaseOwnLayers(layers), replacement: true });
      }
    }
  }

  let lastValidPlacement: string | undefined;
  function placementLayer({ state, priority }: Extract<Intent, { kind: "place" }>): Layer {
    if (state !== lastValidPlacement) {
      assertOccupiedCopycatByte(state);
      lastValidPlacement = state;
    }
    return { state, partId, priority };
  }

  function assertAperture(apertureId: string) {
    const permit = permits.get(apertureId);
    if (!permit || request.phase !== "interior" || !lock || scene.interior?.baseMarker !== lock.baseMarker ||
        permit.baseMarker !== lock.baseMarker || !locked.has(permit.hostPartId) || !records.has(permit.hostPartId)) {
      throw new Error(`Invalid or stale aperture permit ${apertureId}.`);
    }
    return permit;
  }

  function apertureFor(position: Position, intent: Intent, visible: Layer, shell?: Layer, draft?: Draft) {
    if (intent.kind !== "carve" || intent.apertureId === undefined) return;
    const key = buildPositionKey(position);
    const permit = assertAperture(intent.apertureId);
    if (!permit.boxes.some(box => containsBuildPosition(box, position))) {
      throw new RangeError(`Position (${key}) is outside aperture ${intent.apertureId}.`);
    }
    if (shell?.partId !== permit.hostPartId || materials.compare(shell.state) === AIR ||
        visible.partId !== permit.hostPartId && draft?.apertureId !== intent.apertureId) {
      throw new Error(`Aperture ${intent.apertureId} does not match the visible locked host at (${key}).`);
    }
    return permit;
  }

  function reservedForCirculation(position: Position, state: string, meter: boolean) {
    const block = state.split("[", 1)[0];
    if (target?.kind === "stair" && block.endsWith("_stairs")) return false;
    if (target?.kind === "opening" && block.endsWith("_door")) return false;
    return reserved.some(box => { if (meter) budget.visit(); return containsBuildPosition(box, position); });
  }

  function plan(position: Position, intent: Intent, writableOnly = false, guarded: boolean | "group" = false): Draft | undefined {
    budget.write();
    if (!canWrite(position, writableOnly)) return;
    if (!insideGuide(position)) {
      return rejectWrite(writableOnly, () => ownershipError(position, `Position (${buildPositionKey(position)}) falls outside target guide ${request.guideId}.`));
    }
    if (checkWorkflowExtent) expandedProgramExtent(scope.projectBounds.max, position);
    if (intent.kind === "place" && reservedForCirculation(position, guarded === "group" ? AIR : intent.state, guarded === "group")) {
      return rejectWrite(writableOnly, () => ownershipError(position, `Position (${buildPositionKey(position)}) is reserved for circulation.`));
    }
    const key = buildPositionKey(position);
    const before = base.get(key);
    const draft = changes.get(key);
    const original = ownedSpanAt(indexed, position);
    const layers = draft?.layers ?? originalLayers(original, before);
    const visible = last(layers);
    const shell = shellLayer(layers);
    const permit = apertureFor(position, intent, visible, shell, guarded ? undefined : draft);
    const releaseBuried = intent.kind === "clearOwn" && original?.span.entityHash && visible.partId === original.partId &&
      original.span.under.some(owns);
    const reviewEntity = !guarded && before?.entity && isShell?.(original?.partId, position);
    const refuseProtectedEdit = (message: string) =>
      rejectWrite((writableOnly || Boolean(request.replacePart)) && !permit, () => ownershipError(position, `Position (${key}) contains ${message}.`));
    if (!reviewEntity && (before?.entity !== undefined || original?.span.entityHash !== undefined) &&
        !((original?.partId === partId || releaseBuried) && original?.span.entityHash && before?.entity && blockTemplate(before.state, scope.templateDataVersion))) {
      return refuseProtectedEdit("a protected block entity");
    }
    const stale = !draft && visible.partId && !sameState(before?.state, visible.state);
    if (protectedEdits.has(key) || stale) {
      return refuseProtectedEdit("a user edit or stale ownership");
    }
    if (guarded && intent.kind === "place" && (shell || hasImportedShellLayer(layers, position))) {
      return rejectWrite(writableOnly, () => ownershipError(position, `Position (${key}) is part of a locked or imported shell.`));
    }
    const shellTarget = !guarded && isShell?.(visible.partId, position);
    if (!permit && shellTarget && intent.kind !== "clearOwn") {
      const layer = intent.kind === "place" ? placementLayer(intent) : { partId, state: AIR, priority: 0 };
      if (materials.compare(visible.state) === layer.state && !(intent.kind === "place" && intent.template)) return;
      // The final diff exempts named apertures. Only an explicit, validated carve may open one.
      if (insidePermit(visible.partId, position)) {
        return rejectWrite(writableOnly, () => ownershipError(position, `Position (${key}) is shell locked. Use its approved aperture ID.`));
      }
      assertRoomForLayer(layers, "a shell cell");
      return { position, layers: [...layers.filter(ownedByOthers), layer] };
    }
    if (intent.kind === "carve" && !permit) {
      if (!review) throw new Error("Removing shell cells requires an aperture permit.");
      if (visible.state === AIR) return;
      if (visible.partId !== partId) throw ownershipError(position, `Cannot remove another part at (${key}).`, "ownership_conflict");
      return { position, layers: [...layers.slice(0, -1), { ...visible, state: AIR }] };
    }
    if (intent.kind === "clearOwn") {
      if (!layers.some(owns)) return;
      return { position, layers: releaseOwnLayers(layers) };
    }
    if (intent.kind === "carve") {
      if (draft && draft.apertureId === intent.apertureId && visible.state === AIR) return { ...draft };
      const beneath = draft?.apertureId === intent.apertureId ? layers.slice(0, -1) : layers;
      assertRoomForLayer(beneath, "an aperture");
      return { position, apertureId: intent.apertureId,
        layers: [...beneath, { state: AIR, partId, priority: intent.priority }] };
    }
    if (shell && !review && !draft?.apertureId) {
      return rejectWrite(writableOnly, () => ownershipError(position, `Position (${key}) is shell locked by ${shell.partId}.`));
    }
    if (visible.partId === partId) {
      if (intent.priority < (visible.priority ?? 0)) return;
      return { position, apertureId: draft?.apertureId, layers: [...layers.slice(0, -1), placementLayer(intent)] };
    }
    if (visible.partId) {
      if (request.replacePart && original?.partId !== partId) return;
      if (intent.priority === visible.priority) {
        return rejectWrite(writableOnly, () => ownershipError(position, `Equal-priority ownership conflict at (${key}) with ${visible.partId}.`, "ownership_conflict"));
      }
      if (intent.priority < (visible.priority ?? 0)) return;
    } else if (materials.compare(visible.state) !== AIR && !draft) {
      if (request.replacePart) return;
      if (!request.allowOverwriteUnowned) {
        if (writableOnly || materials.compare(visible.state) === intent.state) return;
        throw ownershipError(position, `Position (${key}) contains an unowned block. Authorize an overlay before replacing it.`);
      }
    }
    assertRoomForLayer(layers, "a cell");
    return { position, layers: [...layers.filter(ownedByOthers), placementLayer(intent)] };
  }

  function write(position: Position, intent: Intent): void {
    const draft = plan(position, intent);
    if (draft) set(draft, intent.kind === "place" ? intent.template : undefined);
  }

  /** Physical primitives use ordinary ownership and named carve rights, even in a shell review job. */
  function writeGuarded(position: Position, intent: GuardedIntent): void {
    const draft = plan(position, intent, false, true);
    if (draft) set({ ...draft, guarded: true });
  }

  /** Conditional edits skip protected cells but propagate budget and invalid-state failures. */
  function placeIfWritable(position: Position, state: string, priority: number): boolean {
    const draft = plan(position, { kind: "place", state, priority }, true);
    if (!draft) return false;
    set(draft);
    return true;
  }

  function writeGroup(items: readonly { position: Position; intent: Intent }[]): void {
    const plans = items.map(({ position, intent }) => plan(position, intent));
    for (const draft of plans) if (!draft) return;
    for (const draft of plans) set(draft!);
  }

  function protectedDomain(position: Position, required = true): boolean {
    budget.visit();
    if (!canWrite(position, !required)) return false;
    if (insideGuide(position, budget.visit)) {
      if (checkWorkflowExtent) expandedProgramExtent(scope.projectBounds.max, position);
      return true;
    }
    rejectWrite(!required, () => ownershipError(position, `Position (${buildPositionKey(position)}) falls outside target guide ${request.guideId}.`));
    return false;
  }

  function protectedVisible(position: Position) {
    budget.visit();
    const key = buildPositionKey(position), draft = changes.get(key), before = base.get(key);
    const original = ownedSpanAt(indexed, position);
    const visible = draft ? last(draft.layers) : last(originalLayers(original, before));
    return { key, draft, before, visible, state: materials.compare(draft ? visible.state : before?.state),
      template: templateIntents.has(key) || before?.entity !== undefined || original?.span.entityHash !== undefined };
  }

  function protectedAir(position: Position): boolean {
    const { template, draft, before, state } = protectedVisible(position);
    return !template && state === AIR && (!draft?.replacement || materials.compare(before?.state) === AIR);
  }

  function protectedStamp(position: Position): object | undefined {
    budget.visit();
    // Drafts are replaced rather than mutated. An absent draft reads the immutable base snapshot.
    const key = buildPositionKey(position), draft = changes.get(key);
    if (draft?.replacement) throw new Error(`Protected opening at (${key}) was affected by replacePart.`);
    return draft;
  }

  function assertProtectedPlacement(position: Position, state: string | ((actual: string) => boolean), priority: number): string {
    const { key, template, visible, state: actual } = protectedVisible(position);
    if (template || visible.partId !== partId || visible.priority !== priority ||
        !(typeof state === "string" ? actual === state : state(actual))) {
      throw new Error(`Protected placement changed at Y=${position.y}, world (${key}).`);
    }
    return actual;
  }

  /** Preflight each placement against the same draft, then apply all accepted placements together. */
  function writeProtectedGroup(items: Iterable<{
    position: Position; state: string; optional?: boolean; settled?: (accepted: boolean) => void;
  }>, priority: number, account?: (layers: number) => void): void {
    const plans: Draft[] = [];
    let layers = 0, newCells = 0, nextExtent = extent;
    for (const { position, state, optional = false, settled } of items) {
      const key = buildPositionKey(position);
      if (templateIntents.has(key) || base.get(key)?.entity !== undefined || ownedSpanAt(indexed, position)?.span.entityHash !== undefined) {
        if (optional) { settled?.(false); continue; }
        throw ownershipError(position, `Position (${key}) contains a protected block entity.`);
      }
      const draft = plan(position, { kind: "place", state, priority }, optional, "group");
      if (!draft && optional) { settled?.(false); continue; }
      if (!draft) throw new Error(`Required protected placement was blocked at Y=${position.y}, world (${key}).`);
      plans.push(draft);
      account?.(draft.layers.length);
      layers += draft.layers.length;
      if (layers > 524_288) throw new RangeError("Protected placement exceeds the ownership planning budget.");
      if (!changes.has(key) && changes.size + ++newCells > programLimits.maxChanges) {
        throw new RangeError(`A workflow candidate can touch at most ${programLimits.maxChanges} distinct cells.`);
      }
      if (checkWorkflowExtent) nextExtent = expandedProgramExtent(nextExtent, position);
      settled?.(true);
    }
    for (const draft of plans) { budget.visit(); set({ ...draft, guarded: true }); }
  }

  function read(position: Position): string {
    budget.visit();
    const key = buildPositionKey(position);
    const draft = changes.get(key);
    return materials.compare(draft ? last(draft.layers).state : base.get(key)?.state);
  }

  function connect(): void {
    if (!request.autoConnect || !changes.size) return;
    const domain = new Map<string, Position>();
    const horizontal = (position: Position) => Object.values(horizontalOffsets).map(offset => ({
      x: position.x + offset.x, y: position.y, z: position.z + offset.z,
    }));
    const nearby = (position: Position) => [position, ...horizontal(position)];
    const add = (position: Position) => {
      budget.visit();
      const key = buildPositionKey(position);
      if (!canWrite(position) || protectedEdits.has(key) || !insideGuide(position, budget.visit)) return;
      const original = base.get(key);
      const entry = ownedSpanAt(indexed, position);
      if (original?.entity !== undefined || templateIntents.has(key) || entry?.span.entityHash !== undefined) return;
      const draft = changes.get(key);
      const layers = draft?.layers ?? originalLayers(entry, original);
      const visible = last(layers);
      if (!owns(visible) || !review && shellLayer(layers) && !draft?.apertureId ||
          !draft && !sameState(original?.state, visible.state)) return;
      domain.set(key, position);
    };
    for (const draft of changes.values()) {
      // Scoped structural writes may connect their own cells, without proposing edits outside that scope.
      if (draft.guarded) add(draft.position);
      else for (const position of nearby(draft.position)) {
        add(position);
        add({ ...position, y: position.y - 1 });
      }
    }
    let queue = [...domain.values()].sort(order);
    while (queue.length) {
      budget.check();
      const next = new Map<string, Position>();
      const pending: Draft[] = [];
      for (const position of queue) {
        budget.visit();
        const newState = connectedBlockState(position, read(position), read, materials.fullCube);
        if (!newState) continue;
        const key = buildPositionKey(position);
        const draft = changes.get(key);
        const layers = draft?.layers ?? originalLayers(ownedSpanAt(indexed, position), base.get(key));
        pending.push({ position, apertureId: draft?.apertureId,
          layers: [...layers.slice(0, -1), { ...last(layers), state: materials.normalize(newState, false) }] });
        const dependents = [...nearby(position), { ...position, y: position.y - 1 }];
        for (const dependent of dependents) {
          const key = buildPositionKey(dependent);
          if (domain.has(key)) next.set(key, dependent);
        }
      }
      for (const draft of pending) { budget.write(); set(draft); }
      queue = [...next.values()].sort(order);
    }
  }

  async function finish(inputHash: string) {
    const observed: NonNullable<WorkflowCandidate["baseTemplateEntities"]> = {};
    const entityChanges = new Map<string, { baseEntityHash?: string; entityHash?: string }>();
    const touchedRows = new Map<string, number[]>();
    const outputSpans = new Map<string, OwnedSpan[]>();
    const affected = new Set<string>();
    const delta: SceneBlock[] = [];
    const summary = { added: 0, removed: 0, replaced: 0 };
    let active = false;
    ownershipBytes = 0;
    ownedCells = 0;
    spanCount = 0;
    function addSpan(owner: string, span: OwnedSpan): void {
      const spans = outputSpans.get(owner) ?? [];
      const previous = spans.at(-1);
      if (joins(previous, span)) {
        previous.length += span.length;
        return;
      }
      spans.push(span);
      outputSpans.set(owner, spans);
    }
    const sorted = [...changes.values()].sort((a, b) => order(a.position, b.position));
    for (const { position, layers } of sorted) {
      budget.visit();
      const key = buildPositionKey(position);
      const original = base.get(key);
      const before = materials.compare(original?.state);
      const visible = last(layers);
      const owner = ownedSpanAt(indexed, position), baseEntityHash = owner?.span.entityHash;
      if (baseEntityHash) {
        if (!original?.entity || before !== materials.compare(owner.span.state) || await hashReplicationBytes(original.entity) !== baseEntityHash) {
          throw new Error("The owned template contains an external edit at (" + key + ").");
        }
        // A shell entity's transfer is represented by its signed before/after diff, while ordinary templates retain their owner.
        if (visible.partId === owner.partId || !isShell?.(owner.partId, position)) observed[key] = { partId: owner.partId, entityHash: baseEntityHash };
      }
      let entity: Uint8Array | undefined;
      // A buried release changes only the under stack of the surviving template.
      let entityHash = visible.partId !== partId && visible.partId === owner?.partId ? baseEntityHash : undefined;
      const template = templateIntents.get(key);
      if (template) {
        budget.check();
        const authored = await editTemplateBlock({ ...position, state: template.state }, template.edit, scope.templateDataVersion);
        if (!authored.entity || materials.compare(authored.state) !== visible.state) throw new Error("Template materialization disagrees with its shell.");
        entity = authored.entity;
        entityHash = await hashReplicationBytes(entity);
      }
      if (before !== materials.compare(visible.state) || entityHash !== baseEntityHash) {
        const state = materials.compare(visible.state) === AIR ? AIR : visible.state;
        delta.push({ ...copyPosition(position), state, ...(entity && { entity }) });
        const beforeHash = baseEntityHash ?? (review && original?.entity ? await hashReplicationBytes(original.entity) : undefined);
        if (entityHash || beforeHash) entityChanges.set(key, { ...(beforeHash && { baseEntityHash: beforeHash }), ...(entityHash && { entityHash }) });
        if (before === AIR) summary.added++;
        else if (state === AIR) summary.removed++;
        else summary.replaced++;
      }
      const id = rowKey(position);
      appendIndexed(touchedRows, id, position.x);
      if (visible.partId) addSpan(visible.partId, { start: position, length: 1, state: visible.state,
        priority: visible.priority ?? 0, under: layers.slice(0, -1), ...(entityHash && { entityHash }) });
      const prior = originalLayers(owner, original);
      if (layers.some(owns) || prior.some(owns)) active = true;
      if (!sameUnder(prior, layers)) {
        for (const layer of [...prior, ...layers]) if (layer.partId) affected.add(layer.partId);
      }
    }
    for (const [key, row] of indexed) {
      const touched = touchedRows.get(key) ?? [];
      let cursor = 0;
      for (const { partId: owner, span } of row) {
        budget.visit();
        let x = span.start.x;
        const end = spanEnd(span);
        while (cursor < touched.length && touched[cursor] < x) cursor++;
        while (cursor < touched.length && touched[cursor] < end) {
          const next = touched[cursor++];
          if (x < next) addSpan(owner, { ...span, start: { ...span.start, x }, length: next - x });
          x = next + 1;
        }
        if (x < end) addSpan(owner, { ...span, start: { ...span.start, x }, length: end - x });
      }
    }
    if (base.size + summary.added - summary.removed > programLimits.maxBlocks) {
      throw new RangeError("The workflow candidate exceeds the local block limit.");
    }
    const ids = new Set([...records.keys(), ...outputSpans.keys()]);
    if (active) {
      ids.add(partId);
      affected.add(partId);
    }
    if (ids.size > workflowEngineLimits.records) throw new RangeError("Too many workflow ownership records.");
    const ownership = [...ids].sort(compareWorkflowText).map(owner => {
      const spans: OwnedSpan[] = [];
      for (const span of (outputSpans.get(owner) ?? []).sort((a, b) => order(a.start, b.start))) {
        budget.visit();
        countCells(span);
        const prior = spans.at(-1);
        if (joins(prior, span)) {
          prior.length += span.length;
        } else {
          countSpan(owner, span);
          spans.push({ start: copyPosition(span.start), length: span.length, state: span.state, priority: span.priority,
            under: span.under.map(({ state, partId, priority }) => ({ state, ...(partId !== undefined && { partId }),
              ...(priority !== undefined && { priority }) })), ...(span.entityHash && { entityHash: span.entityHash }) });
        }
      }
      const record = records.get(owner);
      if (owner === partId && active) return { partId, guideId: request.guideId, engineVersion: request.engine,
        seed: request.seed, inputHash, historyMarker: request.baseMarker, spans };
      if (!record) throw new Error(`Missing ownership metadata for ${owner}.`);
      const { partId: storedPart, guideId, engineVersion, seed, inputHash: hash, historyMarker } = record;
      return { partId: storedPart, guideId, engineVersion, seed, inputHash: hash, historyMarker, spans };
    });
    return { entityChanges, ...(Object.keys(observed).length && { baseTemplateEntities: observed }), changes: delta, ownership, summary, affectedPartIds: [...affected].sort(compareWorkflowText) };
  }

  replace();
  return { write, writeGuarded, assertAperture, placeIfWritable, writeGroup, read, connect, finish, insideGuide,
    protectedDomain, protectedAir, protectedStamp, assertProtectedPlacement, writeProtectedGroup,
    finalize: <Id extends string>(candidate: WorkflowCandidate<Id>) => finalizeShellConflict(candidate, base, scene, request.phase, baseline, budget) };
}
