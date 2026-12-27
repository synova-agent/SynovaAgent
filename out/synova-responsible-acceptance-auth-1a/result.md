# SYNOVA-RESPONSIBLE-ACCEPTANCE-AUTH-1A — deliver receipt (temporary)

- Ticket: `245e7aa1805fd468a3c4d0828ea862d2`
- Issue: `synova-agent/CompanyOS#609`
- Baseline: Synova `main @ c19d8228e95c7fc723daf361f7879e54c1d46098` (#608)
- Branch: `companyos/245e7aa1805fd468a3c4d0828ea862d2`
- Scope: ManagerAcceptance creation auth → current `Goal.responsibleUserId`; owner-change permanent invalidation

## Changes

- `Goal.responsibleAssignmentVersion?: number` (default 0): actual responsible change +1
  (same-value reassignment no increment); not in goalContentVersionOf.
- ManagerAcceptance create: only `goal.responsibleUserId === actor.subjectId` (active same-org
  UserStore human) may accept. No role / department / displayName / assignedTo fallback.
  Non-responsible / unassigned → 403 ROLE_NOT_ALLOWED, no write.
- Accepted record stores responsibleAssignmentVersion in accepted_by_json internal field;
  public acceptedBy stays exactly type/subjectId/displayName/role.
- deriveStatus checks goalContentVersion + current responsibleUserId + responsible version:
  owner change → outdated (A→B→A never revives); legacy record without version → outdated.
- list/get open to same-org active authenticated users; cross-org remains 404 (no leak).
- Idempotency: replay re-derives current status; cross-responsible reuse of old key →
  409 IDEMPOTENCY_CONFLICT (no old acceptance returned, no write).
- Old M1 semantics preserved: supersede, single active, append-only immutable rows,
  declaration, scope, error shapes, routes, tables. No schema/migration change.
- Tests: updated manager-acceptance integration (#609 responsible setup, broadened read),
  new responsible-acceptance-auth.test.ts (15), #608 goal-responsible-id test adds version
  assertions; docs `docs/responsible-acceptance-implementation-1a.md` + README/related doc.

## Verification (Node 22.23.2)

- `vitest run tests/manager-acceptance tests/routes/goal-responsible-id.test.ts
  tests/routes/goal-experience.integration.test.ts tests/routes/workspace-data.test.ts
  tests/routes/workspace-goal-creation.integration.test.ts` — 8 files / 135 passed
- `vitest run tests/security tests/contract` — 41 files / 715 passed, 4 skipped
- `tsc --noEmit` — exit 0
- `npm run build` — exit 0 (`dist/backend.mjs OK (6.9M)`)
- `bash scripts/check-architecture.sh` — exit 0
- `bash scripts/check-secrets.sh` — exit 0
- `git diff --check` — exit 0
- `bash scripts/check-security.sh` — exit 1: 2 pre-existing baseline violations
  (new Function in src/cycles/overflow-compute.ts; existing http log strings),
  reproduced identically on pristine c19d8228 worktree → not introduced by this ticket.

## Limits / not done

- Synova backend only: no COS UI, no C5, no allowlist/contract change, no real data, no deploy.
- No G2/C5/G3/G4 claim, no SF-01–08 full-closure claim.
- No schema / migration / CI / vitest config change.

This receipt is temporary (`wf-quick-01`) and is deleted in the next commit.
