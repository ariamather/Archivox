import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";

async function until(label, check) {
  const until = Date.now() + 25_000;
  do {
    const value = await check();
    if (value) return value;
    await wait(80);
  } while (Date.now() < until);
  throw new Error("Timed out waiting for " + label);
}

export async function setFile(cdp, selector, path) {
  const { root } = await cdp.command("DOM.getDocument");
  const { nodeId } = await cdp.command("DOM.querySelector", { nodeId: root.nodeId, selector });
  assert(nodeId, selector);
  await cdp.command("DOM.setFileInputFiles", { nodeId, files: [path] });
}

// The same ordinary workbench controls run in Chrome and the packaged WebView2.
export async function exerciseCreate(cdp, jar, capture) {
  const literal = JSON.stringify;
  const evaluate = expression => cdp.evaluate(expression);
  async function click(selector, label) {
    await until(label ?? selector, () => evaluate(`(() => {
      const candidates = [...document.querySelectorAll(${literal(selector)})];
      const button = candidates.find(el => el.getClientRects().length && !el.disabled &&
        (${literal(label ?? null)} === null || el.textContent.trim() === ${literal(label ?? null)}));
      if (!button) return false;
      button.click(); return true;
    })()`));
  }
  async function fill(selector, value) {
    await until(selector, () => evaluate(`(() => {
      const el = document.querySelector(${literal(selector)});
      if (!el || el.disabled || !el.getClientRects().length) return false;
      const select = el.tagName === "SELECT";
      if (select && ![...el.options].some(o => o.value === ${literal(value)} && !o.disabled)) return false;
      const prototype = select ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value").set.call(el, ${literal(value)});
      el.dispatchEvent(new Event(select ? "change" : "input", { bubbles: true }));
      return true;
    })()`));
  }
  async function inspect(x, y, z) {
    await click(".side-tabs button", "结构");
    await evaluate(`(() => { const form = document.querySelector(".coordinate-form"); const details = form.closest("details");
      if (!details.open) details.querySelector("summary").click(); })()`);
    for (const [name, value] of Object.entries({ x, y, z })) await fill('.coordinate-form [name="' + name + '"]', String(value));
    await click(".coordinate-form button", "查看");
    await until("inspect coordinates", () => evaluate(`document.querySelector(".inspect-section .section-heading").textContent.includes(${literal("X " + x + " · Y " + y + " · Z " + z)})`));
  }
  const stateText = () => evaluate(`document.querySelector(".block-detail > code")?.textContent`);
  const saved = () => until("project saved", () => evaluate(`document.querySelector(".save-status")?.textContent.includes("已存于本机")`));
  await saved();
  await click(".side-tabs button", "材料");
  await click(".mod-resources summary");
  await setFile(cdp, 'input[aria-label="选择模组 JAR"]', jar);
  await until("643 Create resources", () => evaluate(`document.querySelector(".mod-catalog-file")?.textContent.includes("643")`));
  const search = 'input[aria-label="搜索模组方块"]';
  const option = (area, name) => area + ' select[name="' + name + '"]';
  await fill(search, "create:shaft");
  await click('button[data-block-id="create:shaft"]');
  await fill(option(".mod-resources", "axis"), "z");
  await click(".mod-resources button", "用作画笔");
  await inspect(1, 2, 1);
  await click(".block-actions button", "放置");
  await saved();
  const shaftAlongZ = "create:shaft[axis=z,waterlogged=false]";
  assert.equal(await stateText(), shaftAlongZ);
  const before = capture && await capture();
  await fill(option(".inspect-section", "axis"), "x");
  assert.equal(await stateText(), shaftAlongZ, "editing the draft must not write");
  await click(".inspect-section button", "应用到当前方块");
  await saved();
  assert.equal(await stateText(), "create:shaft[axis=x,waterlogged=false]");
  if (before) assert.notDeepEqual(await capture(), before, "changing a shaft axis must change the rendered canvas");
  await click('button[aria-label="撤销"]');
  await saved();
  assert.equal(await stateText(), shaftAlongZ);

  await inspect(2, 1, 7);
  const original = await stateText();
  assert.match(original, /waterlogged=true/);
  assert.equal(await evaluate(`document.querySelector('.inspect-section select[name="waterlogged"]') === null`), true);
  await fill(option(".inspect-section", "half"), "top");
  await click(".inspect-section button", "应用到当前方块");
  await saved();
  assert.equal(await stateText(), original.replace("half=bottom", "half=top"));
  await click('button[aria-label="撤销"]');
  await saved();
  assert.equal(await stateText(), original);
  await click('button[aria-label="重做"]');
  await saved();
  assert.equal(await stateText(), original.replace("half=bottom", "half=top"));

  await click(".side-tabs button", "材料");
  await fill(search, "create:copycat_panel");
  await click('button[data-block-id="create:copycat_panel"]');
  await until("dynamic model placeholder", () => evaluate(`document.querySelector(".mod-catalog-selection")?.textContent.includes("占位预览")`));
  await fill(search, "create:andesite_pillar");
  await click('button[data-block-id="create:andesite_pillar"]');
  assert.deepEqual(await evaluate(`[...document.querySelector('.mod-catalog-selection select[name="axis"]').options].map(o => o.value).filter(Boolean).sort()`), ["x", "y", "z"]);
}

export async function verifyReopenedCatalog(cdp) {
  await until("restored catalog", () => cdp.evaluate(`document.querySelector(".mod-catalog-file")?.textContent.includes("643")`));
}
