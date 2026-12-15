import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { requestReceipt } from "./automation/watch-request.mjs";

test("local monitor emits stable identities without a cursor that can lose events", () => {
  const dir = mkdtempSync(join(tmpdir(), "flyx-monitor-")), file = join(dir, "request.json");
  try {
    assert.match(requestReceipt(file), /^没事可做/);
    writeFileSync(file, JSON.stringify({ id: "request-1", summary: "Fix a bug", detail: "A concrete acceptance condition" }));
    const first = requestReceipt(file); assert.equal(requestReceipt(file), first);
    assert.match(first, /development.requested/);
    writeFileSync(file, JSON.stringify({ id: "request-1", summary: "Fix a bug", detail: "Updated acceptance condition" }));
    assert.notEqual(requestReceipt(file), first);
    writeFileSync(file, JSON.stringify({ id: "request-1", summary: "x", detail: "x", command: "rm -rf /" }));
    assert.throws(() => requestReceipt(file), /Request requires/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
