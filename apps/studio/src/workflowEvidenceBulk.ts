import { compareReplicationObservation } from "../../../packages/core/src/workflowReplicationEvidence.ts";
import { readHashes, readObserved, validateReplicationBox } from "../../../packages/core/src/workflowReplicationValidation.ts";
import { sameWorkflowValue } from "../../../packages/core/src/workflowScene.ts";
import { reviewExpected, type ReviewData, type ReviewRow, type ReviewSelection } from "./workflowBoardReview.ts";

function verifiedSelection(data: ReviewData, row: ReviewRow): ReviewSelection | undefined {
  const { item, evidence, critic } = row;
  const expected = reviewExpected(data, row);
  const source = item.geometry ? evidence : critic;
  if (source?.checkId !== item.checkId) return;

  try {
    const observed = readObserved(source.observed, "review observation");
    const candBox = validateReplicationBox(source.candBox, "review candidate box");
    if (compareReplicationObservation(expected, observed) !== "pass") return;

    // A current server result binds geometry to its saved box. When there is a
    // server verdict for a semantic row, it must agree with the independent review.
    if (evidence && (evidence.checkId !== item.checkId || evidence.verdict !== "pass" || evidence.disposition !== "checked" ||
        !sameWorkflowValue(evidence.refBox, item.refBox) || !sameWorkflowValue(evidence.expected, expected) ||
        !sameWorkflowValue(evidence.observed, observed) || !sameWorkflowValue(evidence.candBox, candBox))) return;
    if (data.budgets?.some(entry => entry.checkId === item.checkId && entry.budget.mode === "omitted")) return;
    return { candBox, observed };
  } catch { return undefined; }
}

export function verifiedEvidenceSelections(data: ReviewData) {
  const selections = new Map<string, ReviewSelection>();
  if (data.scopeId !== "root" || data.gate !== "G2" || data.total !== data.items.length) return selections;
  try { readHashes(data.hashes, "review hashes"); }
  catch { return selections; }

  // The G2 review endpoint only projects boxes and critic items from receipts
  // bound to these hashes. Do not use a rendered panel or a raw builder claim.
  for (const row of data.items) {
    const selection = verifiedSelection(data, row);
    if (selection) selections.set(row.item.checkId, selection);
  }
  return selections;
}
