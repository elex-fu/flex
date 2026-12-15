import type Database from "better-sqlite3";
import { validateTableContracts } from "./schema-constraints.js";

export function validateQueueControlsAndChildTasksSchema(db: Database.Database): void {
  validateTableContracts(db, {
    host_turn_queue: {
      columns: ["position", "item_revision"],
      primaryKey: ["ordinal"],
      constraints: ["position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0)",
        "item_revision INTEGER NOT NULL DEFAULT 0 CHECK (item_revision >= 0)"],
    },
    host_child_tasks: {
      columns: ["child_session_id", "parent_session_id", "parent_turn_id", "queue_id", "created_at"],
      primaryKey: ["child_session_id"],
      unique: [["queue_id"]],
      foreignKeys: [
        { columns: ["child_session_id"], parent: "sessions", target: ["id"] },
        { columns: ["parent_session_id"], parent: "sessions", target: ["id"] },
        { columns: ["parent_turn_id"], parent: "turns", target: ["id"] },
        { columns: ["queue_id"], parent: "host_turn_queue", target: ["queue_id"] },
      ],
      constraints: ["CHECK (child_session_id <> parent_session_id)"],
    },
  });
}

export function applyQueueControlsAndChildTasksMigration(db: Database.Database): void {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE version = 15").get()) {
      validateQueueControlsAndChildTasksSchema(db);
      return;
    }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version = 14").get()) {
      throw new Error("QUEUE_CONTROLS_AND_CHILD_TASKS_REQUIRE_014");
    }

    // Keep the original ordinal for identity and cross-Session scan fairness.
    db.exec(`ALTER TABLE host_turn_queue ADD COLUMN position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0);
      ALTER TABLE host_turn_queue ADD COLUMN item_revision INTEGER NOT NULL DEFAULT 0 CHECK (item_revision >= 0);
      UPDATE host_turn_queue SET position = ordinal;
      DROP INDEX IF EXISTS host_turn_queue_session_pending;
      CREATE INDEX host_turn_queue_pending_position ON host_turn_queue(session_id, position, ordinal) WHERE state = 'queued';

      CREATE TABLE host_child_tasks (
        child_session_id TEXT NOT NULL PRIMARY KEY REFERENCES sessions(id),
        parent_session_id TEXT NOT NULL REFERENCES sessions(id),
        parent_turn_id TEXT NOT NULL REFERENCES turns(id),
        queue_id TEXT NOT NULL UNIQUE REFERENCES host_turn_queue(queue_id),
        created_at TEXT NOT NULL,
        CHECK (child_session_id <> parent_session_id)
      );
      CREATE INDEX host_child_tasks_parent ON host_child_tasks(parent_session_id, parent_turn_id, created_at, child_session_id);`);
    validateQueueControlsAndChildTasksSchema(db);
    db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES(15, ?)").run(new Date().toISOString());
  })();
}
