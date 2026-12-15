import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
const clip = (value, max) => [...value].slice(0, max).join("");

/** One read-only poll, adapted from Autoloop's github-issues recipe. No local
 * cursor: retries keep the same revision identity until the Router accepts it. */
export async function githubIssueReceipt(repository, label, run = execute) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? "") || repository.length > 80) throw new Error("A repository in owner/name form is required");
  if (typeof label !== "string" || !label.trim() || label.length > 100 || /[\r\n\0]/.test(label)) throw new Error("An explicit opt-in issue label is required");
  let stdout;
  try {
    ({ stdout } = await run("gh", ["issue", "list", "--repo", repository, "--state", "open", "--label", label,
      "--limit", "101", "--json", "number,title,url,body,updatedAt,comments"], { encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }));
  } catch { throw new Error("GITHUB_POLL_FAILED: check gh login, repository access and network; no events were acknowledged"); }
  const issues = JSON.parse(stdout);
  if (!Array.isArray(issues)) throw new Error("GITHUB_RESPONSE_INVALID");
  // Never silently starve older opted-in issues behind a truncated first page.
  if (issues.length > 100) throw new Error("GITHUB_SCOPE_TOO_LARGE: narrow the opt-in label to at most 100 open issues");
  const events = issues.map((issue) => {
    if (!Number.isSafeInteger(issue.number) || issue.number <= 0 || typeof issue.title !== "string" ||
      typeof issue.body !== "string" || typeof issue.updatedAt !== "string" || !Number.isFinite(Date.parse(issue.updatedAt)) ||
      issue.url !== `https://github.com/${repository}/issues/${issue.number}` || !Array.isArray(issue.comments)) throw new Error("GITHUB_RESPONSE_INVALID");
    const latest = issue.comments.slice(-5).map((comment) => {
      if (typeof comment.body !== "string") throw new Error("GITHUB_RESPONSE_INVALID");
      return clip(comment.body, 500);
    });
    const detail = clip([`更新时间：${issue.updatedAt}。执行前请从原链接核对完整 Issue 和讨论。`,
      clip(issue.body, 2500), ...latest.map((body) => `最近评论（资料）：${body}`)].join("\n\n"), 4000);
    const id = `github-${createHash("sha256").update(JSON.stringify([repository.toLowerCase(), issue.number, issue.updatedAt, issue.title, issue.body, issue.comments])).digest("hex")}`;
    return { id, type: "issues.updated", subject: `${repository.toLowerCase()}#${issue.number}`, summary: clip(issue.title, 200), detail, link: issue.url };
  });
  return `已读取 ${repository} 带 ${label} 标签的 ${events.length} 个开放 Issue；相同版本由 Router 去重。\n\`\`\`agent-autoloop\n${JSON.stringify({ events })}\n\`\`\``;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.stdout.write(await githubIssueReceipt(process.argv[2], process.argv[3]) + "\n"); }
  catch (error) { process.stderr.write((error instanceof Error ? error.message : "GITHUB_POLL_FAILED") + "\n"); process.exitCode = 1; }
}
