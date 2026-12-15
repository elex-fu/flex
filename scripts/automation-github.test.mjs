import { test } from "node:test";
import assert from "node:assert/strict";
import { githubIssueReceipt } from "./automation/watch-github-issues.mjs";

const issue = { number: 7, title: "Fix the parser", body: "Handle an empty value", updatedAt: "2026-11-18T01:00:00Z", url: "https://github.com/owner/repo/issues/7", comments: [] };
const events = (receipt) => JSON.parse(receipt.split("```agent-autoloop\n")[1].split("\n```")[0]).events;
test("Issue polling preserves revisions, subjects and safe argv without acknowledging locally", async () => {
  const calls = [], run = async (...args) => { calls.push(args); return { stdout: JSON.stringify([issue]) }; };
  const first = events(await githubIssueReceipt("owner/repo", "flyx", run));
  assert.deepEqual(events(await githubIssueReceipt("owner/repo", "flyx", run)), first);
  assert.equal(first[0].subject, "owner/repo#7"); assert.equal(first[0].link, issue.url);
  assert.deepEqual(calls[0][1].slice(0, 8), ["issue", "list", "--repo", "owner/repo", "--state", "open", "--label", "flyx"]);
  const next = events(await githubIssueReceipt("owner/repo", "flyx", async () => ({ stdout: JSON.stringify([{ ...issue, comments: [{ body: "A follow-up acceptance condition" }] }]) })));
  assert.notEqual(next[0].id, first[0].id); assert.equal(next[0].subject, first[0].subject);
});
test("poll errors, excessive scope and foreign issue links cannot masquerade as no new work", async () => {
  const run = async () => { throw new Error("secret from gh stderr"); };
  await assert.rejects(githubIssueReceipt("owner/repo", "flyx", run), (error) => /GITHUB_POLL_FAILED/.test(error.message) && !error.message.includes("secret"));
  await assert.rejects(githubIssueReceipt("owner/repo", "", run), /label/);
  await assert.rejects(githubIssueReceipt("owner/repo", "flyx", async () => ({ stdout: JSON.stringify(Array(101).fill(issue)) })), /GITHUB_SCOPE_TOO_LARGE/);
  await assert.rejects(githubIssueReceipt("owner/repo", "flyx", async () => ({ stdout: JSON.stringify([{ ...issue, url: "https://attacker.invalid/" }]) })), /GITHUB_RESPONSE_INVALID/);
  assert.deepEqual(events(await githubIssueReceipt("owner/repo", "flyx", async () => ({ stdout: "[]" }))), []);
});
