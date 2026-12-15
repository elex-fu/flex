import type Database from "better-sqlite3";
import { validateTableContracts } from "./schema-constraints.js";

export function validateHostTurnQueueSchema(db: Database.Database): void {
  validateTableContracts(db, { host_turn_queue: {
    columns: ["ordinal", "queue_id", "session_id", "auth_subject_id", "start_command_id", "prompt", "state", "turn_id", "reason_code", "queued_at"],
    primaryKey: ["ordinal"], nullable: ["prompt", "turn_id", "reason_code"],
    unique: [["queue_id"], ["start_command_id"], ["turn_id"]],
    foreignKeys: [{ columns: ["session_id"], parent: "sessions", target: ["id"] }, { columns: ["turn_id"], parent: "turns", target: ["id"] }],
    constraints: ["CHECK (state IN ('queued', 'started', 'cancelled', 'blocked'))",
      "CHECK ((state IN ('queued', 'blocked')) = (prompt IS NOT NULL))", "CHECK ((state = 'started') = (turn_id IS NOT NULL))"],
  } });
}

export function applyHostTurnQueueMigration(db: Database.Database): void {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 14").get()) { validateHostTurnQueueSchema(db); return; }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 13").get()) throw new Error("HOST_TURN_QUEUE_REQUIRES_013");
    db.exec(`CREATE TABLE host_turn_queue (
      ordinal INTEGER PRIMARY KEY,
      queue_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      auth_subject_id TEXT NOT NULL,
      start_command_id TEXT NOT NULL UNIQUE,
      prompt TEXT,
      state TEXT NOT NULL CHECK (state IN ('queued', 'started', 'cancelled', 'blocked')),
      turn_id TEXT UNIQUE REFERENCES turns(id),
      reason_code TEXT,
      queued_at TEXT NOT NULL,
      CHECK ((state IN ('queued', 'blocked')) = (prompt IS NOT NULL)),
      CHECK ((state = 'started') = (turn_id IS NOT NULL))
    );
    CREATE INDEX host_turn_queue_session_order ON host_turn_queue(session_id, ordinal);
    CREATE INDEX host_turn_queue_pending_order ON host_turn_queue(ordinal) WHERE state = 'queued';
    CREATE INDEX host_turn_queue_session_pending ON host_turn_queue(session_id, ordinal) WHERE state = 'queued';`);
    validateHostTurnQueueSchema(db);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(14, ?)").run(new Date().toISOString());
  })();
}
