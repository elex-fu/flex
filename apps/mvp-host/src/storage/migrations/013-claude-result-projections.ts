import type Database from "better-sqlite3";
import { validateTableContracts } from "./schema-constraints.js";

// A Claude stream result is not written to the Provider's JSONL. Save its
// bounded terminal projection next to the immutable receipt, leaving v12
// receipts readable but without enough information for this contract.
export function validateClaudeResultProjections(db: Database.Database): void {
  validateTableContracts(db, { claude_result_projections: {
    columns: ["session_id", "turn_id", "attempt_id", "assistant_uuid", "status"], primaryKey: ["session_id", "turn_id", "attempt_id"], nullable: [],
  } });
}

export function applyClaudeResultProjectionsMigration(db: Database.Database): void {
  db.transaction(() => {
    if (db.prepare("SELECT 1 FROM schema_migrations WHERE version=13").get()) { validateClaudeResultProjections(db); return; }
    if (!db.prepare("SELECT 1 FROM schema_migrations WHERE version=12").get()) throw new Error("CLAUDE_RESULT_PROJECTIONS_REQUIRE_012");
    db.exec(`CREATE TABLE claude_result_projections (
      session_id TEXT NOT NULL, turn_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
      assistant_uuid TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
      PRIMARY KEY (session_id, turn_id, attempt_id),
      FOREIGN KEY (session_id, turn_id, attempt_id) REFERENCES native_terminal_receipts(session_id, turn_id, attempt_id)
    )`);
    validateClaudeResultProjections(db);
    db.prepare("INSERT INTO schema_migrations(version,applied_at) VALUES(13,?)").run(new Date().toISOString());
  })();
}
