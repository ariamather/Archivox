import { WorkflowBoard } from "./WorkflowBoard.tsx";
import type { WorkflowBoardProps } from "./workflowBoardState.ts";

export function WorkflowBoardPanel({ board }: { board?: WorkflowBoardProps }) {
  return board ? <WorkflowBoard {...board} /> : null;
}
