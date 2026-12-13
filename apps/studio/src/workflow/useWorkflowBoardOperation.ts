import { useEffect, useRef, useState } from "react";
import { errorText } from "../workflowBoardModel.ts";

export function useWorkflowBoardOperation(projectId: string, open: boolean, blocked: boolean) {
  const [action, setAction] = useState("");
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [archiving, setArchiving] = useState(false);
  const work = useRef<AbortController>(null);
  useEffect(() => {
    return () => work.current?.abort();
  }, [projectId, open]);

  async function runAction(label: string, task: (signal: AbortSignal) => Promise<void>) {
    if (work.current || blocked || archiving) return false;
    const job = new AbortController();
    work.current = job;
    setAction(label);
    setProblem("");
    setNotice("");
    try {
      await task(job.signal);
      return !job.signal.aborted;
    } catch (error) {
      if (!job.signal.aborted) setProblem(errorText(error));
      return false;
    } finally {
      if (work.current === job) { work.current = null; setAction(""); }
    }
  }

  return { action, problem, setProblem, notice, setNotice, archiving, setArchiving, runAction,
    cancel: () => work.current?.abort() };
}
