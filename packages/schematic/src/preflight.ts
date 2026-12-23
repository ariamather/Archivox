import type { Position, SceneBlock } from "../../core/src/index.ts";
import type { BlueprintExportFormat, BlueprintImportFormat } from "./exchange.ts";
import type { Vector } from "./exchange-common.ts";
import { measurePlacement, type BlockPage, type Metadata, type PinnedSource, type Placement, type PlacementMode } from "./placement.ts";
import { inputChunks, IO_CHUNK, limit, MiB, outputDigest, type Emit, type Input, type NbtLimits, type Output } from "./nbtStream.ts";

export type { BlockPage, Metadata, PinnedSource, PlacementMode } from "./placement.ts";
export type { Input, Output } from "./nbtStream.ts";

export interface TargetProfile {
  readonly tier: "regular" | "extended";
  readonly streaming: boolean;
  readonly maxResidentBytes: number;
  readonly maxOutputBytes: number;
}
export interface Failure {
  code: string; stage: string; format: string; metric: string;
  actual: number | string; limit: number | string; at?: Position; source?: string; suggestion: string;
  losses?: readonly Loss[];
}
export interface Loss {
  readonly kind: string;
  readonly count: number;
  readonly samples: readonly (Position | string)[];
}
export interface EncodingContext extends Placement {
  readonly format: BlueprintExportFormat;
  readonly source: PinnedSource;
  readonly mode: PlacementMode;
  readonly profile: TargetProfile;
  readonly limits: NbtLimits;
}
export interface Piece {
  readonly name: string;
  readonly origin: Vector;
  readonly size: Vector;
}
export interface PreparedEncoding {
  readonly command?: string;
  readonly volume: number;
  /** Additional working set above page, palette and compression buffers. */
  readonly workingBytes: number;
  readonly pieces?: readonly Piece[];
  readonly losses?: readonly Loss[];
  readonly warnings?: readonly string[];
  readonly nodes?: number;
  /** Emit final bytes (including compression). Report expanded NBT bytes when applicable. */
  write(emit: Emit, signal?: AbortSignal): Promise<number | void>;
}
export interface EncodingPlan extends EncodingContext, PreparedEncoding {
  readonly fingerprint: string;
  readonly revision: string | number;
  readonly peakBytes: number;
  readonly outputBytes: number;
  readonly expandedBytes?: number;
  readonly sha256: string;
  readonly losses: readonly Loss[];
  readonly warnings: readonly string[];
  readonly pieces: readonly Piece[];
}
export type Preflight = { ok: true; plan: EncodingPlan } | { ok: false; error: Failure };
export interface ExportReceipt {
  format: BlueprintExportFormat;
  path: string;
  bytes: number;
  sha256: string;
  offset: Vector;
  losses: readonly Loss[];
  warnings: readonly string[];
  command?: string;
}
export interface DecodedStream extends Metadata {
  readonly warnings: readonly string[];
  readonly pages: AsyncIterable<BlockPage>;
}
export interface DecodedPages extends DecodedStream {
  /** Succeeds only once the page iterator has validated its trailer. */
  verify(): void;
}
export interface DecodeContext {
  readonly input: Input;
  readonly profile: TargetProfile;
  readonly limits: NbtLimits;
  readonly signal?: AbortSignal;
}

const buffers = 2 * MiB;
function formatLimits(format: string, profile: TargetProfile): NbtLimits {
  if (!["regular", "extended"].includes(profile.tier) || typeof profile.streaming !== "boolean" ||
      !Number.isSafeInteger(profile.maxResidentBytes) || !Number.isSafeInteger(profile.maxOutputBytes)) {
    throw new Error("Invalid target profile");
  }
  limit("residentBytes", buffers, profile.maxResidentBytes, "WORKING_SET");
  const large = profile.streaming && (format === "schem" || format === "litematic");
  const max = large ? 128 : profile.streaming && format === "mcpack" ? 256 : 32;
  return { compressed: max * MiB, expanded: (large ? 256 : 32) * MiB, resident: profile.maxResidentBytes - buffers,
    nodes: format === "nbt" ? 1_000_000 : 250_000 };
}

function failure(error: unknown, format: string, stage: string, source: string, signal?: AbortSignal): Failure {
  const e = error as Partial<Failure> | null;
  const code = signal?.aborted ? "CANCELLED" : e?.code === "ENOSPC" ? "OUTPUT_SPACE" :
    typeof e?.code === "string" ? e.code : "FORMAT";
  return { code, format, stage, metric: e?.metric ?? "input", actual: e?.actual ?? String(error),
    limit: e?.limit ?? format, at: e?.at, source, ...(e?.losses && { losses: e.losses }),
    suggestion: e?.suggestion ?? (code === "WORKING_SET" ? "Reduce the selection or use a larger streaming target." :
      code === "LOSSY" ? "Review losses and confirm this export configuration." : "Check the source, placement and format limits.") };
}

function checkRevision(source: PinnedSource, revision: number | string, fingerprint: string) {
  if (source.revision !== revision || source.fingerprint !== fingerprint ||
      (source.currentRevision && source.currentRevision() !== revision)) {
    throw Object.assign(new Error("Source changed during export"), { code: "REVISION_CHANGED" });
  }
}

async function prepare(ctx: EncodingContext): Promise<PreparedEncoding> {
  const { format, document, solidBlocks, mode, limits } = ctx;
  if (format === "schem") return (await import("./spongeStream.ts")).prepareSponge(ctx);
  if (format === "litematic") return (await import("./litematicaRegions.ts")).prepareLitematica(ctx);
  if (format === "mcpack" || format === "mcstructure") return (await import("./bedrockParts.ts")).prepareBedrock(ctx);
  if (format === "nbt") return (await import("./java-structure.ts")).prepareStructure(ctx);
  const { width, height, length } = document.size;
  const volume = width * height * length;
  limit("volume", volume, 1_000_000);
  const workingBytes = solidBlocks * 192 + volume * 8 + ctx.entityBytes * 2;
  limit("workingBytes", workingBytes, limits.resident, "WORKING_SET");
  const blocks: SceneBlock[] = [];
  for await (const page of ctx.pages()) blocks.push(...page.blocks);
  const { encodeBlueprint } = await import("./exchange.ts");
  const result = await encodeBlueprint(format, { ...document, blocks, warnings: [] }, blocks,
    { clearBeforePlace: mode.air === "clear", title: document.title });
  const losses = result.losses ?? result.warnings.filter(w => /未导出|丢失|替换|省略/.test(w))
    .map(w => ({ kind: "conversion", count: 1, samples: [w] }));
  return { volume, losses, warnings: result.warnings, workingBytes: workingBytes + 2 * result.bytes.length,
    write: emit => emit(result.bytes) };
}

async function run(encoding: PreparedEncoding, ctx: EncodingContext, check: () => void, sink?: Output, signal?: AbortSignal) {
  const digest = outputDigest();
  let outputBytes = 0;
  const expandedBytes = await encoding.write(async chunk => {
    for (let i = 0; i < chunk.length; i += IO_CHUNK) {
      signal?.throwIfAborted();
      check();
      const data = chunk.subarray(i, i + IO_CHUNK);
      outputBytes += data.length;
      limit("compressedBytes", outputBytes, ctx.limits.compressed);
      limit("outputBytes", outputBytes, ctx.profile.maxOutputBytes, "OUTPUT_SPACE");
      digest.update(data);
      if (sink) await sink.write(data);
    }
  }, signal);
  signal?.throwIfAborted();
  check();
  if (!outputBytes) throw new Error("Empty blueprint output");
  if (typeof expandedBytes === "number") limit("expandedBytes", expandedBytes, ctx.limits.expanded);
  return { outputBytes, expandedBytes: expandedBytes ?? undefined, sha256: digest.finish() };
}

async function encodingContext(format: BlueprintExportFormat, source: PinnedSource,
  placementMode: PlacementMode, targetProfile: TargetProfile): Promise<EncodingContext> {
  const mode = Object.freeze({ ...placementMode }), profile = Object.freeze({ ...targetProfile });
  if (!source.fingerprint || !["tight", "declared"].includes(mode.box) || !["skip", "clear"].includes(mode.air) ||
      !["strict", "confirmed-lossy"].includes(mode.fidelity)) throw new Error("Invalid source or placement");
  checkRevision(source, source.revision, source.fingerprint);
  const limits = formatLimits(format, profile);
  const placement = await measurePlacement(source, mode, limits.resident);
  const { width, height, length } = placement.document.size;
  if (!profile.streaming) limit("volume", width * height * length, 1_000_000, "STREAMING_REQUIRED");
  limits.resident -= placement.paletteBytes + placement.pageBytes;
  return { ...placement, format, source, mode, profile, limits };
}

/** Explicit opt-in. A failed single-template request never starts a split implicitly. */
export async function preflightStructureParts(source: PinnedSource, mode: PlacementMode,
  profile: TargetProfile, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const ctx = await encodingContext("nbt", source, mode, profile);
  return (await import("./java-structure.ts")).prepareStructureParts(ctx, signal);
}

export async function preflight(format: BlueprintExportFormat, source: PinnedSource,
  placementMode: PlacementMode, targetProfile: TargetProfile): Promise<Preflight> {
  const { revision, fingerprint } = source;
  try {
    const check = () => checkRevision(source, revision, fingerprint);
    const ctx = await encodingContext(format, source, placementMode, targetProfile);
    const { mode, profile, paletteBytes, pageBytes } = ctx;
    const prepared = await prepare(ctx);
    const { losses = [], warnings = [], pieces = [] } = prepared;
    const lost = losses.reduce((sum, item) => sum + item.count, 0);
    if (mode.fidelity === "strict" && lost) {
      const first = losses[0].samples[0];
      throw Object.assign(new Error(losses[0].kind), { code: "LOSSY", metric: "losses", actual: lost, limit: 0, losses,
        at: typeof first === "object" ? first : undefined });
    }
    const peak = buffers + Math.max(ctx.scanBytes, paletteBytes + pageBytes + prepared.workingBytes);
    limit("peakBytes", peak, profile.maxResidentBytes, "WORKING_SET");
    const measured = await run(prepared, ctx, check);
    const peakBytes = peak + (profile.streaming ? 0 : measured.outputBytes * 2);
    limit("peakBytes", peakBytes, profile.maxResidentBytes, "WORKING_SET");
    return { ok: true, plan: Object.freeze({ ...ctx, ...prepared, losses, warnings, pieces, revision, fingerprint, peakBytes, ...measured }) };
  } catch (error) {
    return { ok: false, error: failure(error, format, "preflight", fingerprint) };
  }
}

export async function encodeTo(plan: EncodingPlan, source: PinnedSource, sink: Output, signal?: AbortSignal): Promise<ExportReceipt> {
  try {
    const check = () => {
      checkRevision(plan.source, plan.revision, plan.fingerprint);
      if (source !== plan.source) checkRevision(source, plan.revision, plan.fingerprint);
    };
    signal?.throwIfAborted();
    check();
    const result = await run(plan, plan, check, sink, signal);
    if (result.sha256 !== plan.sha256 || result.outputBytes !== plan.outputBytes) {
      throw Object.assign(new Error("Source replay differs from preflight"), { code: "REVISION_CHANGED" });
    }
    await sink.finish();
    return { format: plan.format, path: "build." + plan.format, bytes: result.outputBytes, sha256: result.sha256,
      offset: plan.document.offset, losses: plan.losses, warnings: plan.warnings, command: plan.command };
  } catch (error) {
    await sink.abort();
    throw Object.assign(new Error(String(error)), failure(error, plan.format, "encode", source.fingerprint, signal));
  }
}

async function decode(format: BlueprintImportFormat, ctx: DecodeContext): Promise<DecodedStream> {
  if (format === "schem") return (await import("./spongeStream.ts")).decodeSpongeStream(ctx, () => decodeSmall(format, ctx));
  if (format === "litematic") return (await import("./litematicaRegions.ts")).decodeLitematicaStream(ctx);
  if (format === "nbt") return (await import("./java-structure.ts")).decodeStructureStream(ctx);
  return decodeSmall(format, ctx);
}

async function decodeSmall(format: BlueprintImportFormat, ctx: DecodeContext): Promise<DecodedStream> {
  const { input, signal, limits } = ctx;
  limit("inputBytes", Number(input.length), Math.min(32 * MiB, limits.compressed));
  limit("residentBytes", Number(input.length) * 2, limits.resident, "WORKING_SET");
  const bytes = new Uint8Array(Number(input.length));
  let offset = 0;
  for await (const chunk of inputChunks(input, limits.compressed, signal)) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const { decodeBlueprint } = await import("./exchange.ts");
  const { blocks, ...document } = await decodeBlueprint(format, bytes);
  async function* pages() {
    for (let i = 0; i < blocks.length; i += 4096) yield { sequence: i / 4096, blocks: blocks.slice(i, i + 4096) };
  }
  return { ...document, pages: pages() };
}

export async function decodeFrom(format: BlueprintImportFormat, input: Input, profile: TargetProfile,
  signal?: AbortSignal): Promise<DecodedPages> {
  const invalid = (error: unknown) => Object.assign(new Error(String(error)), failure(error, format, "decode", "input", signal));
  try {
    signal?.throwIfAborted();
    const limits = formatLimits(format, profile);
    const stream = await decode(format, { input, profile, limits, signal });
    const { width, height, length } = stream.size;
    if (!profile.streaming) limit("volume", width * height * length, 1_000_000, "STREAMING_REQUIRED");
    let complete = false;
    async function* checked() {
      let sequence = 0, total = 0;
      try {
        for await (const page of stream.pages) {
          signal?.throwIfAborted();
          if (page.sequence !== sequence++) throw new Error("Invalid decoded page sequence");
          limit("pageBlocks", page.blocks.length, 4096);
          for (const block of page.blocks) if (block.entity) {
            limit("entityBytes", block.entity.length, MiB, "BLOCK_ENTITY");
            limit("totalEntityBytes", total += block.entity.length, 64 * MiB, "BLOCK_ENTITY");
          }
          yield page;
        }
        signal?.throwIfAborted();
        complete = true;
      } catch (error) { throw invalid(error); }
    }
    return { ...stream, pages: checked(), verify() { if (!complete) throw invalid("Incomplete blueprint"); } };
  } catch (error) { throw invalid(error); }
}
