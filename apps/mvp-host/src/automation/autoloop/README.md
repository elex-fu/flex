# Autoloop protocol reuse

Pinned source: `KKKKhazix/agent-autoloop` commit `1129b084bee6b0a333ac2dbb03109c79f4880862` (MIT, see LICENSE).

These four small, stateless files reuse the upstream Job, prompt and receipt contract. No Hub runtime, database, scheduler or CLI is embedded. Local changes are import paths, the standalone Rule field type, and strict TypeScript/lib annotations in validate.ts. Update them together against the pinned upstream protocol tests.
