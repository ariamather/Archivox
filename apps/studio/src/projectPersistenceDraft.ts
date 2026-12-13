import { SceneOverlay, type SceneHistory, type ScenePatch } from "../../../packages/core/src/index.ts";
import type { InspectionSettings } from "../../../packages/project-file/src/inspection.ts";
import type { ProjectHead } from "./projectPersistenceProtocol.ts";
import { admitProjectEdit } from "./projectPersistenceAdmission.ts";
import { sceneProjection } from "./project/capacity.ts";
import { stageProjectPatch } from "./projectWriteSet.ts";

type DraftStep = { opId: string; patch?: ScenePatch; title?: string; inspection?: InspectionSettings };

export function draftTitle(head: ProjectHead, steps: readonly DraftStep[]) {
  return [...steps].reverse().find(step => step.title !== undefined)?.title ?? head.summary.title;
}

type Trial = { overlay: SceneOverlay; lastPatch?: ScenePatch };

export function afterStage<T, R>(result: T | Promise<T>, consume: (value: T) => R): R | Promise<Awaited<R>> {
  if (result instanceof Promise) return result.then(consume) as Promise<Awaited<R>>;
  return consume(result);
}

export class DraftPortability {
  trial?: Trial;
  #tail?: Promise<void>;
  checking = 0;

  /** Common edits publish synchronously. Only a detached verification orders subsequent inputs. */
  submit<T>(run: () => T | Promise<T>, events: { current(): boolean; changed(): void }): T | Promise<T> {
    const result = this.#tail ? this.#tail.then(run) : run();
    if (!(result instanceof Promise)) return result;
    this.checking++;
    const settled = () => {
      if (--this.checking === 0) this.#tail = undefined;
      if (events.current()) events.changed();
    };
    this.#tail = result.then(settled, settled);
    events.changed();
    return result;
  }

  reset() {
    this.trial = undefined;
  }

  take(history: SceneHistory, head: ProjectHead, steps: readonly DraftStep[]): Trial {
    const trial = this.trial;
    this.trial = undefined;
    if (trial) return trial;
    const overlay = new SceneOverlay(history);
    let lastPatch;
    for (const step of steps) {
      if (!step.patch) continue;
      lastPatch = stageProjectPatch(overlay, step.patch);
      sceneProjection(history, lastPatch, { overlay, size: head.summary.size });
    }
    return { overlay, lastPatch };
  }

  check(trial: Trial, queue: { head: ProjectHead; history: SceneHistory; overlay: SceneOverlay; generation: number },
    steps: readonly DraftStep[], title: string, patch?: ScenePatch, inspection?: InspectionSettings) {
    const { head, history, overlay, generation } = queue;
    const priorInspection = [...steps].reverse().find(step => step.inspection)?.inspection;
    return admitProjectEdit(head, history, patch, {
      title, inspection: inspection ?? priorInspection, previousPatch: trial.lastPatch, previousTitle: draftTitle(head, steps),
      previousInspection: priorInspection, previousOverlay: overlay, overlay: trial.overlay, generation: generation + 1,
    });
  }
}
