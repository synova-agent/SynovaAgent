# SYNOVA-GOAL-RESPONSIBLE-ID-1A — deliver receipt (temporary)

- Ticket: `45592726c761412742444523d5511d84`
- Issue: `synova-agent/CompanyOS#608`
- Baseline: Synova `main @ a5def11d775b4767d4aa7200ac254658cc885ad9`
- Branch: `companyos/45592726c761412742444523d5511d84`
- Scope: stable `Goal.responsibleUserId` + admin-only assignment/readback (负责人接受前置)

## Changes

- `src/growth/goal-types.ts`: `Goal.responsibleUserId?: string` — stable auth userId/sub,
  not displayName; `assignedTo` remains display-only.
- `src/growth/goal-store.ts`: `getGoalResponsibleUserId()` and `setGoalResponsibleUserId()`
  (resolveEntityNode → updateNode, preserve other props, returns previous value, errors loud,
  uses injected `systemClock` — no new direct clock read).
- `src/routes/workspace-data.ts`: `PUT /api/workspace/goals/:goalId/responsible` — same-org admin
  only (`requireOrgId` + `req.rbac.role==='admin'`), body exactly `{responsibleUserId: string}`,
  target verified via authoritative UserStore (exists, active, same org), writes GOAL props +
  audit (actor=admin sub, old/new responsibleUserId only). `GET` same path — same-org
  authenticated readback, null when unassigned. Cross-org/missing 404; non-admin 403.
- `tests/routes/goal-responsible-id.test.ts` (new, 34 tests): real express + JWT + RBAC +
  SqliteGraphStore + UserStore + AuditService; A1–A5.
- `docs/goal-responsible-user-id.md` (new), `README.md`: contract, limits, and explicit
  “old ManagerAcceptance authorization unchanged; owner acceptance not implemented yet”.

## Verification (Node 22.23.2)

- `vitest run tests/routes/goal-responsible-id.test.ts` — 34 passed
- `vitest run` 18 related files (routes/goal-store/manager-acceptance/security/goal-ui/l4/deploy) — 18 files / 312 passed
- `vitest run tests/security tests/contract` — 41 files / 715 passed, 4 skipped
- `tsc --noEmit` — exit 0
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `git -c core.whitespace=cr-at-eol diff --check` — exit 0 (CRLF file; baseline `workspace-data.ts` is CRLF)
- `scripts/check-architecture.sh` — exit 0; `scripts/check-secrets.sh` — exit 0
- local `vitest run --changed a5def11d` — 52 passed files / 3 pre-existing enterprise-scan
  files fail (37 failed / 23 passed) identically on pristine `a5def11d` (verified in detached
  baseline worktree); CI on win-host-runner is the merge authority.

## Limits

- `responsibleUserId` is a stable identity field only; it is not yet an authorization input.
- Old ManagerAcceptance authorization (same-department manager) is untouched; owner acceptance
  / replacement is a later ticket.
- `goalContentVersionOf` unchanged (responsibleUserId not in its content fields); no UI, no
  schema/DB migration, no real data, no deploy, no secret.

This receipt is temporary (`wf-quick-01`) and is deleted again in the next commit.
