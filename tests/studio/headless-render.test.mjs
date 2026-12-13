import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { packRenderScene, renderPageSource } from "../../packages/workflow-kernel/src/headlessScene.ts";

test("the Node adapter imports without loading browser, UI or rendering dependencies", () => {
  const entry = new URL("../../apps/cli/render.mjs", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(id, ctx, next) {
      if (/^(three|react|react-dom|playwright|playwright-core)(\\/|$)/.test(id)) throw new Error(id);
      return next(id, ctx);
    } });
    await import(${JSON.stringify(entry)});
  `]);
});

test("binary scene transport preserves sparse pages, large palettes and unaligned entity bytes", () => {
  const blocks = [{ x: 0, y: 0, z: 0, state: "a:first", entity: Uint8Array.of(1, 2, 3) }];
  for (let i = 0; i < 257; i++) {
    blocks.push({ x: 16 + i % 16, y: Math.floor(i / 256), z: Math.floor(i / 16) % 16, state: "b:s" + i });
  }
  blocks.at(-1).entity = Uint8Array.of(4, 5);
  const { header, chunks } = packRenderScene({ size: { width: 32, height: 2, length: 16 }, blocks });
  const actual = [];
  const bytes = Uint8Array.from(Buffer.concat(chunks));
  renderPageSource(header, bytes.buffer).forEachBlock(block => {
    if (block.entity === undefined) delete block.entity;
    actual.push(block);
  });
  assert.deepEqual(actual, blocks);
});
