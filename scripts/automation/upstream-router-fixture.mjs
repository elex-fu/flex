// Optional compatibility fixture. Runs the pinned upstream Router in a fresh
// directory; it never reads an installed Router's state or starts an Agent CLI.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [source, root, workspace] = process.argv.slice(2);
if (!source || !root || !workspace) throw new Error("source, scratch root and workspace are required");
mkdirSync(root, { recursive: true, mode: 0o700 });
process.env.AGENT_AUTOLOOP_HOME = root;
process.env.AGENT_AUTOLOOP_RULES = join(root, "rules.json");
writeFileSync(process.env.AGENT_AUTOLOOP_RULES, JSON.stringify({
  sources: { local: { name: "Fixture source" } }, channels: {},
  agents: { dev: { name: "Fixture developer", worker: "fixture-worker", use: "codex", access: "edit" } },
  rules: [{ name: "develop", when: { source: "local", types: ["development.requested"] }, to: "dev", cwd: workspace,
    prompt: "Perform fixture development", parallel: 1, resume: true, tell: "needed" }],
}), { mode: 0o600 });
const runtime = await import(pathToFileURL(join(source, "host/runtime.ts")).href);
for (const [kind, name, key] of [["owner", "fixture-owner", "fixture-owner"], ["worker", "fixture-worker", "fixture-worker"], ["source", "local", "fixture-source"]]) {
  runtime.keepKeyHash(kind, name, createHash("sha256").update(key).digest("hex"));
}
const { serve } = await import(pathToFileURL(join(source, "host/http.ts")).href);
const server = serve(0);
server.once("listening", () => console.log(`FLYX_ROUTER_FIXTURE_READY http://127.0.0.1:${server.address().port}`));
let stopping = false;
function stop() {
  if (stopping) return; stopping = true;
  server.closeAllConnections();
  server.close(() => { runtime.db.close(); process.exit(0); });
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
