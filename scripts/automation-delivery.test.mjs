import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runLocalDelivery } from "./automation/local-delivery.mjs";

async function fixture(t, code = "") {
  const root = await mkdtemp(join(tmpdir(), "flyx-delivery-")), workspace = join(root, "repo"); await mkdir(workspace);
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: workspace, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--quiet"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid"); git("config", "commit.gpgsign", "false");
  await writeFile(join(workspace, "code.js"), "old\n"); git("add", "code.js"); git("commit", "--quiet", "-m", "baseline");
  await writeFile(join(workspace, "code.js"), "new\n");
  const policyFile = join(root, "policy.json"), evidenceFile = join(root, "evidence.json");
  const policy = { version: 1, checks: [{ name: "fixture-check", command: [process.execPath, "-e", code || "require('node:assert/strict').equal(require('node:fs').readFileSync('code.js','utf8'),'new\\n')"] }], commitPaths: ["code.js", "added.js"] };
  await writeFile(policyFile, JSON.stringify(policy));
  return { root, workspace, policyFile, evidenceFile, policy, git, run: (extra) => runLocalDelivery({ workspace, policyFile, evidenceFile, ...extra }) };
}
test("records passing local checks against the unchanged candidate without committing", async (t) => {
  const f = await fixture(t), head = f.git("rev-parse", "HEAD");
  const result = await f.run(); assert.equal(result.outcome, "passed"); assert.equal(result.candidate.head, head);
  assert.equal(f.git("rev-parse", "HEAD"), head); assert.equal(f.git("diff", "--cached"), ""); assert.match(f.git("status", "--short"), /M code.js/);
  assert.deepEqual(JSON.parse(await readFile(f.evidenceFile, "utf8")), result);
  await assert.rejects(f.run(), { code: "EEXIST" });
});
test("stops at the failed check and leaves the index unchanged", async (t) => {
  const f = await fixture(t, "process.exit(1)"); f.policy.checks.push({ name: "must-not-run", command: [process.execPath, "-e", "require('node:fs').writeFileSync('unexpected','x')"] });
  await writeFile(f.policyFile, JSON.stringify(f.policy));
  const result = await f.run({ commitMessage: "fix" }); assert.equal(result.error, "DELIVERY_CHECK_FAILED"); assert.equal(result.checks.length, 1);
  assert.equal(f.git("diff", "--cached"), ""); assert.equal(f.git("ls-files", "--others", "--exclude-standard"), "");
});
test("refuses a candidate mutated by a check even when that check succeeds", async (t) => {
  const f = await fixture(t, "require('node:fs').writeFileSync('code.js','different')");
  assert.equal((await f.run({ commitMessage: "fix" })).error, "DELIVERY_CANDIDATE_CHANGED"); assert.equal(f.git("diff", "--cached"), "");
});
test("requires explicit commit scope and refuses a pre-existing staged change", async (t) => {
  const f = await fixture(t); await writeFile(join(f.workspace, "unrelated.js"), "keep\n");
  await assert.rejects(f.run({ commitMessage: "fix" }), /DELIVERY_COMMIT_SCOPE_REQUIRED/);
  await rm(join(f.workspace, "unrelated.js")); f.git("add", "code.js");
  await assert.rejects(f.run({ commitMessage: "fix" }), /DELIVERY_PREEXISTING_INDEX/);
});
test("commits the verified candidate including an explicitly allowed new file", async (t) => {
  const f = await fixture(t); await writeFile(join(f.workspace, "added.js"), "new file\n");
  const result = await f.run({ commitMessage: "fixture fix" }); assert.equal(result.outcome, "passed");
  assert.equal(result.commit, f.git("rev-parse", "HEAD")); assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.git("show", "HEAD:added.js"), "new file");
});
test("marks a commit changed by a hook as failed and preserves the resulting commit for inspection", async (t) => {
  const f = await fixture(t), hook = join(f.workspace, ".git/hooks/pre-commit");
  await writeFile(hook, "#!/bin/sh\nprintf 'hook change' > code.js\ngit add code.js\n"); await chmod(hook, 0o700);
  const result = await f.run({ commitMessage: "fixture fix" }); assert.equal(result.outcome, "failed"); assert.equal(result.error, "DELIVERY_COMMIT_CHANGED");
  assert.equal(result.commit, f.git("rev-parse", "HEAD"));
});
