# SYNOVA-SF01-LLM-CONFIG-LOOPBACK-1A — deliver receipt (temporary)

- Ticket: `47ecb3d8f385f95f181e96712ed90152`
- Issue: `synova-agent/CompanyOS#605`
- Baseline: Synova `main @ e4d3d1e88e7b13ce5e890919194a6cecc0a3b5d9`
- Branch: `companyos/47ecb3d8f385f95f181e96712ed90152`
- Scope: SF-01 **pre-auth LLM config loopback entry gate only**

## Changes

- `src/security/llm-config-exposure.ts` (new): pure `isLoopbackRemoteAddress`,
  `isLoopbackHostHeader`, `hasForwardingHeader`, `evaluateLlmConfigLoopback` +
  Express middleware factory `createLlmConfigLoopbackGate()`.
- `src/server.ts`: `app.use('/api/llm', createLlmConfigLoopbackGate())` immediately
  before `app.use(llmConfigRoutes)`; JWT order / LLM handler untouched.
- `tests/security/sf01-llm-config-loopback.test.ts` (new, 32 tests): A1–A5,
  pure helpers + real Express/real HTTP (non-loopback remote via request-level
  socket.remoteAddress override; missing Host via raw HTTP/1.0; duplicate Host via raw).
- `README.md`, `docs/sf01-llm-config-loopback.md` (new): rule and residuals.

## Verification (Node 22.23.2)

- `npx tsc --noEmit` — exit 0
- `npx vitest run tests/security/sf01-llm-config-loopback.test.ts` — 32 passed
- new + llm-config routes/user-visible + middleware-order + sf03 + sf04 — 6 files, 150 passed
- `tests/security` + middleware auth tests + routes/auth — 31 files, 611 passed, 4 skipped
- `tests/contract` + `tests/user-visible` + llm-related suites — 21 files, 150 passed
- `TMPDIR=/private/tmp npx vitest run --changed e4d3d1e88e7b…` — 23 files, 300 passed
  (with macOS default TMPDIR the 3 pre-existing enterprise-scan files fail;
  the same 37 failures reproduce at the untouched baseline — path-authorizer realpath quirk)
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `git diff --check` / `scripts/check-architecture.sh` / `scripts/check-secrets.sh` — exit 0

## Limits (not fixed here)

- `baseUrl` SSRF allowlist remains OPEN (residual); SF-06/07/08 OPEN; SF-09 PARTIAL.
- SF-01 is NOT fully closed; only this pre-auth loopback entry gate.
- No UI change (no Before/After visual evidence applicable); no deploy, no real data,
  no Secret printed.

This receipt is temporary (`wf-quick-01`) and is deleted again in the next commit.
