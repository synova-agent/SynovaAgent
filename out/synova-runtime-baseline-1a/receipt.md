# SYNOVA-RUNTIME-BASELINE-1A · 六字段回执（CompanyOS #683）

基线：`origin/main @ 3e0723128eb915bb909ca5e79acd44862f88be91`（worktree `companyos/a1678c0c645e1f040c36de0d73433291`）

## 1. 实际改动（写集内）

| 文件 | 改动 |
|---|---|
| `src/runtime/dsh/sidecar.ts:23` | 引入 `basename`（仅供入口判定）。 |
| `src/runtime/dsh/sidecar.ts:897-921` | 抽取纯函数 `isDirectSidecarCli(entry, moduleUrl)`：只有模块自身与入口均为 `sidecar.{ts,js,mjs,cjs}` 才判定为直接运行 CLI；`dist/backend.mjs` 导入 bundled 模块不再被误判；`invokedDirectly` 改调该纯函数。未改 sidecar 生命周期/协议/版本。 |
| `tests/runtime/dsh/sidecar.test.ts:13-14, 99-121` | 追加 3 条直接执行判定回归（source/compiled sidecar=true，`backend.mjs` 自相等=false，缺失/非法 URL=false）；旧测试未删弱。 |
| `tests/runtime/synova-runtime-baseline.test.ts`（新增 180 行） | 5 条测试：真实 esbuild 单文件 bundle 导入 `sidecar.ts` 回归、基线子进程 env 白名单（不继承 DEV_MODE/dev-admin/LLM keys/外层密钥，npm offline + 代理兜底）、日志解析统计、脱敏/泄漏扫描、脚本契约。 |
| `scripts/deploy/synova-runtime-baseline.mjs`（新增 910 行） | 隔离基线脚本：默认清理 `dist/` → `npm run build`；分别跑生产入口与源入口：0700 临时 data/home/backup/restore dir、动态 loopback 端口、非 dev、无 LLM key、临时随机 JWT/master key；验证 `/health`、`/api/status`、`/api/healthz`、无/错 Bearer 401、合成管理员注册/登录/成员读回、同 data dir 重启、SQLite `db.backup()` + `PRAGMA integrity_check` + 新目录恢复读回、SIGTERM 优雅退出与临时目录清理、直接 sidecar CLI 行为不变；显式记录生产 bundle sentinel 降级；三态退出码 0/1/2；全程脱敏与泄漏扫描。 |
| `docs/synova/deployment/RUNTIME-BASELINE-1A.md`（新增 136 行） | 启动/复跑配方、实测结果、已修/未修边界、已知阻塞（含写集外过期登记表导致的 CI 阻塞）与回滚。 |
| `out/synova-runtime-baseline-1a/**` | 脱敏 JSON（`runtime-baseline.json`）、各阶段原始脱敏日志、`build-output.log`、`lint-output.log`、`vitest-runtime.log`、`vitest-runtime-all-dsh.log`、`core-tests-manual.log`、`diff-check.log`、本回执（本片结果只保存在此目录）。 |

未改（符合 §4 禁止项）：`src/routes/**`、`src/deploy/**`、`src/sentinel/**`、`extensions/**`、`packages/**`、`electron/**`、`scripts/desktop/**`、其它 `scripts/**`、`contracts/**`、`tests/contract/**`、`.gitea/**`、根 `package.json`/lockfile/依赖、DSH/vendor、`products/companyos`、COS 仓库、配置/真实 DB/凭据、`docs/authority/DOCS-REGISTRY.yaml`（不在写集）。`out/result.md` 已按技术评审意见回退至基线 `3e072312` 内容（不属本片 §4 写集，本片结果不再写入该文件）。

## 2. A 表原始输出（摘要，完整证据见 `runtime-baseline.json` 与各 `.log`）

- **A1 生产入口启动回归 — PASS**
  - `node scripts/deploy/synova-runtime-baseline.mjs` 默认干净构建：`npm run build` 退出码 0，产物 `dist/backend.mjs`（6.9M，见 `build-output.log`）。
  - 生产入口 `node dist/backend.mjs`：`/health` → HTTP 200 `{status:"ok",name:"Synova-Agent",version:"0.1.0"}`；进程保持存活；`SIGTERM` 优雅退出 exit 0；日志中 sidecar CLI 错误条目数 0；断言 `A1_productionEntryStarts=true`。
  - 真实直接运行 sidecar CLI（`node --import tsx src/runtime/dsh/sidecar.ts --action status --dsh-home <temp>`）：exit 1、`code=SIDECAR_NOT_RUNNING`、`retryable=false`（`sidecar-cli-direct.log`）。
- **A2 认证失败关闭 / 无秘密 / 诚实降级 — PASS**
  - 源入口与生产入口 `/api/status` 均：`devMode:false`、`llmConfigured:false`、`hasApiKey:false`、`gatewayHostConfigured:false`。
  - 两入口 `/api/healthz` 均 HTTP 200、`overall:"degraded"`；`llm_connectivity`、`last_sentinel_run`、`data_freshness`、`watchdog_alive` 为 `degraded`，`database`、`disk_free_gb` 为 `ok`。
  - `assertions.A2_nonDevStatusAndHonestDegradedHealthz=true`。
  - 临时 JWT_SECRET / CREDENTIAL_MASTER_KEY / 合成密码 / token 仅在进程内存与子进程 env；证据目录扫描（JWT `eyJ...` / `Bearer <token>` / `sk-...` 形态）无命中；日志与 JSON 写入前均执行 `findSensitiveLeak` 断言。
  - 子进程 env 采用白名单，不继承 `DEV_MODE`、`SYNOVA_ALLOW_DEV_ADMIN`、`LLM_API_KEY` / `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` 等；针对启动期 MCP bridge 既有 `npx -y` 行为显式设置 `npm_config_offline=true`、隔离空 `npm_config_cache` 与代理兜底，实测无外网请求、无残留 `npx` 子进程。
- **A3 合成组织读回 — PASS**
  - 两入口：无 Bearer `GET /api/enterprise/status` → **401**；错 Bearer → **401**。
  - 合成管理员经 `/api/enterprise/register` → 200（返回 orgId）；`/api/auth/login` → 200 且签发 token（token 不落证据）；受权 `GET /api/enterprise/members` → 200，包含该合成管理员；`GET /api/enterprise/status` 受权读取 → 200，orgId 与登录 payload/注册 orgId 一致。
  - `assertions.A3_authFailClosedAndSyntheticOrgReadback=true`。
- **A4 重启 / 备份恢复 / 清理 — PASS**
  - 同一临时 data dir 重启（同临时密钥）：`/health` 200；重新登录 200；members 200 仍含合成管理员；orgId 保留；两入口一致。
  - 重启后受权 `GET /api/enterprise/status` → **404**（如实记录 enterprise/invitation 内存 Map 缺口，本片不修）。
  - 备份：`better-sqlite3` `db.backup()`（SQLite backup API，非 `cp` 活 DB），备份文件大小约 1.0 MB；`PRAGMA integrity_check` → **`ok`**。
  - 恢复：将一致性备份复制到全新 0700 临时目录 `synova.db`，启动后 `/health` 200、登录 200、members 200 仍含合成管理员、orgId 保留；两入口一致。
  - 清理：SIGTERM 全部优雅退出（exit 0），两入口各 4 个临时目录全部移除（`allRemoved=true`），无 `/tmp`/`$TMPDIR` 残留 baseline 目录。
  - `assertions.A4_restartBackupRestore=true`。
- **A5 降级诚实 / 边界 — PASS**
  - 生产 bundle 动态 sentinel 加载失败：**41 个唯一 sentinel 模块**（原始日志 82 条，重复计数；loader 汇总 `errors:41`；`degradedModules` 41 项，phase 2 `sentinel-register`）；`adapters/` 目录不可读：**1 条**日志。
  - 源入口：动态加载失败 **0**；文件驱动哨兵 46 个注册、0 错误。
  - `assertions.A5_degradationDisclosure=true`。
  - `runtime-baseline.json.knownGaps` 明确列出：企业/邀请内存 Map 重启 404；生产 bundle 41 sentinel 失败/适配器不可读；DSH sidecar 未安装/未验证；公开 `/api/auth/register`、`/api/enterprise/register` 风险；SF-01–SF-08 未全关闭；不证明多用户邀请/任务工作流/真实 LLM/客户数据/生产/IAM/SSO/DPA/G2–G4。
- **A6 质量 / 写集 / 原始输出**
  - `npm run lint`（`tsc --noEmit`）→ exit 0（`lint-output.log`）。
  - `npx vitest run tests/runtime/dsh/sidecar.test.ts tests/runtime/dsh/sidecar-lifecycle.test.ts tests/runtime/synova-runtime-baseline.test.ts` → **3 files passed, 23 tests passed**（`vitest-runtime.log`）。
  - `git diff --cached --check` → exit 0、无输出（`diff-check.log`）。
  - 完整 `tests/runtime/dsh/` 扫描（`vitest-runtime-all-dsh.log`）：23 文件通过 / 1 文件失败（`domain-context-scan.test.ts`，在 `enterprise-scan/preflight.ts` 报「授权根本身是链接或发生规范化变化」，与本片改动的 `sidecar.ts`/测试/脚本无关；其余 176 测试通过、40 既有 skipped）。
  - 本地 `bash scripts/ci/core-tests.sh --event manual`（`core-tests-manual.log`）→ exit 1：`tests/contract/storage-backend.conformance.test.ts` 与 `tests/contract/conformance/meta.test.ts` 因既有登记表 `tests/contract/known-divergences.yaml` / `known-red.yaml` 的 `expiry: 2026-12-31` 在系统日期 **2027-01-01** 已过期（`REGISTRY_LEDGER_EXPIRED`），5 条 contract 测试失败；其余 87 通过。两清单及 `tests/contract/**` 不在本片写集，未修改。
  - **exact-head CI（首轮 a804001f0fc320a29d77fd6be235d96cd5485287，run 6656 / job 8664）**：步骤 0–8（工作区/预检/npm ci/工具链/类型/构建/Secrets/workflow 配对反例）全部 success；步骤 9「实际核心测试」在 `tests/contract/` 阶段因上述既有过期登记表失败（`Test Files 2 failed | 9 passed (11)`、`Tests 5 failed | 87 passed (92)`、`CORE-TESTS RESULT rc=1 contract_passed=87 ... reason=contract-zero-assertions`），affected tests 未执行。未延长/弱化登记表、未修改 `tests/contract/**`、未绕过 CI；按技术评审意见停在既有 CI 门禁阻塞点，等待 CTO/创始人决定。

## 3. 与 DEV DOC 偏差

- 无功能性偏差；所有实现改动在 §4 写集内，未修改企业/邀请存储、认证/注册/路由、打包器、sentinel、DSH sidecar 生命周期、CI/依赖/合同/A+。
- 依验收「无 LLM/外网」要求，基线脚本对既有启动期 MCP bridge 的 `npx -y` 增加**子进程离线/代理封锁**（`npm_config_offline=true` + 隔离空 cache + 本机不可达代理），不修改产品代码。
- `README.md` 未改（DEV DOC 标注「如需」；文档入口已在本片专用部署文档内）。
- 技术评审 REQUEST_CHANGES 意见已执行：`out/result.md` 回退至基线 `3e072312` 内容（V5 §4 写集不包含该文件），本片结果仅保留在 `out/synova-runtime-baseline-1a/**`（含本 `receipt.md`）；保留 sidecar 修复、测试、脚本与基线证据；未修改/延长 `tests/contract/**` 过期登记表、未绕过 CI。
- 本地证据额外保留 `vitest-runtime-all-dsh.log` 与 `core-tests-manual.log` 以如实呈现上面两项与本片无关的既有失败；未隐藏。
- `out/synova-runtime-baseline-1a/*.log` 被仓库 `.gitignore:8` 的 `*.log` 忽略，提交时按任务要求显式 `git add -f` 纳入 out 证据（运行时脚本仍正常生成这些文件）。

## 4. 未验证项 / 已知阻塞

- 企业登记/邀请/IMA/GA access 仍为内存 Map，重启后 `/api/enterprise/status` 404（用户名册/成员/orgId 经 SQLite 持久）；本片按停点不改。
- 生产 bundle 41 个动态 sentinel 加载失败、`adapters/` 不可读；本片不改打包器/`extensions/**`/sentinel，仅披露；`/health` 200 不代表完整客户可用。
- DSH sidecar 未安装/未验证；DSH 会话与真实 LLM 调用未执行。
- 公开免认证 `/api/auth/register`、`/api/enterprise/register` 风险仍在；本片不改认证/注册/角色。
- SF-01–SF-08 未全关闭；多用户邀请注册、任务/工作流、真实模型/客户数据、生产 IAM/SSO/DPA、部署、G2–G4 均未验证/不宣称。
- 本片未改任何真实配置/DB/凭据；未部署；未改 COS/A+ 合同或 allowlist。
- 权威 CI（core-gates）与 exact-head 复验待 PR 提交后按 CompanyOS 流程执行。

## 5. 需 CTO 裁定

- 已确认的 CI 门禁阻塞：既有 `tests/contract/known-divergences.yaml` / `known-red.yaml` 的 `expiry: 2026-12-31` 在 2027-01-01 过期，导致 exact-head `core-gates` contract 阶段红（`core-tests-manual.log` 已本地复现）；这些文件不在本片写集，**未修改/延长/绕过**。新 head 已推送供复审；CI 未正当解决前不得合并、不宣称生产/多用户/任务工作流完成，停在阻塞点等待 CTO/创始人决定另开切片修复过期登记或处置。
- 生产 bundle 动态 sentinel 降级（41 项）按 DEV DOC 停点 #3「可接受降级但必须披露」处理；请确认本片不重写打包器的边界。

## 6. 回滚

回滚本片 PR 的 merge commit 即可移除 sidecar CLI 判定修复、基线脚本、回归测试、文档与 out 证据；无数据库 schema 变更、无真实数据/配置变更、无部署动作。临时目录与进程由脚本 `finally` 清理并在证据中记录（`allRemoved=true`）。
