import { propertyToken } from "../../mod-resources/src/blockstates.ts";
import { isNamespacedBlockId } from "../../mod-resources/src/resource-values.ts";
import { samePosition } from "../../core/src/workflowGeometry.ts";
import { coordinateKey, sameEntity } from "../../core/src/sceneOverlay.ts";
import type { Position, SceneBlock } from "../../core/src/index.ts";
import { editTemplateBlock, isTemplateTurn, readTemplateBlock, type TemplateBlock, type TemplateEdit } from "../../mod-resources/src/block-templates.ts";
import { checkScope, checkWriteMask, contains, inEditMask, readEditBinding, readEditRecord, readEditText, readPosition,
  requireSelection, ScopedEditError, type EditBinding, type ScopedEditContext } from "./index.ts";

export interface TemplateEditRequest extends EditBinding {
  kind: "template";
  operationId: string;
  position: Position;
  edit: TemplateEdit;
}

export type TemplateEditDiff = {
  operationId: string;
  position: Position;
  changed: number;
  before: TemplateBlock & { state: string };
  after: TemplateBlock & { state: string };
};

const token = /^[a-z0-9_]{1,128}$/;

function fields(value: unknown, maximum: number, allowed: (key: string) => boolean): [string, unknown][] {
  const entries = Object.entries(readEditRecord(value, "预期为对象。"));
  if (entries.length > maximum || entries.some(([key]) => key === "__proto__" || !allowed(key))) throw new TypeError("模板请求包含无效字段。");
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

function text(value: unknown, size: number, accepts?: (value: string) => boolean) {
  const message = "模板请求包含无效的文字取值。";
  const entry = readEditText(value, size, message);
  if (accepts && !accepts(entry)) throw new TypeError(message);
  return entry;
}

export function readTemplateEdit(value: unknown): TemplateEdit {
  const edit: TemplateEdit = {};
  for (const [key, field] of fields(value, 3, (name) => ["properties", "cells", "turns"].includes(name))) {
    if (key === "turns") {
      if (!isTemplateTurn(field)) throw new TypeError("旋转值必须是 -1、1 或 2。");
      edit.turns = field;
    } else if (key === "properties") {
      const entries = fields(field, 16, (name) => token.test(name));
      if (entries.length) edit.properties = Object.fromEntries(entries.map(([name, entry]) => [name, text(entry, 128, value => propertyToken.test(value))]));
    } else {
      const entries = fields(field, 8, (name) => token.test(name));
      if (entries.length) edit.cells = Object.fromEntries(entries.map(([slot, entry]) => {
        const cell = fields(entry, 3, (name) => ["enabled", "itemId", "material"].includes(name));
        if (!cell.length) throw new TypeError("模板部件需要至少一项改动。");
        return [slot, Object.fromEntries(cell.map(([name, option]) => {
          if (name === "enabled") {
            if (typeof option !== "boolean") throw new TypeError("部件占用值必须是布尔值。");
            return [name, option];
          }
          return [name, name === "itemId" ? text(option, 256, isNamespacedBlockId) : text(option, 512)];
        }))];
      }));
    }
  }
  if (!Object.keys(edit).length) throw new TypeError("模板请求需要至少一项改动。");
  return edit;
}

export function parseTemplateEditRequest(value: unknown): TemplateEditRequest {
  const request = readEditRecord(value, "无效的模板改动请求。");
  if (request.kind !== "template") throw new TypeError("无效的改动类型。");
  return { ...readEditBinding(request), kind: "template", position: readPosition(request.position, "position"), edit: readTemplateEdit(request.edit) };
}

function selectedBlock(context: ScopedEditContext, position: Position): SceneBlock {
  const selection = requireSelection(context);
  if (!contains(selection, position) || !inEditMask(context.selectionMask, coordinateKey(position))) {
    throw new ScopedEditError("range-outside-selection");
  }
  const { scene } = context;
  const block = scene.blockAt ? scene.blockAt(position) : scene.blocks().find((candidate) => samePosition(candidate, position));
  if (!block) throw new Error("所选坐标没有方块。");
  return block;
}

async function describe(block: SceneBlock, dataVersion?: number) {
  const template = await readTemplateBlock(block, dataVersion);
  if (!template) throw new Error("该方块没有可用的模板。");
  return { ...template, state: block.state };
}

export async function readSelectedTemplate(context: ScopedEditContext, value: unknown) {
  const position = readPosition(value, "position");
  const block = selectedBlock(context, position);
  return {
    projectId: context.projectId, generation: context.generation, selectionRevision: context.selectionRevision,
    position, ...(await describe(block, context.templateDataVersion)),
  };
}

export async function planTemplateEdit(context: ScopedEditContext, request: TemplateEditRequest): Promise<{ diff: TemplateEditDiff; changes: SceneBlock[] }> {
  const { position, operationId, edit } = request;
  checkScope(context, { ...request, range: { min: position, max: position } });
  checkWriteMask(context, position);
  const before = selectedBlock(context, position);
  const after = await editTemplateBlock(before, edit, context.templateDataVersion);
  const changed = Number(before.state !== after.state || !sameEntity(before.entity, after.entity));
  return {
    diff: { position, operationId, changed, before: await describe(before, context.templateDataVersion), after: await describe(after, context.templateDataVersion) },
    changes: changed ? [after] : [],
  };
}
