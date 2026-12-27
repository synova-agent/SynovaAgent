# SYNOVA-SF01-BASEURL-SSRF-1A — deliver receipt (temporary)

- Ticket: `c0f2f873a0273f6b725af0f04957b4b3`
- Issue: `synova-agent/CompanyOS#606`
- Baseline: Synova `main @ d35b1bdde2e1ffc9c9d18cc1de93f8becab2fb57`
- Branch: `companyos/c0f2f873a0273f6b725af0f04957b4b3`
- Scope: SF-01 **LLM baseUrl origin allowlist residual only**

## Changes

- `src/providers/index.ts`: export `PROVIDER_DEFAULTS` (single source),
  `defaultBaseUrlForProvider(type)` and `isProviderType(value)`; provider creation unchanged.
- `src/security/llm-base-url-policy.ts` (new): `validateLlmBaseUrl(provider, rawBaseUrl, env?)`
  + `parseAllowedLlmBaseUrlOrigins` — http(s) only, no userinfo/query/hash/whitespace/control;
  allows only canonical provider-default origin or explicit `SYNOVA_LLM_ALLOWED_BASE_URLS`
  origins; invalid entries ignored (never wildcard); stable `LLM_BASE_URL_NOT_ALLOWED` code.
- `src/routes/llm-config.ts`: config save and test fetch both validate via the same policy
  before saving/fetching; 400 `VALIDATION_ERROR` for config, 200 ok:false `VALIDATION_ERROR`
  for test; `/api/llm/test` fetch now uses `redirect:'error'`; deepseek empty default comes
  from the provider index single source.
- `tests/security/sf01-llm-baseurl-allowlist.test.ts` (new, 32 tests): A1–A4 pure policy +
  real Express route behavior (no save / no fetch on denial; allowlist allow; redirect target
  0 hits).
- `tests/routes/llm-config.test.ts`, `tests/user-visible/llm-config.integration.test.ts`:
  env-only temporary allowlist for their local mock upstream origin (saved/restored, assertions
  unchanged).
- `README.md`, `docs/sf01-baseurl-allowlist.md` (new): contract, explicit allowlist semantics
  and limits.

## Verification (Node 22.23.2)

- `vitest run tests/security/sf01-llm-baseurl-allowlist.test.ts` — 32 passed
- `vitest run tests/routes/llm-config.test.ts tests/user-visible/llm-config.integration.test.ts
  tests/security/sf01-llm-config-loopback.test.ts tests/llm-config-frontend.test.ts` — 4 files, 85 passed
- `vitest run tests/security tests/contract tests/routes/auth.test.ts tests/routes/ga-auth.test.ts
  tests/routes/middleware-order.test.ts tests/user-visible tests/llm-config-frontend.test.ts
  tests/routes/llm-config.test.ts` — 54 files, 815 passed, 4 skipped
- `tsc --noEmit` — exit 0
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `git diff --check` / `scripts/check-architecture.sh` / `scripts/check-secrets.sh` — exit 0

## Limits

- Only the HTTP API baseUrl submission path is constrained; direct `createProvider()`/operator
  env baseUrl remains operator trust domain.
- No DNS resolution / pinning / rebinding defense.
- #605 loopback gate is still required; SF-07/08 OPEN, SF-09 PARTIAL; SF-01 is NOT declared
  fully closed. No deploy, no real data, no Secret printed, no UI change (no Before/After
  visual evidence applicable).

This receipt is temporary (`wf-quick-01`) and is deleted again in the next commit.
