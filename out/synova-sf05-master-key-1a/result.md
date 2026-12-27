# SYNOVA-SF05-MASTER-KEY-1A 交付回执（临时）

本文件是 wf-quick-01 deliver-stage 的临时 receipt，**在最终 candidate 前删除**（最终 diff 不含 `out/`）。

| 项 | 值 |
|---|---|
| Ticket | ab43c7e106aaa684535df5d5824d3f28 |
| Issue | synova-agent/CompanyOS#601 |
| 基线 | af50f1ad367d5e1d01505ec0cb2a29e9e531772d |
| 分支 | companyos/ab43c7e106aaa684535df5d5824d3f28 |
| 范围 | 仅 SF-05：显式强 CREDENTIAL_MASTER_KEY，移除 ENGINE_TOKENS 回退与 compose 默认口令 |

交付：`src/security/master-secret.ts`、`tests/security/master-secret.test.ts`、`docker-compose.yml`、
`README.md`、`docs/sf05-master-key-hardening.md`、`tests/routes/middleware-order.test.ts`、
`tests/routes/workspace-access-write-endpoint.test.ts`。

验证：`npx tsc --noEmit` exit 0；`master-secret.test.ts` 20 passed；
master-secret + middleware-order + workspace-access-write-endpoint 3 files 60 passed；
`tests/security` 24 files 445 passed / 4 skipped；smoke 等 6 files 62 passed；
thresholds 18 passed；`npm run build` exit 0；`git diff --check` 0；
`check-secrets` 0；`check-architecture` 0；`check-as-any` 1（32 处既有注释误报，changed files 未命中）。
enterprise-scan 3 files 37 failed / 23 passed 与 baseline `af50f1ad` 同跑完全相同（既有环境失败）。
SF-01/02/04/06/07/08 仍 OPEN；未部署、未接触真实客户数据。
