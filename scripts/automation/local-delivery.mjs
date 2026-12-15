import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, lstat, readlink, realpath, open } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
const hash = (value) => createHash("sha256").update(value).digest("hex");
const fail = (code) => { throw new Error(code); };
const outside = (root, path) => { const rel = relative(root, path); return rel.startsWith(`..${sep}`) || isAbsolute(rel); };
const split = (value) => value.toString("utf8").split("\0").filter(Boolean);
async function git(root, args) {
  return (await exec("git", args, { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout;
}
async function candidate(root) {
  const head = (await git(root, ["rev-parse", "HEAD"])).toString().trim();
  const index = hash(await git(root, ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--cached", "HEAD", "--"]));
  const untracked = split(await git(root, ["ls-files", "--others", "--exclude-standard", "-z"])).sort();
  const files = [...new Set([...split(await git(root, ["diff", "--no-renames", "--name-only", "-z", "HEAD", "--"])), ...untracked])].sort();
  const content = createHash("sha256").update(head).update("\0");
  for (const path of files) {
    const full = resolve(root, path);
    let stat;
    try { stat = await lstat(full); }
    catch (error) { if (error.code !== "ENOENT") throw error; content.update(JSON.stringify([path, "deleted"])).update("\0"); continue; }
    if (!stat.isFile() && !stat.isSymbolicLink()) fail("DELIVERY_FILE_UNSUPPORTED");
    const bytes = stat.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full);
    content.update(JSON.stringify([path, stat.isSymbolicLink() ? "link" : "file", stat.mode & 0o777, bytes.length])).update("\0").update(bytes);
  }
  return { head, digest: content.digest("hex"), index, files };
}
function parsePolicy(bytes) {
  const policy = JSON.parse(bytes.toString("utf8"));
  if (policy?.version !== 1 || !Array.isArray(policy.checks) || !policy.checks.length || policy.checks.length > 32
    || Object.keys(policy).some((key) => !["version", "checks", "commitPaths"].includes(key))) fail("DELIVERY_POLICY_INVALID");
  for (const check of policy.checks) {
    if (!check || typeof check.name !== "string" || !check.name || check.name.length > 120
      || !Array.isArray(check.command) || !check.command.length || check.command.length > 64
      || check.command.some((arg) => typeof arg !== "string" || !arg || arg.includes("\0"))
      || Object.keys(check).some((key) => !["name", "command", "timeoutMs"].includes(key))
      || check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || check.timeoutMs < 1 || check.timeoutMs > 1_800_000)) fail("DELIVERY_POLICY_INVALID");
  }
  if (policy.commitPaths !== undefined && (!Array.isArray(policy.commitPaths) || policy.commitPaths.some((path) =>
    typeof path !== "string" || !path || isAbsolute(path) || path.includes("\0") || path.includes("\\") || path.split("/").some((part) => !part || part === "." || part === "..")))) fail("DELIVERY_POLICY_INVALID");
  return policy;
}

/** Local-only gate. Commands come from a trusted project policy, never event text. */
export async function runLocalDelivery({ workspace, policyFile, evidenceFile, commitMessage }) {
  const root = await realpath(workspace);
  if ((await git(root, ["rev-parse", "--show-toplevel"])).toString().trim() !== root) fail("DELIVERY_REPOSITORY_ROOT_REQUIRED");
  const evidencePath = resolve(await realpath(dirname(evidenceFile)), basename(evidenceFile));
  if (!outside(root, evidencePath)) fail("DELIVERY_EVIDENCE_MUST_BE_OUTSIDE_WORKSPACE");
  const policyBytes = await readFile(policyFile), policy = parsePolicy(policyBytes);
  if (commitMessage !== undefined && (typeof commitMessage !== "string" || !commitMessage.trim() || commitMessage.length > 2000 || commitMessage.includes("\0"))) fail("DELIVERY_COMMIT_MESSAGE_INVALID");
  const initial = await candidate(root);
  if (commitMessage !== undefined) {
    if (initial.index !== hash(Buffer.alloc(0))) fail("DELIVERY_PREEXISTING_INDEX");
    if (!initial.files.length || !policy.commitPaths?.length || initial.files.some((path) => !policy.commitPaths.includes(path))) fail("DELIVERY_COMMIT_SCOPE_REQUIRED");
  }
  const handle = await open(evidencePath, "wx", 0o600);
  const evidence = { version: 1, outcome: "running", startedAt: new Date().toISOString(), workspace: root,
    candidate: initial, policyDigest: hash(policyBytes), checks: [] };
  const save = async () => { await handle.truncate(0); await handle.write(JSON.stringify(evidence, null, 2) + "\n", 0, "utf8"); await handle.sync(); };
  const unchanged = async () => {
    const current = await candidate(root);
    if (current.head !== initial.head || current.digest !== initial.digest || current.index !== initial.index
      || hash(await readFile(policyFile)) !== evidence.policyDigest) fail("DELIVERY_CANDIDATE_CHANGED");
  };
  try {
    await save();
    for (const check of policy.checks) {
      const started = Date.now();
      try {
        await exec(check.command[0], check.command.slice(1), { cwd: root, timeout: check.timeoutMs ?? 300_000, maxBuffer: 8 * 1024 * 1024 });
        evidence.checks.push({ name: check.name, status: "passed", durationMs: Date.now() - started });
      } catch (error) {
        evidence.checks.push({ name: check.name, status: "failed", durationMs: Date.now() - started, exitCode: Number.isInteger(error.code) ? error.code : null });
        fail("DELIVERY_CHECK_FAILED");
      }
      await unchanged(); await save();
    }
    await unchanged();
    if (commitMessage !== undefined) {
      await git(root, ["--literal-pathspecs", "add", "--", ...initial.files]);
      const staged = await candidate(root);
      if (staged.head !== initial.head || staged.digest !== initial.digest || hash(await readFile(policyFile)) !== evidence.policyDigest) fail("DELIVERY_CANDIDATE_CHANGED");
      const tree = (await git(root, ["write-tree"])).toString().trim();
      evidence.commitAttemptedAt = new Date().toISOString(); await save();
      await git(root, ["commit", "-m", commitMessage]);
      evidence.commit = (await git(root, ["rev-parse", "HEAD"])).toString().trim();
      if ((await git(root, ["rev-parse", "HEAD^{tree}"])).toString().trim() !== tree
        || (await git(root, ["rev-parse", "HEAD^"])).toString().trim() !== initial.head
        || (await candidate(root)).files.length) fail("DELIVERY_COMMIT_CHANGED");
    }
    evidence.outcome = "passed";
  } catch (error) {
    evidence.outcome = "failed";
    evidence.error = /^DELIVERY_[A-Z_]+$/.test(error.message) ? error.message : "DELIVERY_COMMAND_FAILED";
    if (evidence.commitAttemptedAt && !evidence.commit) {
      try { const head = (await git(root, ["rev-parse", "HEAD"])).toString().trim(); if (head !== initial.head) evidence.commit = head; }
      catch { /* Preserve the uncertain commit attempt; never retry it here. */ }
    }
  } finally {
    evidence.completedAt = new Date().toISOString(); await save(); await handle.close();
  }
  return evidence;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2), options = {};
    const names = { "--workspace": "workspace", "--policy": "policyFile", "--evidence": "evidenceFile", "--commit-message": "commitMessage" };
    for (let i = 0; i < args.length; i += 2) {
      const name = names[args[i]]; if (!name || options[name] !== undefined || args[i + 1] === undefined) fail("DELIVERY_ARGUMENTS_INVALID");
      options[name] = args[i + 1];
    }
    if (!options.workspace || !options.policyFile || !options.evidenceFile) fail("DELIVERY_ARGUMENTS_REQUIRED");
    const evidence = await runLocalDelivery(options);
    process.stdout.write(JSON.stringify({ outcome: evidence.outcome, ...(evidence.error ? { error: evidence.error } : {}), ...(evidence.commit ? { commit: evidence.commit } : {}) }) + "\n");
    if (evidence.outcome !== "passed") process.exitCode = 1;
  } catch (error) {
    process.stderr.write((/^DELIVERY_[A-Z_]+$/.test(error.message) ? error.message : "DELIVERY_SETUP_FAILED") + "\n"); process.exitCode = 1;
  }
}
