# SYNOVA-SF03-CORS-LISTEN-1A 交付回执（临时）

本文件是 wf-quick-01 deliver-stage 的临时 receipt，**在最终 candidate 前删除**（最终 diff 不含 `out/`）。

| 项 | 值 |
|---|---|
| Ticket | 04ebbdecd99882ea7cc291af90afead5 |
| Issue | synova-agent/CompanyOS#599 |
| 基线 | 231f5ed469440e3256a72540e97ee016577702c5 |
| 分支 | companyos/04ebbdecd99882ea7cc291af90afead5 |
| 范围 | 仅 SF-03：CORS 精确 allowlist + 默认 loopback 监听面 |

交付：`src/security/network-exposure.ts`、`src/server.ts`、`src/mvp-server.ts`、`docker-compose.yml`、
`tests/security/sf03-network-exposure.test.ts`、`docs/sf03-cors-listen-1a.md`、`README.md`。

验证：`npx tsc --noEmit` 0；新测试 55 passed；security 目录 433 passed / 4 skipped；
middleware-order + setup-guide 26 passed；build exit 0；`git diff --check` 0。
SF-01/02/04/05/06/07/08 仍 OPEN；未部署、未接触真实客户数据。
