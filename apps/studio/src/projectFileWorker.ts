import type { SceneBlock } from "../../../packages/core/src/index";
import { ScenePageRoot } from "../../../packages/core/src/scenePageRoot.ts";
import { ScenePage } from "../../../packages/core/src/scenePage.ts";
import { scenePageKey, type ScenePageSnapshot, type SceneQueryRevision } from "@voxel/core/renderProtocol";
import { decodeProjectFile, encodeProjectFile,
  type PortableProject, type StoredSourceFormat } from "../../../packages/project-file/src/index.ts";
import { blueprintInput, blueprintMetadata, blueprintProfile, planBlueprint, type BlueprintExportFormat,
  type BlueprintExportOptions, type BlueprintImportFormat } from "../../../packages/schematic/src/exchange.ts";
import { decodeFrom, encodeTo, type ExportReceipt, type Failure, type Loss, type PlacementMode } from "../../../packages/schematic/src/preflight.ts";
import { encodeSchematic, MAX_SCHEMATIC_FILE_BYTES, type SchematicDocument } from "../../../packages/schematic/src/index.ts";
import { spongeEntityWarning } from "../../../packages/schematic/src/spongeStream.ts";
import { canonicalDesktopSchematicGzip } from "@voxel-studio/schematic/nbt-limits";
import type { FlatWorldSpec, Stamp, WorldIndex, WorldSink } from "../../../packages/world-save/src/index.ts";

export type WorldFileRequest =
  | { op: "world-file"; path: string; bytes: Uint8Array }
  | { op: "world-region"; path: string }
  | { op: "world-part"; offset: number; bytes: Uint8Array }
  | { op: "world-region-close" };

export type FileRequest =
  | { op: "read"; offset: bigint; length: number }
  | { op: "decoded"; blocks: readonly SceneBlock[] }
  | { op: "page"; sequence: number }
  | { op: "world-page" }
  | { op: "confirm"; losses: readonly Loss[] }
  | { op: "write"; bytes: Uint8Array }
  | WorldFileRequest;

export type FileTask = (
  | { kind: "decode"; bytes: Uint8Array }
  | { kind: "encode"; project: PortableProject }
  | { kind: "encode-world"; title: string; token: SceneQueryRevision; front: Stamp["front"]; preset?: FlatWorldSpec["preset"];
      delivery: { kind: "directory" } | { kind: "zip"; stem: string } }
  | { kind: "decode-blueprint"; format: BlueprintImportFormat; bytes?: Uint8Array; length?: bigint;
      target?: "project" | "site"; canonical?: boolean; desktopGenMc?: true; metadataOnly?: boolean }
  | {
    kind: "encode-blueprint";
    format: BlueprintExportFormat;
    document: Omit<SchematicDocument, "blocks" | "original">;
    blocks?: readonly SceneBlock[];
    options?: BlueprintExportOptions & { box?: PlacementMode["box"]; confirm?: boolean };
    revision?: number;
    fingerprint?: string;
    source?: { format: StoredSourceFormat } & ({ bytes: Uint8Array } | { length: bigint });
  }
) & { port?: MessagePort };

export type FileReply =
  | { kind: "decode"; project: PortableProject }
  | { kind: "encode"; bytes: Uint8Array }
  | { kind: "encode-world"; bytes: Uint8Array<ArrayBuffer>; warnings: string[]; command?: string }
  | { kind: "world-streamed"; index: WorldIndex }
  | { kind: "decode-blueprint"; document: SchematicDocument; canonicalSource?: Uint8Array }
  | { kind: "encode-blueprint"; bytes: Uint8Array; warnings: readonly string[]; command?: string }
  | { kind: "streamed"; receipt: ExportReceipt }
  | { kind: "error"; message: string; failure?: Partial<Failure> };

// One outstanding request. The caller owns the pinned scene, original file and unpublished sink.
function request<T>(port: MessagePort, message: FileRequest) {
  return new Promise<T>((resolve, reject) => {
    port.onmessage = ({ data }) => data.error ? reject(Object.assign(new Error(data.error), { code: data.code })) : resolve(data.value);
    port.postMessage(message);
  });
}

function remoteInput(port: MessagePort, length: bigint) {
  return { length, read: (offset: bigint, size: number) => request<Uint8Array>(port, { op: "read", offset, length: size }) };
}

async function* pages({ blocks, port }: { blocks?: readonly SceneBlock[]; port?: MessagePort }) {
  for (let sequence = 0; ; sequence++) {
    const batch = blocks ? blocks.slice(sequence * 4096, (sequence + 1) * 4096)
      : await request<SceneBlock[]>(port!, { op: "page", sequence });
    if (!batch.length) return;
    yield { sequence, blocks: batch };
  }
}

async function encode(data: Extract<FileTask, { kind: "encode-blueprint" }>): Promise<FileReply> {
  const { format, port, options, revision = 0, fingerprint = "selection" } = data;
  const metadata = data.source && await blueprintMetadata(data.source.format,
    "bytes" in data.source ? data.source.bytes : remoteInput(port!, data.source.length));
  const source = { ...data.document, title: options?.title ?? data.document.title, revision, fingerprint,
    original: metadata?.original, regions: metadata?.regions ?? data.document.regions, pages: () => pages(data) };
  const canConfirm = !!port && options?.confirm;
  const plan = await planBlueprint(format, source, { box: options?.box, air: options?.clearBeforePlace ? "clear" : "skip",
    fidelity: canConfirm ? "confirmed-lossy" : "strict" });
  if (plan.losses.length && !await request<boolean>(port!, { op: "confirm", losses: plan.losses })) {
    throw Object.assign(new Error("已取消有损导出。"), { code: "CANCELLED" });
  }
  if (!port && plan.outputBytes > MAX_SCHEMATIC_FILE_BYTES) throw new RangeError("STREAMING_REQUIRED");
  const bytes = new Uint8Array(port ? 0 : plan.outputBytes);
  let offset = 0;
  const receipt = await encodeTo(plan, source, {
    async write(chunk) {
      if (port) return request<void>(port, { op: "write", bytes: chunk.byteLength === chunk.buffer.byteLength ? chunk : chunk.slice() });
      bytes.set(chunk, offset);
      offset += chunk.length;
    },
    // Publication stays on the caller side, after checking the saved head.
    async finish() {}, async abort() {},
  });
  return port ? { kind: "streamed", receipt } : { kind: "encode-blueprint", bytes, warnings: receipt.warnings, command: receipt.command };
}

async function decode(data: Extract<FileTask, { kind: "decode-blueprint" }>): Promise<FileReply> {
  const { port, bytes, format } = data;
  const input = bytes ? blueprintInput(bytes) : remoteInput(port!, data.length!);
  const { pages, verify, original, ...metadata } = await decodeFrom(format, input, blueprintProfile);
  const blocks: SceneBlock[] = [];
  for await (const page of pages) {
    if (data.metadataOnly) continue;
    if (port) await request(port, { op: "decoded", blocks: page.blocks });
    if (!port || format === "json") blocks.push(...page.blocks);
  }
  verify();
  const entities = (original?.Schematic as { Entities?: unknown[] } | undefined)?.Entities;
  if (data.target === "site" && entities?.length) metadata.warnings = [...metadata.warnings.filter(w => w !== spongeEntityWarning),
    `总装会跳过 ${entities.length} 个普通实体。原蓝图仍可单独导出。`];
  const document = { ...metadata, blocks };
  const source = data.canonical === false ? undefined : document.sourceSpongeVersion === 3
    ? bytes : await encodeSchematic({ ...document, original }, blocks);
  const canonicalSource = data.desktopGenMc && format === "json" && source
    ? await canonicalDesktopSchematicGzip(source) : source;
  return { kind: "decode-blueprint", document: { ...metadata, blocks: port ? [] : blocks }, canonicalSource };
}

function remoteWorldSink(port: MessagePort): WorldSink {
  return {
    file: (path, bytes) => request(port, { op: "world-file", path, bytes }),
    async openRegion(path) {
      await request(port, { op: "world-region", path });
      return {
        write: (offset, bytes) => request(port, { op: "world-part", offset, bytes }),
        close: () => request(port, { op: "world-region-close" }),
      };
    },
    close() {},
  };
}

async function encodeWorld({ title, token, delivery, front, preset = "auto", port }: Extract<FileTask, { kind: "encode-world" }>): Promise<FileReply> {
  const { createMemoryZipSink, writeFlatWorld } = await import("../../../packages/world-save/src/index.ts");
  let root = ScenePageRoot.fromPages([], token);
  for (let snapshot; (snapshot = await request<ScenePageSnapshot | undefined>(port!, { op: "world-page" }));) {
    const after = ScenePage.fromSnapshot(snapshot).seal()!.view;
    root = root.withPages([{ key: scenePageKey(snapshot), before: null, after }], token);
  }
  const spec = { levelName: title, seed: 0n, preset, maxOccupiedBlocks: Infinity };
  const stamps = [{ id: title, root, front }];
  const zip = delivery.kind === "zip" ? createMemoryZipSink(delivery.stem) : undefined;
  const index = await writeFlatWorld(spec, stamps, zip ?? remoteWorldSink(port!));
  return zip ? { kind: "encode-world", bytes: zip.takeBytes(), warnings: [] } : { kind: "world-streamed", index };
}

async function run(data: FileTask): Promise<FileReply> {
  switch (data.kind) {
    case "encode-world": return encodeWorld(data);
    case "decode": return { kind: "decode", project: decodeProjectFile(data.bytes) };
    case "encode": return { kind: "encode", bytes: encodeProjectFile(data.project) };
    case "decode-blueprint": return decode(data);
    case "encode-blueprint": return encode(data);
  }
}

self.onmessage = async ({ data }: MessageEvent<FileTask>) => {
  try {
    const reply = await run(data);
    const bytes = "bytes" in reply ? reply.bytes : "canonicalSource" in reply ? reply.canonicalSource : undefined;
    self.postMessage(reply, { transfer: bytes ? [bytes.buffer as ArrayBuffer] : [] });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = error instanceof Error ? { ...error } as Partial<Failure> : undefined;
    self.postMessage({ kind: "error", message, failure } satisfies FileReply);
  } finally { data.port?.close(); }
};
