# Synova 独立后端可运行基线（SYNOVA-RUNTIME-BASELINE-1A）

> 范围：隔离、合成、本机 loopback 的可运行基线；**不部署、不接真实模型/客户数据、不是完整客户版本**。
> 对应任务卡：CompanyOS Issue #683；基线分支 `origin/main @ 3e0723128eb915bb909ca5e79acd44862f88be91`。

## 1. 本片交付了什么

1. **修复生产入口启动回归**（`src/runtime/dsh/sidecar.ts`，仅 CLI 直接执行判定）：
   - 旧判定 `resolve(process.argv[1]) === fileURLToPath(import.meta.url)` 在单文件 bundle
     `dist/backend.mjs` 中恒真——主服务与 bundled sidecar 共享同一入口文件，主服务尚未监听就被
     sidecar CLI 抢占，以 `SIDECAR_NOT_RUNNING` 退出。
   - 新增纯函数 `isDirectSidecarCli(entry, moduleUrl)`：只有模块自身与入口文件都是 `sidecar.*`
     时才视为直接运行 sidecar CLI；bundle 入口 `backend.mjs` 判定为 false，主服务正常启动。
   - 真实直接调用 sidecar CLI 行为不变（`node --import tsx src/runtime/dsh/sidecar.ts --action status`
     仍返回 exit 1 + `SIDECAR_NOT_RUNNING`）；sidecar 版本、安装路径、start/stop/status/logs/supervise
     生命周期与协议未改，旧测试未删弱。
2. **新增隔离基线脚本** `scripts/deploy/synova-runtime-baseline.mjs`：默认清理 `dist/` 后执行
   `npm run build`，分别对生产入口与源入口跑完整合成基线，输出脱敏 JSON 与日志。
3. **新增回归/契约测试**：
   - `tests/runtime/dsh/sidecar.test.ts` 追加直接执行判定回归（source/compiled sidecar 为 true，
     `backend.mjs` 自身路径相等时为 false，缺失/非法 URL 为 false）；
   - `tests/runtime/synova-runtime-baseline.test.ts` 用真实 esbuild 单文件 bundle 导入 `sidecar.ts`
     验证不再被 CLI 抢占，并覆盖 env 白名单、日志解析与脱敏契约。
4. **基线证据**：`out/synova-runtime-baseline-1a/runtime-baseline.json`、脱敏日志、构建/测试/diff-check
   原始输出与 `receipt.md` 六字段回执（本片结果只保存在 `out/synova-runtime-baseline-1a/**`；
   `out/result.md` 保持基线内容，不属本片写集）。

## 2. 如何复跑

环境要求：Node.js 22（仓库当前 CI 版本）、已执行 `npm ci`、可用的 `npm` 与 `bash`
（现有 `npm run build` 调用 `scripts/desktop/build-backend.sh`）。

```bash
npm ci
# 默认：清理 dist/ → npm run build → 生产入口 + 源入口完整基线 → 写出证据
node scripts/deploy/synova-runtime-baseline.mjs

# 复用已有 dist/backend.mjs（不重新构建）
node scripts/deploy/synova-runtime-baseline.mjs --skip-build

# 自定义证据目录（默认 out/synova-runtime-baseline-1a）
node scripts/deploy/synova-runtime-baseline.mjs --output-dir <dir>
```

脚本退出码（三态）：`0` = 基线断言全部通过；`1` = 基线断言真红；`2` = 环境/构建/检查自身失败
（如 `npm run build` 失败、`dist/backend.mjs` 缺失）。脚本在 `finally` 中回收子进程与临时目录，
并显式退出以避免驱动句柄拖住事件循环。

### 隔离配方（脚本实际执行）

- 独立临时 `data dir` / `home dir` / `backup dir` / `restore dir`，权限 `0700`（`mkdtemp` + `chmod 0700`）；
- `SYNOVA_HOST=127.0.0.1`、动态空闲 `PORT`（非 3000）、`NODE_ENV=production`；
- 仅 `SYNOVA_DATA_DIR` + `SYNOVA_DB_PATH=<temp>/synova.db`；不触真实 DB/配置/凭据；
- 不继承 `DEV_MODE`、`SYNOVA_ALLOW_DEV_ADMIN`、任何 LLM 供应商 key（`LLM_API_KEY` /
  `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` 等）或外层 `JWT_SECRET` / `CREDENTIAL_MASTER_KEY`；
  子进程 env 采用显式白名单构造；
- `JWT_SECRET`（48 字节随机 base64url）与 `CREDENTIAL_MASTER_KEY`（48 字节随机 hex）在进程内生成，
  仅通过子进程 env 注入；合成管理员密码同样随机生成；token 只在内存中用于请求，**不打印、不写文件证据**；
- 证据只保留安全字段/计数/哈希（临时目录只记哈希与 `0700`），脱敏同时兜底清洗 JWT / Bearer / `sk-` 形态，
  写出前执行泄漏扫描；
- 仅访问本机 loopback；不调用 LLM、不访问外网、不读取真实客户数据，不改 COS/A+ 或任何部署配置。
  针对既有启动期 MCP bridge 的 `npx -y` 行为，子进程 env 显式设置 `npm_config_offline=true` 与隔离空
  `npm_config_cache`（未缓存包立即 `ENOTCACHED` 失败、不发起 registry 请求），并将代理指向本机不可达端口
  作为外网兜底封锁；实测无残留 `npx` 子进程，临时目录全部清理成功。

脚本对每个入口（`source` = `node --import tsx src/index.ts`，`production` = `node dist/backend.mjs`）
各跑一遍：初始启动 → 认证/合成组织读回 → 同 data dir 重启 → SQLite 一致性备份 + `integrity_check`
→ 备份恢复到新目录再启动/登录/读回 → 停止并清理。备份使用 `better-sqlite3` 的 `db.backup()`（SQLite
backup API），**不是**直接 `cp` 活跃 DB；恢复是把该一致性备份复制到全新临时目录的 `synova.db`。

## 3. 基线实测结果（2027-01-01，本机隔离运行）

证据文件：`out/synova-runtime-baseline-1a/runtime-baseline.json`（五条脚本断言全部 `true`，
`source.status=pass`、`production.status=pass`）。

| 项 | 源入口 | 生产入口 | 说明 |
|---|---|---|---|
| 启动与 `/health` | 200，`status: ok`，`name: Synova-Agent` | 200，`status: ok`，`name: Synova-Agent` | 生产入口不再以 `SIDECAR_NOT_RUNNING` 提前退出；日志中无 sidecar CLI 错误条目 |
| `/api/status` | `devMode:false`、`llmConfigured:false`、`hasApiKey:false`、`gatewayHost:null` | 同左 | 非 dev、无 LLM key |
| `/api/healthz` | 200；总体 `degraded`；`llm_connectivity`、`last_sentinel_run`、`data_freshness`、`watchdog_alive` 为 `degraded`，`database`/`disk_free_gb` 为 `ok` | 同左 | 诚实报告降级，不把 `/health` 200 当完整健康 |
| 受保护 `/api/enterprise/status` 无 Bearer / 错 Bearer | 401 / 401 | 401 / 401 | 认证失败关闭 |
| 合成管理员注册 → 登录 → `GET /api/enterprise/members` | 200 → 200（token 已签发且不落证据）→ 200，成员数 1，含合成管理员，orgId 一致 | 同左 | 用现有 `/api/enterprise/register`、`/api/auth/login`、`/api/enterprise/members` |
| 同 data dir 重启后重新登录 / 成员读回 | 200 / 200，orgId 与成员保留 | 同左 | UserStore / 成员名册持久（SQLite） |
| 重启后 `GET /api/enterprise/status`（带有效 Bearer） | **404** | **404** | 已知内存 Map 缺口：企业登记/邀请等未持久化（本片不修） |
| SQLite 一致性备份 + `PRAGMA integrity_check` | `ok`；备份约 1.0 MB | `ok`；备份约 1.0 MB | `better-sqlite3.backup()`，非 `cp` 活 DB |
| 备份恢复到全新临时目录后启动/登录/成员读回 | 200 / 200 / 200，orgId 与成员保留 | 同左 | 恢复数据可用 |
| SIGTERM 停止与临时目录清理 | 全部优雅退出（exit 0），4 个临时目录全部移除 | 同左 | 异常路径也尝试回收子进程 |
| 真实直接 sidecar CLI（`--action status`） | exit 1 + `SIDECAR_NOT_RUNNING` | — | 原行为不变 |
| 动态 sentinel 加载失败（唯一模块数） | **0** | **41** | 原始日志 82 条（41 模块各重复 1 次日志）；loader 汇总 `errors:41`；`degradedModules` 41 项（phase 2 `sentinel-register`） |
| 适配器目录不可读 | 0 条 | **1 条** | `[builtins] adapters/ 目录不可读 — 哨兵注册失败` |
| sentinel 注册汇总 | 46 个文件驱动哨兵注册，0 错误 | 5 个注册、0 错误、41 错误 | 生产 bundle 动态加载缺口 |

### 生产 bundle 动态 sentinel 降级的含义

生产 `dist/backend.mjs` 中 `extensions/sentinels/*/aggregate.ts` 动态 `import()` 的 TS compute
模块未被打包器收进单文件产物（报 `Cannot find module .../extensions/sentinels/<name>/computes/...`），
因此 41 个文件驱动哨兵动态加载失败并进入 `degradedModules`；`adapters/` 目录也不可读。源入口经 tsx
直接读取仓库内 TS 文件，无此失败（46 个注册）。**本片按写集边界不重写领域打包器**，只在证据与
文档中显式计数披露；生产入口能启动不等于领域加载完整。

## 4. 已知阻塞与明确不宣称（未修 / 未验证）

- **企业/邀请存储仍为内存 Map**：`enterprises` / `invitations` / `imaBindings` / `gaAccessTokens`
  在进程内内存，重启后 `GET /api/enterprise/status` 返回 404；用户名册、成员与 orgId 经 SQLite
  UserStore 持久，可重新登录和读回。本片不改企业/邀请持久化（留待客户多用户切片）。
- **生产 bundle 动态 sentinel / 适配器降级**：41 个动态 sentinel 加载失败、`adapters/` 不可读；
  本片不改打包器、`extensions/**` 或 sentinel。基线不把 `/health` 200 当作完整客户可用。
- **DSH sidecar 未安装/未验证**：本机无固定版本 DSH sidecar 安装与生命周期验证；DSH/LLM 真实会话、
  真实模型调用均未验证。
- **公开注册端点风险**：`/api/auth/register` 与 `/api/enterprise/register` 为已有公开免认证入口，
  存在角色/org 相关风险，不能直接作为客户生产注册入口；需后续受控邀请注册/身份治理切片。
- **未关闭事项**：SF-01–SF-08 未全部关闭；不证明多用户邀请注册、任务/工作流、真实模型/LLM 对话、
  真实客户数据、生产 IAM/SSO/DPA、部署或 G2–G4。
- **CI 门禁阻塞（写集外既有问题，未绕过）**：首轮 exact-head `core-gates / core (pull_request_target)`
  （run 6656 / job 8664）步骤 0–8（类型/构建/Secrets/workflow 配对反例等）通过，步骤 9 在
  `tests/contract/` 阶段失败：既有 `tests/contract/known-divergences.yaml` 与 `known-red.yaml`
  的 `expiry: 2026-12-31` 在 runner 日期 2027-01-01 已过期（`REGISTRY_LEDGER_EXPIRED`），
  2 files / 5 tests 失败、87 passed。该目录与登记表不在本片写集，未延长/弱化/修改，未绕过 CI；
  CI 阻塞待 CTO/创始人决定另开切片修复过期登记或处置，当前不得合并、不宣称生产/多用户/任务工作流。
- 本片未改 COS/A+ 合同、A+ allowlist、Synova 路由/认证/企业存储/打包器/CI/依赖/真实 DB/凭据。

## 5. 与任务写集边界

允许并实际改动：`src/runtime/dsh/sidecar.ts`（仅 CLI 直接执行判定 + 最小导出纯函数）、
`tests/runtime/dsh/sidecar.test.ts`（追加回归）、新增 `tests/runtime/synova-runtime-baseline.test.ts`、
新增 `scripts/deploy/synova-runtime-baseline.mjs`、新增 `docs/synova/deployment/RUNTIME-BASELINE-1A.md`、
新增 `out/synova-runtime-baseline-1a/**`。`out/result.md` 不属本片 §4 写集，保持基线内容未改。

未改：`src/routes/**`、`src/deploy/**`、`src/sentinel/**`、`extensions/**`、`packages/**`、`electron/**`、
`scripts/desktop/**`、其它 `scripts/**`、`contracts/**`、`tests/contract/**`、`.gitea/**`、根 `package.json`/lockfile/依赖、
DSH/vendor、`products/companyos`、COS 仓库、配置/真实 DB/凭据。

## 6. 回滚

回滚本片 merge commit 即可移除 sidecar CLI 判定修复、基线脚本、测试、文档与证据；不涉及数据库 schema
迁移或生产数据，临时目录由脚本清理，无线上部署回滚动作。
