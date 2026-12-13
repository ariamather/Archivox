import { SceneOverlay, type SceneHistory, type ScenePatch } from "../../../packages/core/src/index.ts";
import { type InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import { checkDraftText, projectReceiptId, type ProjectCommitReceipt, type ProjectHead } from "./projectPersistenceProtocol.ts";
import { attachOpenedScene } from "./projectPersistenceAdmission.ts";
import { afterStage, DraftPortability, draftTitle } from "./projectPersistenceDraft.ts";
import { preparedDigest, sameProjectScene, stageProjectPatch } from "./projectWriteSet.ts";
import {
  commitPreparedProjectSave, prepareAdmittedDraft, prepareProjectSave, ProjectConflictError, recoverProjectWrite, savedProjectHead,
  type PreparedProjectSave,
} from "./storage.ts";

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
  opId: string;
  patch?: ScenePatch;
  title?: string;
  inspection?: InspectionSettings;
  measurement?: M;
  prepare: () => ReturnType<typeof prepareProjectSave>;
  prepared?: PreparedProjectSave;
};

type QueueEvents<M> = {
  current: () => boolean;
  changed: () => void;
  sending: (step: Step<M>) => void;
  confirmed: (step: Step<M>, receipt: ProjectCommitReceipt, replayed: boolean) => void;
};

export class ProjectEditQueue<M> {
  readonly overlay: SceneOverlay;
  readonly #steps: Step<M>[] = [];
  #running = false;
  #problem?: string;
  #winner?: ProjectWinner;
  #head: ProjectHead;
  readonly #admission = new DraftPortability();

  constructor(head: ProjectHead, readonly history: SceneHistory, readonly events: QueueEvents<M>) {
    this.#head = head;
    this.overlay = new SceneOverlay(history);
  }

  get head() { return this.#head; }
  get pending() { return this.#steps.length; }
  get title() { return draftTitle(this.head, this.#steps); }
  get unconfirmed() { return this.pending + this.#admission.checking; }
  get generation() { return this.#head.generation + this.pending; }
  get state(): ProjectQueueState {
    return { pending: this.pending, running: this.#running, unconfirmed: this.unconfirmed, problem: this.#problem, winner: this.#winner, confirmedGeneration: this.#head.generation };
  }
  get blocked() { return this.#problem ? "dirty" : this.unconfirmed >= projectEditCapacity ? "overflow" : undefined; }

  stage(stage: (scene: SceneOverlay, currentTitle: string) => ScenePatch | undefined, _title: string, measurement?: M) {
    if (this.blocked) return;
    return this.#admission.submit(() => {
      const trial = this.#admission.take(this.history, this.head, this.#steps);
      const before = this.title;
      const patch = stage(trial.overlay, before);
      if (!patch) return;
      const title = patch.kind === "move" ? this.overlay.titleAtVersion(before, patch.to.cursor) : patch.edit.meta?.title?.after ?? before;
      return this.#admit(trial, title, patch, undefined, (opId, prepare) => {
        const published = stageProjectPatch(this.overlay, patch)!;
        this.#steps.push({ opId, prepare, patch: published, title, measurement });
        this.#admission.trial = { overlay: trial.overlay, lastPatch: patch };
        return published;
      });
    }, this.events);
  }

  stageInspection(value: InspectionSettings) {
    if (this.blocked) return false;
    const inspection = structuredClone(value);
    return this.#admission.submit(() => {
      const trial = this.#admission.take(this.history, this.head, this.#steps);
      return this.#admit(trial, draftTitle(this.head, this.#steps), undefined, inspection, (opId, prepare) => {
        this.#steps.push({ opId, prepare, inspection });
        this.#admission.trial = trial;
        return true;
      });
    }, this.events);
  }

  #admit<T>(trial: ReturnType<DraftPortability["take"]>, title: string, patch: ScenePatch | undefined,
    inspection: InspectionSettings | undefined, publish: (opId: string, prepare: Step<M>["prepare"]) => T) {
    const { head, generation } = this;
    checkDraftText(title, patch, inspection);
    const opId = crypto.randomUUID();
    const moveTitle = patch?.kind === "move" ? title : undefined;
    const result = this.pending
      ? afterStage(this.#admission.check(trial, this, this.#steps, title, patch, inspection),
        () => () => this.#prepare(opId, patch, moveTitle, inspection))
      : prepareAdmittedDraft({ head, opId, patch, moveTitle, inspection, projectScene: { head, history: this.history } });
    return afterStage(result, prepare => {
      if (!this.events.current() || this.#problem || this.generation !== generation) {
        throw new Error(this.#problem ?? "工程已改变，请重新编辑。");
      }
      const value = publish(opId, prepare);
      if (this.head !== head) this.#admission.reset();
      return value;
    });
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
    if (this.unconfirmed || this.#running || head.id !== this.#head.id || head.generation < this.#head.generation) return false;
    this.#head = head;
    this.#admission.reset();
    this.overlay.discard();
    return true;
  }

  async drain(retry = false) {
    if (this.#running || !this.pending || this.#problem && !retry) return;
    this.#running = true;
    this.events.changed();
    const verify = () => {
      if (!this.events.current()) throw new Error("工程已切换。");
      if (this.#winner !== undefined) throw new ProjectConflictError(this.#winner);
    };
    try {
      while (this.pending && this.events.current()) {
        const step = this.#steps[0];
        const write = step.prepared ??= await step.prepare();
        const prior = retry ? await recoverProjectWrite(write) : undefined;
        if (!this.events.current()) return;
        let result;
        if (prior) {
          result = { head: savedProjectHead(write, prior), receipt: prior, replayed: true };
        } else {
          verify();
          this.events.sending(step);
          result = await commitPreparedProjectSave(write, verify);
        }
        await this.#validateSuccessor(write, result.receipt);
        if (!this.events.current()) return;
        if (step.patch) this.overlay.confirm(step.patch);
        this.#admission.reset();
        this.#head = result.head;
        attachOpenedScene(this.#head, this.history);
        this.#steps.shift();
        if (this.#winner?.generation === result.head.generation && sameProjectScene(this.#winner, result.head)) this.#winner = undefined;
        if (this.#winner === undefined) this.#problem = undefined;
        this.events.confirmed(step, result.receipt, result.replayed);
        this.events.changed();
        if (this.#problem) break;
        retry = false;
      }
    } catch (error) {
      if (!this.events.current()) return;
      if (error instanceof ProjectConflictError) this.conflict(error.current, error.message);
      this.#problem ??= error instanceof Error ? error.message : String(error);
    } finally {
      this.#running = false;
      if (this.events.current()) this.events.changed();
    }
  }

  #prepare(opId: string, patch?: ScenePatch, moveTitle?: string, inspection?: InspectionSettings) {
    const head = this.#head;
    return prepareProjectSave({ head, opId, patch, moveTitle, inspection, projectScene: { head, history: this.history } });
  }

  async #validateSuccessor(write: PreparedProjectSave, receipt: ProjectCommitReceipt) {
    const { head, patch, expectedEdit } = write;
    // savedProjectHead checks the identities and predecessor before deriving this head.
    const after = receipt.after!;
    const matchesEdit = expectedEdit === undefined ? Boolean(after.headEditId) : after.headEditId === expectedEdit;
    if (receipt.id !== projectReceiptId(head.id, write.opId) || !matchesEdit ||
        after.generation !== head.generation + 1 || after.baseId !== head.baseId ||
        after.revision !== (patch?.to.revision ?? head.revision) ||
        receipt.requestDigest !== await preparedDigest(write)) {
      throw new Error("工程提交回执与待保存改动不匹配。");
    }
  }
}
