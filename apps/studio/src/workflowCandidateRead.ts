import { activeCandidate } from "./workflowPublishedCandidate.ts";
import { assertWorkflowBuildShellReceipt, workflowBuildScopeAt } from "./workflowExecutionInterior.ts";
import { editError } from "../../../packages/agent-tools/src/edit-transaction.ts";
import type { ReadPin } from "./confirmedReadPin.ts";
import { verifyPublishedRun, WorkflowReadRows } from "./workflowReadRows.ts";
import { candidatePageScene } from "./projectSceneProjection.ts";
import { verifyConstructionScope } from "./workflowArtifacts.ts";
import type { ExecutionRow } from "./workflowExecutionStorage.ts";
import type { ConfirmedReadSnapshot } from "./project/confirmedRead.ts";
import { perf } from "./perf.ts";
import { projectCapacity } from "./project/capacity.ts";

const unavailable = () => editError("workflow_candidate_unavailable",
  "This candidate is unavailable in the active workflow. Read workflow.get for the current candidate, or use the committed revision.");
const changed = () => editError("workflow_candidate_changed", "The project or workflow changed during this read. Read workflow.get and retry.");

const candidateShellMarker = (row: ExecutionRow) => row.shellMarker ?? null;

type Overlay = Awaited<ReturnType<typeof buildOverlay>>;
async function buildOverlay(pin: ReadPin, row: ExecutionRow, id: unknown, signal?: AbortSignal) {
  const { snapshot, model } = pin;
  const candidate = activeCandidate(snapshot, row);
  if (candidate.candidateId !== id) throw unavailable();
  const context = model.buildContext;
  const scope = await workflowBuildScopeAt(row.run, candidate.nodeId, snapshot.workflowState, context, snapshot.pageScene.query, candidateShellMarker(row));
  assertWorkflowBuildShellReceipt(row, scope.shell);
  verifyConstructionScope(context, snapshot.workflowState, candidate, scope.plot);
  const scene = candidatePageScene(snapshot.pageScene, candidate.changes, snapshot.pageScene.query.token, signal);
  const changes = candidate.changes.length;
  const capacity = projectCapacity({ size: snapshot.size, expandable: snapshot.head.summary.expandable,
    live: scene.query.blockCount, baseRows: snapshot.pageRoot.blockCount, changes,
    spans: candidate.ownership.reduce((n, p) => n + p.spans.length, 0), full: {
      rows: snapshot.selectedUsage.rows + changes, steps: snapshot.selectedUsage.steps + 1 }, current: {} });
  perf?.count("workflowCandidateOverlays");
  return { scene, capacity, size: snapshot.size, parts: snapshot.parts, regions: snapshot.regions,
    binding: { candidateId: candidate.candidateId, runId: row.run.runId, revision: snapshot.head.generation } };
}

type Presentation = Pick<ReadPin, "model" | "resources">;

function matchPresentation({ model, resources }: Presentation) {
  const { scopeKey, buildContext: { selectionRevision, blockCatalog, templateDataVersion } } = model;
  const { catalog, previews } = resources;
  return (current: Presentation) => current.model.scopeKey === scopeKey &&
    current.model.buildContext.selectionRevision === selectionRevision && current.model.buildContext.blockCatalog === blockCatalog &&
    current.model.buildContext.templateDataVersion === templateDataVersion && current.resources.catalog === catalog && current.resources.previews === previews;
}

/** One slot belongs to the session publication. Saved run rows are immutable inputs to the reducer. */
export class WorkflowCandidateRead {
  private cached?: { row: ExecutionRow; base: ConfirmedReadSnapshot["pageScene"]; matches: ReturnType<typeof matchPresentation>; value: Overlay };
  private rows = new WorkflowReadRows();

  refresh(projectId: string) { return this.rows.refresh(projectId); }
  row(snapshot: ConfirmedReadSnapshot) { return this.rows.matching(snapshot, changed); }

  present(snapshot: ConfirmedReadSnapshot, presentation: Presentation) {
    const hit = this.cached;
    if (hit && (hit.base !== snapshot.pageScene || snapshot.runRead && hit.row !== snapshot.runRead.row || !hit.matches(presentation))) this.cached = undefined;
  }

  async acquire(pin: ReadPin, id: unknown, signal?: AbortSignal) {
    const { snapshot } = pin;
    const row = await this.row(snapshot);
    pin.verify();
    if (!row) throw unavailable();
    const { runVersion } = row.run;
    const invalidate = (error: () => Error) => () => {
      if (this.cached?.row === row) this.cached = undefined;
      return error();
    };
    const stale = invalidate(changed);
    const verify = () => pin.verifyRow(row, stale);
    const durable = () => verifyPublishedRun(snapshot.head, runVersion, verify, stale);
    await verifyPublishedRun(snapshot.head, runVersion, verify, invalidate(unavailable));
    const hit = this.cached;
    if (hit?.row === row && hit.base === snapshot.pageScene && hit.matches(pin) &&
        hit.value.binding.candidateId === id) return { ...hit.value, durable, verify };
    let value: Overlay;
    try { value = await buildOverlay(pin, row, id, signal); }
    catch { signal?.throwIfAborted(); throw unavailable(); }
    verify();
    this.cached = { row, base: snapshot.pageScene, matches: matchPresentation(pin), value };
    return { ...value, durable, verify };
  }
}

const sessions = new WeakMap<object, WorkflowCandidateRead>();
export function sessionCandidateRead(session: object) {
  let reader = sessions.get(session);
  if (!reader) {
    reader = new WorkflowCandidateRead();
    sessions.set(session, reader);
  }
  return reader;
}
