import { writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

export async function writeVerifyMarker(moduleUrl, branches, suiteId = basename(fileURLToPath(moduleUrl)).replace(/(?:\.browser)?\.mjs$/, "")) {
  const { VOXEL_VERIFY_MARKER: path, VOXEL_VERIFY_ATTEMPT_ID: attemptId } = process.env;
  if (!path || !attemptId) return;

  const marker = { suiteId, attemptId, status: "passed", branches };
  await writeFile(path, JSON.stringify(marker) + "\n", { flag: "wx" });
}
