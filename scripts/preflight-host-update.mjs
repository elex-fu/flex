import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdtemp, readFile, realpath, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export function originalRecordFingerprints(db, hasTable, backupVersion, databaseVersion = backupVersion) {
  // Older catalog migrations deliberately assign workspace IDs and backfill
  // receipt targets. Check those bindings once the backup already has them.
  const workspace = backupVersion >= 7 ? ", workspace_id" : "";
  const attempt = backupVersion >= 4 ? ", auth_subject_id, attempt_id, native_turn_id" : "";
  const receiptTarget = backupVersion >= 4 ? ", target_session_id" : "";
  const dispatchContext = backupVersion >= 5 ? ", dispatch_context_json" : "";
  // For a v14 backup the original ordinal defines the initial queue rank.
  const queueControls = databaseVersion >= 15 ? "position, item_revision" : "ordinal AS position, 0 AS item_revision";
  const queries = {
    sessions: ["sessions", `SELECT id, workspace_path, provider, provider_session_id${workspace} FROM sessions ORDER BY id`],
    turns: ["turns", `SELECT id, session_id, command_id, request_hash, status, provider_session_id${attempt} FROM turns ORDER BY id`],
    workspaces: ["workspaces", "SELECT id, canonical_root, worktree_root, checkout_key, repository_id FROM workspaces ORDER BY id"],
    managed_worktrees: ["managed_worktrees", "SELECT worktree_id, repository_id, workspace_id, state, record_json FROM managed_worktrees ORDER BY worktree_id"],
    worktree_operations: ["worktree_operations", "SELECT operation_id, actor_id, command_id, worktree_id, kind, state, stage, request_hash, facts_json FROM worktree_operations ORDER BY operation_id"],
    worktree_steps: ["worktree_steps", "SELECT operation_id, boundary, ordinal, state, planned_json, result_json FROM worktree_steps ORDER BY operation_id, boundary"],
    command_receipts: ["command_receipts", `SELECT auth_subject_id, command_id, method, request_hash, state, response_json${receiptTarget} FROM command_receipts ORDER BY auth_subject_id, command_id`],
    ...(backupVersion >= 4 ? {
      execution_intents: ["execution_intents", `SELECT id, session_id, turn_id, auth_subject_id, command_id, ordinal, actor_kind,
        kind, resource_id, payload_json, request_hash, request_format_version, source_sequence, commit_id, runtime_generation,
        attempt_id, state, claim_owner_id, claim_owner_generation, native_request_id, result_code, result_json${dispatchContext}
        FROM execution_intents ORDER BY id`],
    } : {}),
    router_handoffs: ["host_state", "SELECT key, value_json FROM host_state WHERE key GLOB 'router:*:run:*' ORDER BY key"],
    ...(backupVersion >= 14 ? {
      turn_queue: ["host_turn_queue", `SELECT ordinal, queue_id, session_id, auth_subject_id, start_command_id, prompt, state,
        turn_id, reason_code, queued_at, ${queueControls} FROM host_turn_queue ORDER BY ordinal`],
      turn_queue_pauses: ["host_state", "SELECT key, value_json, updated_at FROM host_state WHERE key GLOB 'host-turn-queue-paused/v1/*' ORDER BY key"],
    } : {}),
    ...(backupVersion >= 15 ? {
      child_tasks: ["host_child_tasks", "SELECT child_session_id, parent_session_id, parent_turn_id, queue_id, created_at FROM host_child_tasks ORDER BY child_session_id"],
      child_task_results: ["timeline_items", `SELECT i.session_id, i.item_id, i.kind, i.status, i.revision, i.content_json
        FROM host_child_tasks c
        JOIN host_turn_queue q ON q.queue_id = c.queue_id AND q.session_id = c.child_session_id
        JOIN turns t ON t.session_id = q.session_id AND t.auth_subject_id = q.auth_subject_id AND t.command_id = q.start_command_id
        JOIN timeline_items i ON i.session_id = t.session_id AND i.item_id = 'result-' || t.id
        WHERE t.status = 'completed' AND i.kind = 'system' AND i.status = 'completed'
        ORDER BY i.session_id, i.item_id`],
    } : {}),
  };
  const records = {};
  for (const [group, [table, sql]] of Object.entries(queries)) {
    if (!hasTable(db, table)) continue;
    const hash = createHash("sha256");
    let count = 0;
    for (const row of db.prepare(sql).iterate()) {
      hash.update(JSON.stringify(row)).update("\n");
      count++;
    }
    records[group] = { count, digest: hash.digest("hex") };
  }
  return records;
}

export function assertOriginalRecords(before, after) {
  for (const [group, stored] of Object.entries(before)) {
    const migrated = after[group];
    if (migrated?.digest === stored.digest) continue;
    const code = !migrated || migrated.count < stored.count ? "UPDATE_PREFLIGHT_ROWS_LOST"
      : "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED";
    throw Object.assign(new Error(code), { group });
  }
}

async function preflight(candidatePath, backupPath) {
  const candidate = await realpath(candidatePath);
  const host = join(candidate, "apps/mvp-host");
  const built = (file) => import(pathToFileURL(join(host, "dist", file)).href);
  const [{ measuredHostBuildDigest, measureRuntimeFile }, { validateBackup }, { validateDatabase, fileDigest, hasTable },
    { HostOwnerLock }, { openForMaintenance, openReadOnly }, { SUPPORTED_SCHEMA_VERSION }, protocol] = await Promise.all([
    built("diagnostics/planned-native-artifact.js"), built("operations/restore-service.js"), built("operations/operation-files.js"),
    built("lifecycle/host-owner.js"), built("storage/open-store.js"), built("storage/migrations/schema-version.js"),
    import(pathToFileURL(join(candidate, "packages/mvp-protocol/dist/index.js")).href),
  ]);
  const entry = measureRuntimeFile(join(host, "dist/main.js"));
  const buildDigest = measuredHostBuildDigest();
  const { version } = JSON.parse(await readFile(join(host, "package.json"), "utf8"));
  const web = measureRuntimeFile(join(candidate, "apps/mvp-web/dist/index.html"));
  if (typeof version !== "string" || !version || protocol.MIN_SUPPORTED_PROTOCOL_VERSION > 2 || protocol.MAX_SUPPORTED_PROTOCOL_VERSION < 2
    || !Number.isInteger(protocol.MIN_SUPPORTED_PROTOCOL_VERSION) || !Number.isInteger(protocol.MAX_SUPPORTED_PROTOCOL_VERSION)) {
    throw new Error("UPDATE_CANDIDATE_PROTOCOL_UNSUPPORTED");
  }
  // Load the fixed entry point through its ordinary no-state command.
  execFileSync(process.execPath, [entry.path, "--help"], { env: { PATH: process.env.PATH ?? "" }, stdio: "ignore", timeout: 15_000 });
  const manifestPath = join(backupPath, "manifest.json");
  const manifestDigest = await fileDigest(manifestPath);
  const manifest = await validateBackup(backupPath, SUPPORTED_SCHEMA_VERSION);
  if (await fileDigest(manifestPath) !== manifestDigest) throw new Error("BACKUP_MANIFEST_CHANGED");
  const source = join(backupPath, manifest.database.file);
  const scratch = await mkdtemp(join(tmpdir(), "flyx-update-preflight-"));
  try {
    const disk = await statfs(scratch, { bigint: true });
    if (disk.bavail * disk.bsize < 2n * (await stat(source, { bigint: true })).size) {
      throw new Error("UPDATE_PREFLIGHT_DISK_SPACE");
    }
    const databasePath = join(scratch, manifest.database.file);
    await copyFile(source, databasePath, constants.COPYFILE_EXCL);
    if (await fileDigest(databasePath) !== manifest.database.sha256) throw new Error("BACKUP_HASH_MISMATCH");
    const original = openReadOnly(databasePath);
    let before;
    try { before = originalRecordFingerprints(original.db, hasTable, manifest.schema.migrationVersion); }
    finally { original.close(); }
    // Only the copied database is opened for writing. This is the same
    // SQL-only migration path as offline maintenance, with no Host startup.
    const owner = HostOwnerLock.acquire({ databasePath, mode: "maintenance" });
    let store;
    try {
      store = openForMaintenance({ databasePath: owner.databasePath, owner });
      const { schema, checkedContentRefs } = validateDatabase(store.db, SUPPORTED_SCHEMA_VERSION);
      const after = originalRecordFingerprints(store.db, hasTable, manifest.schema.migrationVersion, schema.migrationVersion);
      assertOriginalRecords(before, after);
      if (measuredHostBuildDigest() !== buildDigest || measureRuntimeFile(entry.path).digest !== entry.digest
        || measureRuntimeFile(web.path).digest !== web.digest) throw new Error("UPDATE_CANDIDATE_CHANGED");
      return {
        status: "passed",
        candidate: { version, buildDigest, entryDigest: entry.digest, webEntryDigest: web.digest, node: process.version, platform: process.platform, arch: process.arch },
        backup: { manifestDigest, databaseDigest: manifest.database.sha256, schema: manifest.schema },
        rehearsal: {
          schema, checkedContentRefs,
          records: Object.fromEntries(Object.entries(after).map(([group, { count }]) => [group, count])),
          protocol: { min: protocol.MIN_SUPPORTED_PROTOCOL_VERSION, max: protocol.MAX_SUPPORTED_PROTOCOL_VERSION },
          executionReadinessVerified: false,
        },
      };
    } finally { try { store?.close(); } finally { owner.release(); } }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && await realpath(resolve(process.argv[1])).catch(() => undefined) === fileURLToPath(import.meta.url)) {
  const paths = process.argv.slice(2);
  if (paths.length !== 2) {
    console.error("Usage: node scripts/preflight-host-update.mjs <trusted-built-flyx-directory> <host-backup-directory>");
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await preflight(...paths), null, 2)); }
    catch (error) {
      const safe = /^[A-Z][A-Z0-9_]{0,95}$/;
      const code = safe.test(error?.code) ? error.code : safe.test(error?.message) ? error.message : "UPDATE_PREFLIGHT_FAILED";
      const group = typeof error?.group === "string" && /^[a-z_]+$/.test(error.group) ? error.group : undefined;
      console.error(JSON.stringify({ status: "failed", code, group }));
      process.exitCode = 1;
    }
  }
}
