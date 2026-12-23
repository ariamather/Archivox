import { executeProjectRecordBatch, type ProjectRecordBatchRequest } from "./projectStore/commit.ts";

self.onmessage = ({ data }: MessageEvent<ProjectRecordBatchRequest>) => {
  const reply = executeProjectRecordBatch(data);
  self.postMessage(reply, { transfer: "frames" in reply ? reply.frames.map(frame => frame.buffer) : [] });
};
