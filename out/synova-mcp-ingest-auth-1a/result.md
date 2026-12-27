# SYNOVA-MCP-INGEST-AUTH-1A — deliver receipt (temporary)

- Ticket: `15bd89090380f7ca7cde68d99f67e0ed`
- Issue: `synova-agent/CompanyOS#604`（SF-02 follow-up）
- Baseline: Synova `main @ 25e7313c55bf1d5ccb3f943b3080bd92d113f45b`
- Branch: `companyos/15bd89090380f7ca7cde68d99f67e0ed`
- Scope: only the MCP stdio `ingest_document` localhost HTTP bridge explicit JWT auth

## Changes

- `src/mcp/tool-definitions.ts`: new `resolveMcpIngestAuth` (exported) +
  `MCP_JWT_MAX_LENGTH=4096`; reads `SYNOVA_MCP_JWT` (trim → non-empty,
  no control chars/newlines, ≤4096, three-part base64url JWT), adds
  `Authorization: Bearer <token>` beside `Content-Type: application/json` on the
  unchanged `POST ${httpBase()}/api/ontology/ingest` URL/body. Missing/blank/
  invalid → `{ok:false, code:'MCP_AUTH_REQUIRED', error}` with no fetch call.
- `tests/mcp/ingest-auth.test.ts` (new, 23 tests; mock `globalThis.fetch`, env
  saved/restored): A1 valid token/Bearer/unchanged request/passthrough,
  A2 missing/blank → no fetch, A3 CR/LF/control/overlong/malformed → no fetch,
  A4 other MCP tools do not get the token.
- `docs/mcp-ingest-auth.md` (new) + `README.md`: operator setup (placeholder only),
  org claim rule, TTL/revocation limits, explicit boundaries.
- No server whitelist/auth/JWT/RBAC/DB/COS/CI/vitest config changes.

## Verification (Node 22.23.2)

- `npx tsc --noEmit` — exit 0
- `npx vitest run tests/mcp/ingest-auth.test.ts` — 23 passed
- `npx vitest run tests/mcp` — 6 files / 92 passed, 3 skipped
- `npx vitest run tests/security tests/middleware/auth.test.ts tests/middleware/auth.integration.test.ts tests/routes/auth.test.ts` — 31 files / 611 passed, 4 skipped
- `TMPDIR=/private/tmp npx vitest run --changed 25e7313c55bf…` — 34 files / 396 passed
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `git diff --check` — exit 0; `scripts/check-architecture.sh` — exit 0;
  `scripts/check-secrets.sh` — exit 0

## Limits (not fixed here)

- Only SF-02 follow-up explicit MCP auth; SF-01 `baseUrl` residual remains OPEN,
  SF-06/07/08 OPEN, SF-09 PARTIAL; no deploy, no real customer data.
- Server still validates signature/expiry/revocation and org rules; invalid JWT → 401/403.
- No UI change → no Before/After visual evidence applicable.

This receipt is temporary (`wf-quick-01`) and is deleted again in the next commit.
