# SYNOVA-SF04-DEV-ADMIN-OPTIN-1A 交付回执（临时）

本文件是 wf-quick-01 deliver-stage 的临时 receipt，**在最终 candidate 前删除**（最终 diff 不含新增 `out/`）。

| 项 | 值 |
|---|---|
| Ticket | 3f021a9edae3efca9f07cda370386846 |
| Issue | synova-agent/CompanyOS#602 |
| 基线 | 49e39fd83f184dd95c1fdcff3b9e9c6a3b589da0 |
| 分支 | companyos/3f021a9edae3efca9f07cda370386846 |
| 范围 | 仅 SF-04：DEV_MODE 不再默认自动 admin，须显式 SYNOVA_ALLOW_DEV_ADMIN=true 且无 JWT_SECRET |

交付：`src/middleware/auth.ts`、`vitest.config.ts`、
`tests/security/sf04-dev-admin-optin.test.ts`、`README.md`、`docs/sf04-dev-admin-hardening.md`。

验证：`npx tsc --noEmit` exit 0；新测试 1 file / 22 passed；
auth 单元 + 集成 2 files / 44 passed；`tests/security/` 25 files / 467 passed, 4 skipped；
`npm run build` exit 0（`dist/backend.mjs OK (6.9M)`）；`git diff --check` 0；
`check-secrets` 0；`check-architecture` 0；`check-as-any` 1（既有注释误报，changed files 未命中）。
SF-01/02/06/07/08 仍 OPEN，SF-09 PARTIAL；未部署、未接真实客户数据。
