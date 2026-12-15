import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { assertOriginalRecords, originalRecordFingerprints } from "./preflight-host-update.mjs";

function readRecords(db, version, databaseVersion = version) {
  const hasTable = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
  return originalRecordFingerprints(db, hasTable, version, databaseVersion);
}

test("rejects a rewritten original Router result even when the handoff count is unchanged", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE host_state(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    const key = "router:example:run:0000000000000001:000001";
    const result = { outcome: "done", summary: "Original result" };
    db.prepare("INSERT INTO host_state VALUES (?,?)").run(key, JSON.stringify({ result }));
    db.prepare("INSERT INTO host_state VALUES (?,?)").run("legacyDefaultSessionId", '"session-a"');
    const original = readRecords(db, 12);
    assert.equal(original.router_handoffs.count, 1);

    db.prepare("UPDATE host_state SET value_json=? WHERE key=?").run('"session-b"', "legacyDefaultSessionId");
    assert.doesNotThrow(() => assertOriginalRecords(original, readRecords(db, 12)));
    db.prepare("UPDATE host_state SET value_json=? WHERE key=?").run(JSON.stringify({ result: { ...result, summary: "Changed result" } }), key);
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 12)), { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "router_handoffs" });

    db.prepare("DELETE FROM host_state WHERE key=?").run(key);
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 12)), { message: "UPDATE_PREFLIGHT_ROWS_LOST", group: "router_handoffs" });
  } finally { db.close(); }
});

test("allows a pre-catalog workspace backfill while protecting an existing catalog binding", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, workspace_path TEXT, provider TEXT, provider_session_id TEXT, workspace_id TEXT);
      INSERT INTO sessions VALUES ('session-a','/worktree','codex','native-session','default');`);
    const legacy = readRecords(db, 6), catalog = readRecords(db, 7);
    db.prepare("UPDATE sessions SET workspace_id=? WHERE id=?").run("workspace-a", "session-a");
    assert.doesNotThrow(() => assertOriginalRecords(legacy, readRecords(db, 6)));
    assert.throws(() => assertOriginalRecords(catalog, readRecords(db, 7)), { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "sessions" });
  } finally { db.close(); }
});

test("protects the original queued input, start identity, and pause across Host update preflight", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE host_state(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)");
    const legacy = readRecords(db, 13);
    db.exec(`CREATE TABLE host_turn_queue(ordinal INTEGER PRIMARY KEY, queue_id TEXT, session_id TEXT, auth_subject_id TEXT,
      start_command_id TEXT, prompt TEXT, state TEXT, turn_id TEXT, reason_code TEXT, queued_at TEXT);
      INSERT INTO host_turn_queue VALUES (1,'queue-a','session-a','device-a','start-a','original request','queued',NULL,NULL,'2026-11-28');
      INSERT INTO host_state VALUES ('host-turn-queue-paused/v1/session-a','true','2026-11-28');`);
    assert.doesNotThrow(() => assertOriginalRecords(legacy, readRecords(db, 13)));
    const original = readRecords(db, 14);
    assert.equal(original.turn_queue.count, 1);
    assert.equal(original.turn_queue_pauses.count, 1);
    db.exec(`ALTER TABLE host_turn_queue ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE host_turn_queue ADD COLUMN item_revision INTEGER NOT NULL DEFAULT 0;
      UPDATE host_turn_queue SET position=ordinal;`);
    const migrated = () => readRecords(db, 14, 15);
    assert.doesNotThrow(() => assertOriginalRecords(original, migrated()));
    db.exec("UPDATE host_turn_queue SET position=0");
    assert.throws(() => assertOriginalRecords(original, migrated()), { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "turn_queue" });
    db.exec("UPDATE host_turn_queue SET position=ordinal");
    db.exec("UPDATE host_turn_queue SET start_command_id='replacement' WHERE queue_id='queue-a'");
    assert.throws(() => assertOriginalRecords(original, migrated()), { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "turn_queue" });
    db.exec("UPDATE host_turn_queue SET start_command_id='start-a'; UPDATE host_state SET updated_at='2026-11-29'");
    assert.throws(() => assertOriginalRecords(original, migrated()), { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "turn_queue_pauses" });
    db.exec("DELETE FROM host_state WHERE key='host-turn-queue-paused/v1/session-a'");
    assert.throws(() => assertOriginalRecords(original, migrated()), { message: "UPDATE_PREFLIGHT_ROWS_LOST", group: "turn_queue_pauses" });
  } finally { db.close(); }
});

test("rejects rewritten queue revisions, ranks, and exact child task associations", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE host_turn_queue(ordinal INTEGER PRIMARY KEY, queue_id TEXT, session_id TEXT, auth_subject_id TEXT,
      start_command_id TEXT, prompt TEXT, state TEXT, turn_id TEXT, reason_code TEXT, queued_at TEXT,
      position INTEGER NOT NULL, item_revision INTEGER NOT NULL);
      INSERT INTO host_turn_queue VALUES (5,'queue-a','child-a','device-a','start-a','edited request','queued',NULL,NULL,'2026-12-12',2,3);
      CREATE TABLE host_child_tasks(child_session_id TEXT PRIMARY KEY, parent_session_id TEXT, parent_turn_id TEXT,
        queue_id TEXT, created_at TEXT);
      INSERT INTO host_child_tasks VALUES ('child-a','session-a','turn-a','queue-a','2026-12-12');`);
    const original = readRecords(db, 15);
    assert.equal(original.child_tasks.count, 1);
    const changedQueue = { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "turn_queue" };
    db.exec("UPDATE host_turn_queue SET position=5");
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 15)), changedQueue);
    db.exec("UPDATE host_turn_queue SET position=2, item_revision=0");
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 15)), changedQueue);
    db.exec("UPDATE host_turn_queue SET item_revision=3; UPDATE host_child_tasks SET parent_turn_id='turn-b'");
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 15)), { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "child_tasks" });
  } finally { db.close(); }
});

test("protects the child result projection even if the original queue has not yet recorded its Turn", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE host_turn_queue(ordinal INTEGER PRIMARY KEY, queue_id TEXT, session_id TEXT, auth_subject_id TEXT,
      start_command_id TEXT, prompt TEXT, state TEXT, turn_id TEXT, reason_code TEXT, queued_at TEXT, position INTEGER, item_revision INTEGER);
      INSERT INTO host_turn_queue VALUES (1,'queue-a','child-a','device-a','start-a','original request','queued',NULL,NULL,'2026-12-12',1,0);
      CREATE TABLE host_child_tasks(child_session_id TEXT PRIMARY KEY, parent_session_id TEXT, parent_turn_id TEXT, queue_id TEXT, created_at TEXT);
      INSERT INTO host_child_tasks VALUES ('child-a','session-a','turn-a','queue-a','2026-12-12');
      CREATE TABLE turns(id TEXT PRIMARY KEY, session_id TEXT, command_id TEXT, request_hash TEXT,
        status TEXT, provider_session_id TEXT, auth_subject_id TEXT, attempt_id TEXT, native_turn_id TEXT);
      INSERT INTO turns VALUES ('child-turn','child-a','start-a','hash-a','completed','native-session','device-a','attempt-a','native-a');
      INSERT INTO turns VALUES ('later-turn','child-a','start-b','hash-b','completed','native-session','device-a','attempt-b','native-b');
      CREATE TABLE timeline_items(session_id TEXT, item_id TEXT, kind TEXT, status TEXT, revision INTEGER, content_json TEXT);
      INSERT INTO timeline_items VALUES ('child-a','result-child-turn','system','completed',1,'{"message":"original result"}');
      INSERT INTO timeline_items VALUES ('child-a','result-later-turn','system','completed',1,'{"message":"later result"}');`);
    const original = readRecords(db, 15);
    assert.equal(original.child_task_results.count, 1);
    db.exec("UPDATE timeline_items SET content_json='{}' WHERE item_id='result-later-turn'");
    assert.doesNotThrow(() => assertOriginalRecords(original, readRecords(db, 15)));
    db.exec("UPDATE timeline_items SET content_json='{}' WHERE item_id='result-child-turn'");
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 15)),
      { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "child_task_results" });
  } finally { db.close(); }
});

test("detects changes to the original dispatch binding and recovery phase", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE execution_intents(
      id TEXT PRIMARY KEY, session_id TEXT, turn_id TEXT, auth_subject_id TEXT, command_id TEXT, ordinal INTEGER,
      actor_kind TEXT, kind TEXT, resource_id TEXT, payload_json TEXT, request_hash TEXT, request_format_version INTEGER,
      source_sequence INTEGER, commit_id TEXT, runtime_generation INTEGER, attempt_id TEXT, state TEXT, claim_owner_id TEXT,
      claim_owner_generation INTEGER, native_request_id TEXT, result_code TEXT, result_json TEXT);
      INSERT INTO execution_intents VALUES ('intent-a','session-a','turn-a','device-a','command-a',0,'device','start_turn',
        'turn-a','{}','hash-a',2,1,'commit-a',3,'attempt-a','dispatching','owner-a',2,'native-a',NULL,NULL);`);
    const legacy = readRecords(db, 4);
    db.exec("ALTER TABLE execution_intents ADD COLUMN dispatch_context_json TEXT");
    db.prepare("UPDATE execution_intents SET dispatch_context_json=?").run('{"flyxTurnId":"turn-a"}');
    assert.doesNotThrow(() => assertOriginalRecords(legacy, readRecords(db, 4)));

    const original = readRecords(db, 5);
    assert.equal(original.execution_intents.count, 1);
    db.prepare("UPDATE execution_intents SET dispatch_context_json=?").run('{"flyxTurnId":"turn-b"}');
    const changed = { message: "UPDATE_PREFLIGHT_ORIGINAL_RECORDS_CHANGED", group: "execution_intents" };
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 5)), changed);
    db.prepare("UPDATE execution_intents SET dispatch_context_json=?, state='pending'").run('{"flyxTurnId":"turn-a"}');
    assert.throws(() => assertOriginalRecords(original, readRecords(db, 5)), changed);
  } finally { db.close(); }
});
