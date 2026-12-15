import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Fixed-command polling source, adapted from Autoloop's github-issues recipe.
 * Repeated reads emit the same event identity; only the Router acknowledges/deduplicates it.
 * No local cursor is advanced before Router acceptance. */
export function requestReceipt(path) {
  let bytes;
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > 32 * 1024) throw new Error("Request must be a JSON file of at most 32 KiB");
    bytes = readFileSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return "没事可做：没有新的开发请求文件。";
    throw error;
  }
  const request = JSON.parse(bytes.toString("utf8"));
  if (!request || Array.isArray(request) || typeof request !== "object" ||
    Object.keys(request).some((key) => !["id", "summary", "detail"].includes(key)) ||
    typeof request.id !== "string" || !/^[A-Za-z0-9#._:@-]{1,100}$/.test(request.id) ||
    typeof request.summary !== "string" || !request.summary.trim() || [...request.summary].length > 200 ||
    typeof request.detail !== "string" || [...request.detail].length > 4000) throw new Error("Request requires id, summary (1–200 characters), detail (at most 4000 characters)");
  const id = `local-${createHash("sha256").update(JSON.stringify(request)).digest("hex")}`;
  return `已读取开发请求，由 Router 按事件编号去重。\n\`\`\`agent-autoloop\n${JSON.stringify({ events: [{ id, type: "development.requested", subject: request.id, summary: request.summary, detail: request.detail }] })}\n\`\`\``;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(requestReceipt(resolve(process.argv[2] ?? "ops/automation/request.json")) + "\n"); }
  catch (error) { process.stderr.write((error instanceof Error ? error.message : "Invalid development request") + "\n"); process.exitCode = 1; }
}
