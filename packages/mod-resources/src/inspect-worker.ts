import { readVerifiedBlockResources } from "./index.ts";

self.onmessage = async (event: MessageEvent<ArrayBuffer>) => {
  try {
    self.postMessage({ blocks: await readVerifiedBlockResources(new Uint8Array(event.data)) });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : "无法读取模组文件。" });
  }
};
