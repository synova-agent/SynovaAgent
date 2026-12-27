# SYNOVA-SF02-WHITELIST-WRITE-AUTH-1A — deliver receipt

- Ticket: `6e8cada4a30b0234dfda36844ec6f2f0`
- Issue: `synova-agent/CompanyOS#603`
- Baseline: Synova `main @ 1ab18692d7846f672a62f23721b2136ccf0aba1f`
- Scope: SF-02 **authentication gate only** — sentinel whitelist is read-only
  (GET/HEAD); `/api/ontology/ingest` leaves the whitelist; no/invalid JWT → 401.

## Changes

- `src/middleware/auth.ts`: `isWhitelisted(path, method)` (exported); sentinel
  early-returns `method === 'GET' || method === 'HEAD'` before suffix whitelist
  (blocks trailing-slash / `.html` / `.js` bypass); `/api/ontology/ingest`
  removed; call site passes `req.method`.
- `tests/security/sf02-whitelist-write-auth.test.ts` (new, 41 tests): A1–A5.
- `tests/security/org-source-http.test.ts`: old anonymous-write assertions now
  401 + no write; other U-1/U-2 assertions preserved.
- `tests/mcp/tool-definitions.test.ts` DS4: ingest is 401; graph/knowledge still
  whitelisted; sentinel GET/HEAD whitelist + POST 401.
- `README.md`, `docs/sf02-whitelist-write-auth.md` (new): new rule, limits.

## Verification (Node 22.23.2)

- `npx tsc --noEmit` — exit 0
- `npx vitest run tests/security/sf02-whitelist-write-auth.test.ts` — 41 passed
- targeted 5 files (new + org-source + mcp DS4 + auth middleware) — 151 passed
- `tests/security/` — 26 files, 516 passed, 4 skipped
- `tests/contract/` + `tests/user-visible/` — 19 files, 116 passed
- `vitest run --changed <base>` (TMPDIR=/private/tmp) — 100 files, 1267 passed, 4 skipped
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `git diff --check` / `scripts/check-architecture.sh` / `scripts/check-secrets.sh` — exit 0

## Limits (not fixed here)

- SF-07 role authorization remains OPEN; SF-01/06/07/08 OPEN, SF-09 PARTIAL.
- MCP stdio `ingest_document` HTTP bridge sends no Authorization →
  `DEV_MODE=false` now gets 401 (out-of-write-set follow-up; documented).
- No UI change, no deploy, no real customer data, no Secret printed.

This receipt is temporary (`wf-quick-01`) and is deleted again in the next commit.
