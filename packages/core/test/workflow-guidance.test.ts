import assert from "node:assert/strict";
import test from "node:test";
import fixture from "./fixtures/workflow-guidance.json" with { type: "json" };
import builtinHashes from "./fixtures/builtin-guidance-hashes.json" with { type: "json" };
import { builtinGuidanceSkills, defaultNodeDraftFor, historicalBuiltinGuidanceSkills, isBuiltinSkillId,
  resolveNodeGuidanceDraft } from "../src/skills/builtins.ts";
import { assembleGuidance, canonicalGuidance, guidanceBytes, guidanceDigest, guidanceLimits, parseGuidanceFile,
  skillContentHash, validateGuidance, validateGuidanceLibrary, type GuidancePackage, type GuidanceSkill } from "../src/skills/guidance.ts";

const encoder = new TextEncoder();
const parse = (text: string, filename = "庭院.md") => parseGuidanceFile(filename, encoder.encode(text));
const golden = fixture.guidance as GuidancePackage;
function skill(id: string, content = "梁架"): GuidanceSkill {
  return { skillId: id, name: id, description: "", content, contentHash: "a".repeat(64) };
}
const pkg = (skills: GuidanceSkill[] = []): GuidancePackage => ({ nodeId: "plan.plot", additionalInstructions: "", skills });

test("builtins use canonical content hashes and meet body and library limits", async () => {
  assert.equal(builtinGuidanceSkills(), builtinGuidanceSkills());
  const builtins = await builtinGuidanceSkills();
  const skills = builtins.map(({ defaultNodeTypes, ...item }) => item);
  validateGuidanceLibrary(skills);
  assert.deepEqual(Object.fromEntries(skills.map(item => [item.skillId, item.contentHash])), builtinHashes.current);
  for (const item of skills) {
    assert.ok(isBuiltinSkillId(item.skillId));
    assert.equal(item.contentHash, await skillContentHash(item));
    assert.ok(Buffer.byteLength(item.content) >= 1000 && Buffer.byteLength(item.content) <= 2500);
  }
  assert.equal(isBuiltinSkillId("builtin:unknown"), false);
});

test("historical build guidance is immutable and resolves by its released content hash", async () => {
  const historical = await historicalBuiltinGuidanceSkills();
  assert.ok(Object.isFrozen(historical));
  assert.deepEqual(historical.map(({ skillId, contentHash }) => ({ skillId, contentHash })), builtinHashes.historicalVersions);
  const [releasedBuild] = historical;
  assert.equal(releasedBuild.contentHash, builtinHashes.historical["builtin:build-primitives-guide"]);
  const active = await builtinGuidanceSkills();
  for (const version of historical) {
    assert.ok(Object.isFrozen(version));
    assert.equal(version.contentHash, await skillContentHash(version));
    assert.equal(Object.hasOwn(version, "defaultNodeTypes"), false);
    assert.ok(Buffer.byteLength(version.content) >= 1000 && Buffer.byteLength(version.content) <= 2500);
    const nodeType = version.skillId.includes("build") ? "build" : "layout";
    const draft = defaultNodeDraftFor(nodeType, active);
    assert.equal(draft.skills[0].skillId, version.skillId);
    assert.notEqual(draft.skills[0].contentHash, version.contentHash);
    const { skillId, contentHash, name } = version;
    const frozen = resolveNodeGuidanceDraft({ "draft.node": { ...draft, skills: [{ skillId, contentHash, name }] } },
      "draft.node", nodeType, active);
    assert.deepEqual(assembleGuidance("draft.node", frozen, { [contentHash]: version }).skills, [version]);
  }
});

test("default node guidance uses semantic types and yields to any explicit draft", async () => {
  const builtins = await builtinGuidanceSkills();
  const layout = defaultNodeDraftFor("layout", builtins);
  const build = defaultNodeDraftFor("build", builtins);
  assert.deepEqual(layout.skills.map(pin => pin.skillId), ["builtin:plan-primitives-guide"]);
  assert.deepEqual(build.skills.map(pin => pin.skillId), ["builtin:build-primitives-guide"]);
  const empty = { additionalInstructions: "", skills: [] };
  for (const type of ["base", "reference", "brief", "palette", "review"] as const) {
    assert.deepEqual(defaultNodeDraftFor(type, builtins), empty);
  }
  assert.deepEqual(resolveNodeGuidanceDraft({}, "constructor", "layout", builtins), layout);
  assert.deepEqual(resolveNodeGuidanceDraft({ named: empty }, "named", "build", builtins), empty);
  assert.equal(defaultNodeDraftFor("build", builtins).skills.length, 1);
});

test("builtins occupy one of four ordered mount slots", async () => {
  const builtins = await builtinGuidanceSkills();
  const users = await Promise.all(["a", "b", "c", "d"].map(async id => {
    const item = skill(id);
    return { ...item, contentHash: await skillContentHash(item) };
  }));
  const bodies = [...users, ...builtins.map(({ defaultNodeTypes, ...item }) => item)];
  const blobs = Object.fromEntries(bodies.map(item => [item.contentHash, item]));
  const [builtin] = defaultNodeDraftFor("layout", builtins).skills;
  const pins = users.map(({ skillId, contentHash, name }) => ({ skillId, contentHash, name }));
  const draft = { additionalInstructions: "Keep a landing.", skills: [pins[1], builtin, pins[0], pins[2]] };
  const saved = resolveNodeGuidanceDraft({ "plan.plot": draft }, "plan.plot", "layout", builtins);
  const guidance = assembleGuidance("plan.plot", saved, blobs);
  assert.deepEqual(guidance.skills.map(item => item.skillId), ["b", builtin.skillId, "a", "c"]);
  assert.equal(guidance.skills.length, guidanceLimits.mountedSkills);
  validateGuidance(guidance);
  assert.throws(() => validateGuidance(assembleGuidance("plan.plot", { ...saved, skills: [...saved.skills, pins[3]] }, blobs)), /skills/);
});

test("import strips one BOM, normalizes CRLF and CR, and preserves literal text and trailing LF", () => {
  const content = "# 入口\n\t<script>alert(1)</script>\n![](file:///local)\n";
  assert.deepEqual(parse("\ufeff---\rname: \"拱 门\"\r\ndescription: '工匠''s note'\r---\r\n" + content.replaceAll("\n", "\r\n")),
    { name: "拱 门", description: "工匠's note", content });
  assert.deepEqual(parse("正文\n## 小节\n# 第一层\n# 第二层"), { name: "第一层", description: "", content: "正文\n## 小节\n# 第一层\n# 第二层" });
  assert.deepEqual(parse("---\ndescription: 檐口\n---\n正文", "dir/工艺.TxT"), { name: "工艺", description: "檐口", content: "正文" });
  assert.deepEqual(parse("text", "C:\\dir\\two.parts.MD"), { name: "two.parts", description: "", content: "text" });
  assert.equal(parse("# 🏯\n\t🎋").name, "🏯");
});

test("import rejects malformed UTF-8, nontext files, empty bodies, forbidden controls and unsupported frontmatter", () => {
  for (const malformed of [[0xc0, 0x80], [0xe4, 0xb8], [0xed, 0xa0, 0x80], [0xff, 0xfe]]) {
    assert.throws(() => parseGuidanceFile("bad.md", new Uint8Array(malformed)), /UTF-8/);
  }
  for (const filename of ["foo.png", "foo.md.zip", "guide", ".md"]) assert.throws(() => parse("text", filename));
  for (const text of ["", " \n", "a\0b", "a\x1bb", "a\x7fb", "a\x85b", "a\ufeffb", "\ufeff\ufeffok"]) {
    assert.throws(() => parse(text), /nonempty|control/);
  }
  for (const metadata of ["author: me", "name: A\nname: B", "description: a\ndescription: b", " name: nested",
    "name:\n  sub: nested", "description: |\n  first", "name: [one,two]", "name: {sub: value}", "name: &anchor",
    "name: *alias", "name: \"escaped\\nline\"", "name: 'unterminated", "name: \"missing end"]) {
    assert.throws(() => parse("---\n" + metadata + "\n---\nbody"), /frontmatter|UTF-8/);
  }
  assert.throws(() => parse("---\nname: lost\nbody"), /closing/);
});

test("import enforces exact raw-file, body, title and description byte ceilings", () => {
  const prefix = "---\nname: A\n";
  const suffix = "\n---\nB";
  const atLimit = prefix + " ".repeat(65536 - prefix.length - suffix.length) + suffix;
  assert.equal(parse(atLimit).content, "B");
  assert.throws(() => parse(atLimit + " "), /65536/);
  const body = "梁".repeat(5461) + "!";
  assert.equal(encoder.encode(body).length, 16384);
  assert.equal(parse(body).content, body);
  assert.throws(() => parse(body + "!"), /16384/);
  for (const [field, limit] of [["name", 128], ["description", 240]] as const) {
    const value = "木".repeat(Math.floor(limit / 3)) + "a".repeat(limit % 3);
    const input = (text: string) => "---\n" + field + ": " + text + "\n---\n正文";
    assert.equal(parse(input(value))[field], value);
    assert.throws(() => parse(input(value + ".")), new RegExp(String(limit)));
  }
});

test("per-node limits count UTF-8 and complete JSON wire bytes including escape sequences", async () => {
  const instructions = "木".repeat(1365) + "A";
  validateGuidance({ ...pkg(), additionalInstructions: instructions });
  assert.throws(() => validateGuidance({ ...pkg(), additionalInstructions: instructions + "B" }), /4096/);
  const value = pkg([skill("a", '型\n"'.repeat(2400)), skill("b", "A")]);
  value.skills[1].content += "b".repeat(24576 - guidanceBytes(value));
  assert.equal(guidanceBytes(value), 24576);
  assert.equal(Buffer.byteLength(JSON.stringify(value)), 24576);
  validateGuidance(value);
  await guidanceDigest(value);
  value.skills[1].content += "x";
  assert.equal(guidanceBytes(value), 24577);
  assert.throws(() => validateGuidance(value), /24576/);
  await assert.rejects(guidanceDigest(value), /24576/);
});

test("mounted skills are ordered and unique by ID", async () => {
  const skills = ["a", "b", "c", "d"].map(id => skill(id));
  const value = pkg(skills);
  validateGuidance(value);
  assert.notEqual(await guidanceDigest(value), await guidanceDigest(pkg([...skills].reverse())));
  assert.throws(() => validateGuidance(pkg([...skills, skill("e")])), /4/);
  assert.throws(() => validateGuidance(pkg([skills[0], { ...skills[0], contentHash: "b".repeat(64) }])), /duplicate/);

});

test("package validation accepts only the declared plain data fields and normalized strings", () => {
  const value = pkg([skill("a")]);
  const badSkill = (changes: Record<string, unknown>) => ({ ...value, skills: [{ ...value.skills[0], ...changes }] });
  for (const candidate of [null, [], {}, Object.create(value), { ...value, nodeId: "bad node" }, { ...value, nodeId: "_invalid" },
    { ...value, feedback: "unexpected" }, { ...value, skills: new Array(1) }, { ...value, skills: {} },
    { ...value, skills: Object.assign([], { extra: true }) }, { ...value, skills: new (class extends Array {})() },
    Object.defineProperty({ ...value }, "hidden", { value: 1 }), { ...value, [Symbol()]: "not JSON" },
    { ...value, additionalInstructions: "\ud800" }, { ...value, additionalInstructions: "\r\n" },
    { ...value, additionalInstructions: null }, badSkill({ metadata: {} }), badSkill({ skillId: "" }), badSkill({ skillId: "x y" }),
    badSkill({ skillId: "A".repeat(129) }), badSkill({ name: "\n" }), badSkill({ description: "\t" }),
    badSkill({ content: "a\x01" }), badSkill({ content: "a".repeat(16385) }), badSkill({ contentHash: "A".repeat(64) }),
    badSkill({ contentHash: "0".repeat(63) }), badSkill({ contentHash: null })]) {
    assert.throws(() => validateGuidance(candidate as GuidancePackage));
  }
  let reads = 0;
  const accessor = Object.defineProperty({ ...value }, "skills", { get() { ++reads; return []; } });
  assert.throws(() => validateGuidance(accessor), /data field/);
  assert.equal(reads, 0);
});

test("canonical UTF-8 digest matches the shared golden regardless of object key insertion order", async () => {
  const { nodeId, additionalInstructions, skills } = golden;
  const { name, content, description, skillId, contentHash } = skills[0];
  const reordered = { skills: [{ skillId, contentHash, description, content, name }], nodeId, additionalInstructions };
  assert.equal(guidanceBytes(reordered), fixture.guidanceBytes);
  assert.equal(canonicalGuidance(reordered), canonicalGuidance(golden));
  assert.equal(await guidanceDigest(reordered), fixture.guidanceHash);
  assert.equal(await skillContentHash({ description, name, content }), contentHash);
  for (const changes of [{ name: "another" }, { content: content.trimEnd() }, { description: "" }]) {
    assert.notEqual(await skillContentHash({ name, content, description, ...changes }), contentHash);
  }
  assert.notEqual(await guidanceDigest({ ...golden, nodeId: "build.whole" }), fixture.guidanceHash);
  assert.notEqual(await guidanceDigest({ ...golden, additionalInstructions: "" }), fixture.guidanceHash);
});

test("visible library enforces 64 skills and 512 KiB of body text at the exact boundary", () => {
  const library = Array.from({ length: 64 }, (_, i) => skill(String(i), "木".repeat(2730) + "!!"));
  validateGuidanceLibrary(library);
  assert.throws(() => validateGuidanceLibrary([...library, skill("new")]), /64/);
  assert.throws(() => validateGuidanceLibrary([library[0], library[0]]), /duplicate/);
  library[0].content += "x";
  assert.throws(() => validateGuidanceLibrary(library), /524288/);
});
