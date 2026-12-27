# SYNOVA-SF06-JWT-REVOCATION-PERSIST-1A — deliver receipt (temporary)

- Ticket: `a8916441b44662ca2db95098228ebd79`
- Issue: `synova-agent/CompanyOS#607`（SF-06）
- Baseline: Synova `main @ 40c4f9c97579c6a7c3f0ddac39120cc5a07b6965`
- Branch: `companyos/a8916441b44662ca2db95098228ebd79`
- Scope: only SF-06 — default JWT TTL 7d → 8h; jwt jti revocation persisted to SQLite

## Changes

- `src/store/migrations/010-jwt-revocations.ts` (new): `jwt_revocations`
  (`jti TEXT PRIMARY KEY`, `expires_at INTEGER NOT NULL`, `revoked_at TEXT NOT NULL`)
  + `ix_jwt_revocations_expires_at`; `CREATE ... IF NOT EXISTS`, idempotent.
- `src/store/schema-migration.ts`: register 010, `SCHEMA_VERSION = 10` (001–009 untouched).
- `src/services/jwt-revocation-store.ts` (new): injected better-sqlite3 store;
  `revoke(jti, exp, revokedAt)` / `isRevoked(jti, now)` / `purgeExpired(now)` / `clear()`;
  parameterized SQL only; `JwtRevocationStoreError` with code/phase/retryable.
- `src/middleware/auth.ts`: default TTL `8 * 3600` (`JWT_EXPIRY` positive int still overrides);
  `revokeToken` writes DB (and keeps memory Set fast path); `isTokenRevoked` checks memory then
  `jwt_revocations`; `clearRevokedTokens` clears both; DB-not-initialized test fallback logs
  warn; DB read error → fail-closed 401 `Token revocation check failed`; DB write error →
  fail-loud typed error.
- `tests/security/sf06-jwt-revocation.test.ts` (new, 29 tests): A1–A6.
- 7 existing schema-version assertions synced 9 → 10 (manager-acceptance v8→v10 rehearsal
  updated only for the new version).
- `docs/sf06-jwt-revocation-persistence.md` (new) + `README.md` (`JWT_EXPIRY` row, SF-06 section).

## Verification (Node 22.23.2)

- `npx tsc --noEmit` — exit 0
- `npx vitest run tests/security/sf06-jwt-revocation.test.ts` — 29 passed
- `TMPDIR=/private/tmp npx vitest run tests/security tests/middleware/auth.test.ts tests/middleware/auth.integration.test.ts tests/routes/auth.test.ts tests/store/schema-migration.test.ts tests/store/schema-migration-idempotency.test.ts tests/store/migrations tests/store/metric-observations-migration.test.ts tests/store/metric-readings-schema.test.ts tests/manager-acceptance/migration.test.ts tests/enterprise-scan/migration.test.ts tests/l4/threshold-parameter-store.test.ts` — 43 files / 739 passed, 4 skipped
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `git diff --check` — exit 0; `scripts/check-architecture.sh` — exit 0;
  `scripts/check-secrets.sh` — exit 0

## Limits (not fixed here)

- Only SF-06 default TTL + jwt revocation persistence; SF-07/08 remain OPEN, SF-09 PARTIAL.
- No JWT format / role / refresh contract change. No deploy, no live DB, no real customer data.
- No UI change → no Before/After visual evidence applicable.

This receipt is temporary (`wf-quick-01`) and is deleted again in the next commit.
