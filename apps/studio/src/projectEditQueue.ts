import { SceneOverlay, type SceneHistory, type ScenePatch } from "../../../packages/core/src/index.ts";
import { freezeHistoryValue } from "../../../packages/core/src/historySteps.ts";
import { sameSceneHead } from "../../../packages/core/src/renderProtocol.ts";
import type { PendingSceneChange } from "../../../packages/core/src/sceneOverlay.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import { bindColdHistoryHead, preparedHistoryDraft } from "./historyMove.ts";
import type { ProjectLiveReader } from "./projectStore/session.ts";
import { type ProjectLiveScope, checkProjectLiveScope } from "./projectStore/scope.ts";
import {
  saveProjectPatch, type PreparedProjectSave, type ProjectSaveAuthority, type ProjectSaveProgress,
} from "./projectStore/edits.ts";
import { draftPatch, draftTitle, type ProjectDraftChange, type ProjectQueueDraft } from "./projectPersistenceDraft.ts";
import {
  projectHeadToken, sameProjectExpected, type ProjectCommitReceipt, type ProjectHead,
} from "./projectStore/records.ts";
import { admitSceneSave } from "./projectSaveAdmission.ts";
import { matchesSavedHead, ProjectConflictError, ProjectWriteSupersededError, sameProjectScene } from "./projectWriteSet.ts";

export type { ProjectQueueDraft } from "./projectPersistenceDraft.ts";
export const projectEditUpdates = "voxel-project-edit-update";
export const projectEditCapacity = 24;

export type ProjectWinner = ProjectConflictError["current"];
export interface ProjectQueueState {
  pending: number;
  running: boolean;
  unconfirmed: number;
  problem?: string;
  winner?: ProjectWinner;
  confirmedGeneration: number;
}

type Step<M> = {
  draft: ProjectQueueDraft;
  patch?: ScenePatch;
  opId: string;
  title?: string;
  inspection?: InspectionSettings;
  measurement?: M;
  authority: ProjectSaveAuthority;
  progress: ProjectSaveProgress;
};

type QueueEvents<M> = {
  current: () => boolean;
  retainSuccessor?: ProjectLiveScope;
  captureAuthority: (draft: ProjectQueueDraft) => ProjectSaveAuthority;
  changed: () => void;
  sending: (step: Step<M>) => void;
  confirmed: (step: Step<M>, receipt: ProjectCommitReceipt, replayed: boolean, successor?: ProjectLiveReader) => void;
  superseded: () => void;
};

type Capture = Readonly<{
  drafts: readonly ProjectQueueDraft[];
  expected: ReturnType<typeof projectHeadToken>;
  refsDigest: ProjectHead["refsDigest"];
  overlay: ScenePatch["to"];
}>;

export class ProjectEditQueue<M> {
  readonly overlay: SceneOverlay;
  readonly #steps: Step<M>[] = [];
  #running = false;
  #problem?: string;
  #winner?: ProjectWinner;
  #head: ProjectHead;
  #capture?: Capture;

  constructor(head: ProjectHead, readonly history: SceneHistory, readonly events: QueueEvents<M>) {
    this.#head = head;
    this.overlay = new SceneOverlay(history);
  }

  get head() { return this.#head; }
  get size() {
    for (let i = this.#steps.length - 1; i >= 0; i--) {
      const change = this.#steps[i].draft.change;
      if (change?.kind === "append" && change.growth) return change.growth;
    }
    return this.#head.summary.size;
  }
  get pending() { return this.#steps.length; }
  get title() { return draftTitle(this.head, this.#steps); }
  get unconfirmed() { return this.pending; }
  get generation() { return this.#head.generation + this.pending; }
  get state(): ProjectQueueState {
    return { pending: this.pending, running: this.#running, unconfirmed: this.unconfirmed, problem: this.#problem, winner: this.#winner, confirmedGeneration: this.#head.generation };
  }
  get blocked() { return this.#problem ? "dirty" : this.unconfirmed >= projectEditCapacity ? "overflow" : undefined; }

  stage(stage: (scene: SceneOverlay, currentTitle: string) => ScenePatch | undefined, _title: string,
    measurement?: M, verify?: () => void) {
    if (this.blocked) return;
    const title = this.title;
    return this.#stage(() => stage(this.overlay, title), measurement, verify);
  }

  stageInspection(value: InspectionSettings) {
    if (this.blocked) return false;
    const inspection = freezeHistoryValue(structuredClone(value));
    this.#enqueue(this.#accept({ opId: crypto.randomUUID(), inspection }));
    return true;
  }

  stagePreparedMove(patch: ScenePatch, moveTitle: string, verify: () => void, measurement?: M) {
    if (patch.kind !== "move" || this.unconfirmed || this.blocked || this.#running) return;
    const draft = preparedHistoryDraft(patch, this.history);
    if (!draft) throw new Error("工程历史跳转草稿已失效。");
    return this.#stage(() => this.overlay.stagePreparedMove(patch, draft.overlay), measurement, verify, moveTitle);
  }

  #stage(stage: () => ScenePatch | undefined, measurement?: M, verify?: () => void, moveTitle?: string) {
    this.#verifyCurrent();
    verify?.();
    let step: Step<M> | undefined;
    const patch = this.overlay.stageChecked(stage, original => {
      const { change, title } = this.#describe(original, moveTitle);
      step = this.#accept({ opId: crypto.randomUUID(), title, change }, measurement);
      verify?.();
    });
    if (step) this.#enqueue(step);
    return patch;
  }

  #describe(original: PendingSceneChange, moveTitle?: string): { change: ProjectDraftChange; title: string } {
    const before = this.title;
    if (original.kind === "move") {
      const title = moveTitle ?? this.overlay.titleAtVersion(before, original.patch.to.cursor);
      return { title, change: Object.freeze({ ...original, moveTitle: title }) };
    }
    const { from } = original.draft.patch;
    const branchId = from.cursor < from.latestVersion ? crypto.randomUUID() : undefined;
    return { title: original.draft.step.metadata.entry?.title?.after ?? before,
      change: Object.freeze({ ...original, branchId }) };
  }

  #accept(input: ProjectQueueDraft, measurement?: M): Step<M> {
    this.#verifyCurrent();
    const head = { ...this.#head, summary: { ...this.#head.summary, size: this.size } };
    const draft = Object.freeze({ ...input, change: admitSceneSave({ ...input, head }) });
    const authority = this.events.captureAuthority(draft);
    checkProjectLiveScope(authority);
    this.#verifyCurrent();
    const { opId, title, inspection, change } = draft;
    return { draft, opId, title, inspection, patch: draftPatch(change), measurement, authority, progress: {} };
  }

  #enqueue(step: Step<M>) {
    this.#steps.push(step);
    this.#capture = undefined;
  }

  /** Retain the authenticated draft sequence and its current confirmed predecessor for Save Copy. */
  captureDrafts(): readonly ProjectQueueDraft[] {
    this.#verifyCurrent();
    const drafts = Object.freeze(this.#steps.map(step => step.draft));
    this.#capture = { drafts, expected: projectHeadToken(this.#head), refsDigest: this.#head.refsDigest, overlay: this.overlay.head };
    return drafts;
  }

  verifyDrafts(drafts: readonly ProjectQueueDraft[]): void {
    this.#verifyCurrent();
    const original = this.#capture;
    if (original?.drafts !== drafts || !sameProjectExpected(original.expected, this.#head) ||
        original.refsDigest !== this.#head.refsDigest || original.overlay !== this.overlay.head ||
        this.#steps.some((step, index) => drafts[index] !== step.draft)) {
      throw new Error("工程草稿已改变，请重新取得待保存改动。");
    }
  }

  #verifyCurrent() {
    if (!this.events.current()) throw new Error("工程已切换。");
  }

  /** Called for a known newer root, even while a write already sent is being resolved. */
  conflict(winner: ProjectWinner, problem = new ProjectConflictError(winner).message) {
    const minimum = Math.max(this.#head.generation + 1, this.#winner?.generation ?? 0);
    if (winner && winner.generation < minimum) return;
    this.#winner = winner;
    this.#problem = problem;
    this.events.changed();
  }

  /** A domain writer can advance an idle confirmed binding after its own validated receipt. */
  adopt(head: ProjectHead) {
    if (this.unconfirmed || this.#running || head.id !== this.#head.id || head.generation < this.#head.generation ||
        !sameSceneHead(head, this.history.head)) return false;
    if (this.history.isColdBacked && sameProjectScene(this.#head, head)) this.history.adoptColdHead(bindColdHistoryHead(head));
    this.#head = head;
    this.#capture = undefined;
    this.overlay.discard();
    return true;
  }

  async drain(retry = false) {
    if (this.#running || !this.pending || this.#steps[0].progress.superseded || this.#problem && !retry) return;
    this.#running = true;
    this.events.changed();
    try {
      while (this.pending && this.events.current()) {
        const step = this.#steps[0];
        const { opId, authority, progress, draft: { change, inspection } } = step;
        const result = await saveProjectPatch({ head: this.#head, opId, change, inspection, authority,
          retainSuccessor: this.events.retainSuccessor }, progress,
          write => this.#sending(step, write));
        try {
          this.#verifyCurrent();
          this.#confirm(step, result);
        } catch (error) {
          await result.successor?.release().catch(() => {});
          throw error;
        }
        if (this.#problem) break;
      }
    } catch (error) {
      if (!this.events.current()) return;
      if (error instanceof ProjectConflictError) this.conflict(error.current, error.message);
      this.#problem ??= error instanceof Error ? error.message : String(error);
      if (error instanceof ProjectWriteSupersededError) {
        this.#capture = undefined;
        this.events.superseded();
      }
    } finally {
      this.#running = false;
      if (this.events.current()) this.events.changed();
    }
  }

  #sending(step: Step<M>, write: PreparedProjectSave) {
    this.#verifyCurrent();
    if (this.#winner !== undefined && !sameProjectExpected(write.head, this.#winner)) {
      throw new ProjectConflictError(this.#winner);
    }
    this.events.sending(step);
  }

  #confirm(step: Step<M>, { before, head, receipt, replayed, successor }: Awaited<ReturnType<typeof saveProjectPatch>>) {
    const { history } = this;
    if (history.isColdBacked && !matchesSavedHead(before, this.#head)) history.adoptColdHead(bindColdHistoryHead(before));
    if (step.patch) this.overlay.confirm(step.patch, bindColdHistoryHead(head));
    else if (history.isColdBacked) history.adoptColdHead(bindColdHistoryHead(head));
    this.#head = head;
    this.#capture = undefined;
    this.#steps.shift();
    if (this.#winner && (sameProjectExpected(this.#winner, head) || sameProjectExpected(this.#winner, before))) this.#winner = undefined;
    if (this.#winner === undefined) this.#problem = undefined;
    this.events.confirmed(step, receipt, replayed, successor);
    this.events.changed();
  }
}
