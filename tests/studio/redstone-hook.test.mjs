import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { viteFsUrl } from "../support/test-host.mjs";

test("the circuit hook skips inert inputs and creates one automatic trial per eligible input", {
  skip: !process.env.STUDIO_URL && "Set STUDIO_URL to the Studio Vite server to run the hook in Chromium",
}, async () => {
  const require = createRequire(import.meta.url);
  const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? "playwright");
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    const url = new URL(process.env.STUDIO_URL);
    url.searchParams.set("perf", "1");
    await page.route(url.href, route => route.fulfill({ contentType: "text/html", body: "<div id='probe'></div>" }));
    await page.goto(url.href);
    const coreModule = viteFsUrl(new URL("../../packages/core/src/index.ts", import.meta.url));
    const result = await page.evaluate(async coreModule => {
      const [{ default: React }, { default: ReactDOM }, { useCircuit }, { ScenePageIndex }, { perf }] = await Promise.all([
        import("/@id/react"), import("/@id/react-dom/client"), import("/src/CircuitPanel.tsx"),
        import(coreModule),
        import("/src/perf.ts"),
      ]);
      window.IS_REACT_ACT_ENVIRONMENT = true;
      const root = ReactDOM.createRoot(document.getElementById("probe"));
      let circuit;
      function Probe({ blocks, auto, candidates, token }) {
        circuit = useCircuit(blocks, undefined, auto, 15, candidates, false, token);
        return null;
      }
      const render = (blocks, auto = true, key, candidates, token) => React.act(() => root.render(React.createElement(React.StrictMode,
        null, React.createElement(Probe, { blocks, auto, key, candidates, token }))));
      const command = async args => {
        let result;
        await React.act(async () => { result = await circuit.command(args); });
        return result;
      };
      const count = () => window.__VS_PERF_DATA__.snapshot().counters.redstoneTrial ?? 0;
      const block = state => ({ x: 0, y: 0, z: 0, state });
      const counts = [];
      const emptyCells = [block("minecraft:stone")];
      try {
        await render(emptyCells);
        counts.push(count());
        const originalPreview = circuit.preview === emptyCells;
        await render([block("mod:tripwire")]);
        counts.push(count());
        const inertStatus = await command({ action: "status" });
        const inertUse = await command({ action: "use", cell: emptyCells[0] });
        await command({ action: "reset" });
        counts.push(count());

        const candidate = [block("minecraft:note_block[note=4]")];
        await render(candidate);
        const running = circuit.running;
        const firstTrial = circuit.trial;
        counts.push(count());
        await command({ action: "pause" });
        const paused = await command({ action: "status" });
        const beforeStep = circuit.preview;
        const stepped = await command({ action: "step", ticks: 3 });
        const unchangedPreview = circuit.preview === beforeStep;
        await render(candidate);
        counts.push(count());
        const retained = circuit.trial === firstTrial;

        await render([block("minecraft:oak_door")]);
        const editTrial = circuit.trial;
        const edited = await command({ action: "status" });
        counts.push(count());
        const reset = await command({ action: "reset" });
        counts.push(count());
        const rebuilt = circuit.trial !== editTrial;
        await render(emptyCells);
        const removed = await command({ action: "status" });
        counts.push(count());

        const plate = [block("minecraft:stone_pressure_plate")];
        await render(plate, false, "walk");
        counts.push(count());
        await React.act(() => circuit.walkOver(plate[0]));
        const walked = await command({ action: "status", cells: plate });
        counts.push(count());
        const chest = [block("minecraft:chest")];
        perf.bind(chest, { projectId: "array", revision: 2, generation: 3, editId: 4 });
        await render(chest, true, "initial-candidate");
        const initialCandidate = circuit.enabled;
        counts.push(count());
        const startToken = { projectId: "query", confirmedGeneration: 5, confirmedRevision: 6,
          draftRevision: 6, blockRevision: 6, cursor: 6 };
        const lever = block("minecraft:lever[powered=false]");
        const index = new ScenePageIndex({ forEachBlock: visit => visit(lever) }, startToken);
        const borrow = () => {
          const descriptors = Object.getOwnPropertyDescriptors(index.handle());
          for (const descriptor of Object.values(descriptors)) descriptor.enumerable = false;
          return Object.freeze(Object.defineProperties({}, descriptors));
        };
        const countBeforeQuery = count();
        const query = borrow();
        perf.bind(query, { projectId: "query", revision: 6, generation: 5, editId: 7 });
        await render(query, true, "query", true);
        const queryTrial = circuit.trial;
        index.updateToken({ ...startToken, confirmedGeneration: 8 });
        await render(borrow(), true, "query", true);
        const retainedQueryTrial = queryTrial === circuit.trial;

        const opened = { revision: 6, blockRevision: 6, cursor: 6, latestVersion: 6 };
        const nextToken = { ...startToken, confirmedGeneration: 8, draftRevision: 7, blockRevision: 7 };
        index.applyPatch({ kind: "move", from: opened, to: opened, parts: [], cells: [{
          position: { x: 0, y: 0, z: 0 }, before: { state: lever.state }, after: { state: "minecraft:lever[powered=true]" },
        }] }, nextToken);
        await new Promise(resolve => setTimeout(resolve, 85));
        const expired = await circuit.command({ action: "status" }).then(() => "", error => error.message);
        await render(borrow(), true, "query", true, { projectId: "query", revision: 7, generation: 8, editId: 9 });
        const editedQueryCell = (await command({ action: "status", cells: [lever] })).cells[0].state;
        const rebuiltQueryTrial = circuit.trial !== queryTrial;
        index.rebuild({ forEachBlock: visit => visit(emptyCells[0]) }, { ...nextToken, draftRevision: 8, blockRevision: 8 });
        await render(borrow(), true, "query");
        const inertQuery = (await command({ action: "status" })).status.mode;
        const tokenEvents = window.__VS_PERF_DATA__.snapshot().events.filter(event => event.name === "redstoneTrial" && event.projectId)
          .map(({ projectId, revision, generation, editId, blockCount }) => [projectId, revision, generation, editId, blockCount]);
        return { counts, originalPreview, inertStatus: inertStatus.status.mode, inertUse: inertUse.used, running,
          paused: paused.status.mode, steps: stepped.status.tick - paused.status.tick, unchangedPreview,
          retained, edited: edited.status, reset: reset.status, rebuilt,
          removed: removed.status.mode, walked: walked.cells[0].state, initialCandidate, retainedQueryTrial,
          rebuiltQueryTrial, expired, editedQueryCell, inertQuery, queryTrialCount: count() - countBeforeQuery, tokenEvents };
      } finally {
        await React.act(() => root.unmount());
      }
    }, coreModule);
    assert.deepEqual(result.counts, [0, 0, 0, 1, 1, 2, 3, 3, 3, 4, 5]);
    assert.equal(result.originalPreview, true);
    assert.equal(result.inertStatus, "off");
    assert.equal(result.inertUse, false);
    assert.equal(result.running, true);
    assert.equal(result.paused, "paused");
    assert.equal(result.steps, 3);
    assert.equal(result.unchangedPreview, true);
    assert.equal(result.retained, true);
    assert.equal(result.rebuilt, true);
    assert.deepEqual(result.edited, { mode: "paused", running: false, tps: 20, tick: 1, components: 1, damaged: false });
    assert.deepEqual(result.reset, result.edited);
    assert.equal(result.removed, "off");
    assert.equal(result.walked, "stone_pressure_plate[powered=true]");
    assert.equal(result.initialCandidate, true);
    assert.deepEqual(pageErrors, []);
    assert.equal(result.retainedQueryTrial, true);
    assert.equal(result.rebuiltQueryTrial, true);
    assert.equal(result.expired, "The active redstone trial changed.");
    assert.equal(result.editedQueryCell, "lever[powered=true]");
    assert.equal(result.inertQuery, "off");
    assert.equal(result.queryTrialCount, 2);
    assert.deepEqual(result.tokenEvents, [["array", 2, 3, 4, 1], ["query", 6, 5, 7, 1], ["query", 7, 8, 9, 1]]);
  } finally {
    await browser.close();
  }
});
