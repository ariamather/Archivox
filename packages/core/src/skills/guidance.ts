import { invalid, uniqueBy } from "../workflowGeometry.ts";
import { isWorkflowInstance, type WorkflowInstanceId } from "../workflowGraph.ts";
import { asHex } from "../workflowEvidenceId.ts";
import limits from "./limits.json" with { type: "json" };
import { entries, readDigest, record } from "../workflowReplicationValidation.ts";

export interface GuidanceSkill {
  skillId: string;
  contentHash: string;
  name: string;
  description: string;
  content: string;
}
export type GuidancePin = Pick<GuidanceSkill, "skillId" | "contentHash" | "name">;
export type GuidanceNodeDraft = { additionalInstructions: string; skills: GuidancePin[] };
export type GuidancePackage = { nodeId: WorkflowInstanceId; additionalInstructions: string; skills: GuidanceSkill[] };
type SkillText = Pick<GuidanceSkill, "name" | "description" | "content">;

export const guidanceLimits = Object.freeze(limits);
const encoder = new TextEncoder();
// LF and TAB are allowed in bodies. CR is normalized only at the import boundary.
const invalidText = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\ufeff\ud800-\udfff]/u;
const singleLineBreak = /[\t\n\u2028\u2029]/u;

export function assembleGuidance(nodeId: WorkflowInstanceId, draft: GuidanceNodeDraft | undefined,
  blobs: Record<string, GuidanceSkill>): GuidancePackage {
  const skills = (draft?.skills ?? []).map(pin => {
    const blob = blobs[pin.contentHash];
    if (!blob || blob.contentHash !== pin.contentHash || blob.name !== pin.name) {
      throw new Error("找不到已挂载 Skill 的对应版本，请重新挂载后保存。");
    }
    return { ...blob, skillId: pin.skillId, name: pin.name };
  });
  return { nodeId, additionalInstructions: draft?.additionalInstructions ?? "", skills };
}

function textField(input: unknown, path: string, limit: number, multiline: boolean): string {
  if (typeof input !== "string" || invalidText.test(input) || (!multiline && singleLineBreak.test(input))) {
    invalid(path, "expected normalized UTF-8 plain text");
  }
  if (input.length > limit || encoder.encode(input).length > limit) invalid(path, `exceeds ${limit} UTF-8 bytes`);
  return input;
}

function readText(value: Record<string, unknown> | SkillText): SkillText {
  const name = textField(value.name, "skill.name", guidanceLimits.skillNameBytes, false);
  const description = textField(value.description, "skill.description", guidanceLimits.skillDescriptionBytes, false);
  const content = textField(value.content, "skill.content", guidanceLimits.skillContentBytes, true);
  if (!name.trim()) invalid("skill.name", "expected a title");
  if (!content.trim()) invalid("skill.content", "expected a nonempty body");
  // Field order is lexicographic for canonical JSON, independent of the input's key order.
  return { content, description, name };
}

function readSkill(input: unknown, path: string): GuidanceSkill {
  const value = record(input, path, ["skillId", "contentHash", "name", "description", "content"]);
  const { content, description, name } = readText(value);
  const contentHash = readDigest(value.contentHash, `${path}.contentHash`);
  const skillId = textField(value.skillId, `${path}.skillId`, guidanceLimits.skillIdBytes, false);
  if (!skillId || /\s/u.test(skillId)) invalid(`${path}.skillId`, "expected a nonempty identifier without whitespace");
  return { content, contentHash, description, name, skillId };
}

function readArray<T>(value: unknown, path: string, max: number, read: (input: unknown, path: string) => T): T[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid(path, "expected a plain array");
  return entries(value, path, max, read);
}

function readPackage(input: unknown): GuidancePackage {
  const value = record(input, "guidance", ["nodeId", "additionalInstructions", "skills"]);
  const { nodeId } = value;
  if (!isWorkflowInstance(nodeId)) invalid("guidance.nodeId", "unknown workflow node");
  const additionalInstructions = textField(value.additionalInstructions, "guidance.additionalInstructions", guidanceLimits.instructionBytes, true);
  const skills = readArray(value.skills, "guidance.skills", guidanceLimits.mountedSkills, readSkill);
  uniqueBy(skills, skill => skill.skillId, "guidance.skills");
  return { additionalInstructions, nodeId, skills };
}

/** UTF-8 bytes on the wire, including keys, escapes, metadata and array delimiters. Also works for over-budget drafts. */
export function guidanceBytes(pkg: GuidancePackage): number {
  return encoder.encode(JSON.stringify(pkg)).length;
}

export function canonicalGuidance(pkg: GuidancePackage): string {
  const serialized = JSON.stringify(readPackage(pkg));
  if (encoder.encode(serialized).length > guidanceLimits.guidanceBytes) {
    invalid("guidance", `exceeds ${guidanceLimits.guidanceBytes} UTF-8 bytes; shorten instructions or remove a mounted skill`);
  }
  return serialized;
}

export function validateGuidance(pkg: GuidancePackage): void {
  canonicalGuidance(pkg);
}

async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return asHex(new Uint8Array(bytes));
}

export async function guidanceDigest(pkg: GuidancePackage): Promise<string> {
  return sha256(canonicalGuidance(pkg));
}

export async function skillContentHash(skill: SkillText): Promise<string> {
  const value = record(skill, "skill", ["name", "description", "content", "skillId", "contentHash"]);
  return sha256(JSON.stringify(readText(value)));
}

/** Directory quota counts visible skill bodies in UTF-8. Pinned historical versions live outside the directory. */
export function validateGuidanceLibrary(skills: readonly GuidanceSkill[]): void {
  const library = readArray(skills, "library.skills", guidanceLimits.librarySkills, readSkill);
  uniqueBy(library, skill => skill.skillId, "library.skills");
  const bytes = library.reduce((total, skill) => total + encoder.encode(skill.content).length, 0);
  if (bytes > guidanceLimits.libraryContentBytes) invalid("library.skills", `exceeds ${guidanceLimits.libraryContentBytes} content bytes`);
}

function frontmatterScalar(input: string): string {
  const value = input.trim();
  if (value.startsWith('"')) {
    try { return JSON.parse(value) as string; }
    catch { invalid("skill.frontmatter", "invalid quoted text"); }
  }
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/u.test(value)) invalid("skill.frontmatter", "invalid quoted text");
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value && ("[]{}|>!&*".includes(value[0]) || /^(?:-|\?)(?:\s|$)|:\s/u.test(value))) {
    invalid("skill.frontmatter", "expected a single-line text value");
  }
  return value;
}

export function parseGuidanceFile(filename: string, bytes: Uint8Array): SkillText {
  if (typeof filename !== "string" || !/\.(?:md|txt)$/iu.test(filename)) invalid("skill.file", "expected an .md or .txt file");
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > guidanceLimits.skillFileBytes) {
    invalid("skill.file", `expected at most ${guidanceLimits.skillFileBytes} bytes`);
  }
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/gu, "\n"); }
  catch { invalid("skill.file", "invalid UTF-8 encoding"); }
  if (invalidText.test(source)) invalid("skill.file", "unexpected control character or embedded byte order mark");

  const lines = source.split("\n");
  let content = source;
  const metadata: Partial<Pick<SkillText, "name" | "description">> = {};
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end < 0) invalid("skill.frontmatter", "missing closing ---");
    for (const line of lines.slice(1, end)) {
      if (!line.trim()) continue;
      const match = /^(name|description):(?:[ \t]+(.*)|$)$/u.exec(line);
      if (!match) invalid("skill.frontmatter", "expected only top-level name or description");
      const key = match[1] as keyof typeof metadata;
      if (Object.hasOwn(metadata, key)) invalid("skill.frontmatter", `duplicate ${key}`);
      metadata[key] = frontmatterScalar(match[2] ?? "");
    }
    content = lines.slice(end + 1).join("\n");
  }
  const heading = /^#[ \t]+([^\n]+)$/mu.exec(content)?.[1].trim();
  const stem = filename.split(/[\\/]/u).pop()!.replace(/\.(?:md|txt)$/iu, "");
  return readText({ name: metadata.name ?? heading ?? stem, description: metadata.description ?? "", content });
}
