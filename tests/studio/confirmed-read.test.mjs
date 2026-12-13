import assert from "node:assert/strict";
import test from "node:test";
import { matchesConfirmedHead, reachesConfirmedHead } from "../../apps/studio/src/project/confirmedRead.ts";

test("confirmed reads require the same session and project with an exact or superseding head", () => {
  const target = { projectId: "build", generation: 7, revision: 9 };
  const live = { ...target, session: "new-session" };
  assert.equal(reachesConfirmedHead(undefined, "new-session", target), false);
  assert.equal(reachesConfirmedHead(live, "old-session", target), false);
  assert.equal(reachesConfirmedHead(live, "new-session", { ...target, projectId: "other" }), false);
  assert.equal(reachesConfirmedHead(live, "new-session", { ...target, generation: 8 }), false);
  assert.equal(reachesConfirmedHead(live, "new-session", { ...target, revision: 8 }), false);
  assert.equal(matchesConfirmedHead(live, "new-session", target), true);
  const superseded = { ...target, generation: 6, revision: 100 };
  assert.equal(reachesConfirmedHead(live, "new-session", superseded), true);
  assert.equal(matchesConfirmedHead(live, "new-session", superseded), false);
});
