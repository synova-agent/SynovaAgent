# SYNOVA-RUNTIME-BASELINE-1A · 结果摘要（CompanyOS #683）

基线：`synova-agent/SynovaAgent origin/main @ 3e0723128eb915bb909ca5e79acd44862f88be91`
分支：`companyos/a1678c0c645e1f040c36de0d73433291`

## 已交付

1. **生产入口启动回归修复**：`src/runtime/dsh/sidecar.ts` 仅修改 sidecar CLI 直接执行判定
   （新增纯函数 `isDirectSidecarCli`），单文件 bundle `dist/backend.mjs` 导入 sidecar 模块不再误判为
   CLI 并提前以 `SIDECAR_NOT_RUNNING` 退出；真实直接运行 sidecar CLI 行为不变（exit 1 +
   `SIDECAR_NOT_RUNNING`）。未改 sidecar 生命周期/协议/版本。
2. **隔离可运行基线脚本**：`scripts/deploy/synova-runtime-baseline.mjs` — 清理 `dist/` 后构建，
   对生产入口与源入口分别验证：非 dev、loopback、动态端口、0700 临时 data dir、无 LLM key、
   临时随机 JWT/master key（不打印/不落证据）；`/health` 200；`/api/status` `devMode:false`/
   `llmConfigured:false`；`/api/healthz` 诚实 degraded；受保护端点无/错 Bearer 401；合成管理员
   注册/登录/受权成员读回、orgId 一致；同 data dir 重启重登录/成员读回；SQLite `db.backup()`
   一致性备份 + `integrity_check=ok` + 恢复新目录再读回；回收进程/目录；输出脱敏 JSON 与日志。
3. **回归/契约测试**：新增 `tests/runtime/synova-runtime-baseline.test.ts`，追加
   `tests/runtime/dsh/sidecar.test.ts`；相关 3 个测试文件 23 条测试全部通过。
4. **文档与证据**：`docs/synova/deployment/RUNTIME-BASELINE-1A.md`；
   `out/synova-runtime-baseline-1a/runtime-baseline.json`、各阶段脱敏日志、构建/测试/diff-check
   原始输出与 `receipt.md` 六字段回执。

## 实测结论（2027-01-01，本机隔离运行）

- 生产入口与源入口均启动成功，`/health` 200（`Synova-Agent` 0.1.0）；`SIGTERM` 优雅退出 exit 0。
- 非 dev、无 LLM key：`/api/status` `devMode:false`、`llmConfigured:false`；`/api/healthz` 返回
  `degraded`（`llm_connectivity` 等诚实降级）。
- `/api/enterprise/status` 无 Bearer / 错 Bearer 均 401；合成管理员注册/登录/成员读回成功，
  orgId 一致；同 data dir 重启后重新登录、成员与 orgId 保留；备份 `integrity_check=ok`；恢复
  新目录后再次登录/读回成功；临时目录全部清理。
- 已知缺口（本片不修、已披露）：企业/邀请等内存 Map 导致重启后 `/api/enterprise/status` 404；
  生产 bundle **41 个唯一动态 sentinel 模块加载失败**（82 条原始日志、loader `errors=41`、
  `degradedModules` 41 项）且 `adapters/` 不可读（1 条）；源入口同类失败 0、46 个哨兵注册。
- 其他未验证/阻塞：DSH sidecar 未安装/未验证；公开 `/api/auth/register`、`/api/enterprise/register`
  风险；SF-01–SF-08 未全关闭；不证明多用户邀请注册、任务/工作流、真实 LLM/客户数据、生产/
  IAM/SSO/DPA/部署/G2–G4。

## 本地检查原始结果

- `npm run build`：exit 0（`out/synova-runtime-baseline-1a/build-output.log`）
- `npm run lint`（`tsc --noEmit`）：exit 0（`lint-output.log`）
- `npx vitest run tests/runtime/dsh/sidecar.test.ts tests/runtime/dsh/sidecar-lifecycle.test.ts tests/runtime/synova-runtime-baseline.test.ts`：3 files passed / 23 tests passed（`vitest-runtime.log`）
- `git diff --cached --check`：exit 0（`diff-check.log`）
- 本地 `bash scripts/ci/core-tests.sh --event manual`：exit 1，仅因既有 `tests/contract/known-divergences.yaml`/`known-red.yaml` 的 `expiry: 2026-12-31` 在系统日期 2027-01-01 过期（5 failed / 87 passed），相关清单不在写集，未修改（`core-tests-manual.log`；详见 `receipt.md`）。
- 完整 `tests/runtime/dsh/` 扫描：23 files passed / 3 skipped / 1 failed（`domain-context-scan.test.ts` 授权根链接规范化，与改动无关），176 passed / 40 skipped（`vitest-runtime-all-dsh.log`）。
- 权威 CI（`core-gates / core (pull_request_target)`）与 exact-head 复验按 CompanyOS 流程在 PR 上进行。

## 非范围 / 声明

未改企业/邀请持久化、认证/注册/角色/权限、DSH sidecar、生产 bundle sentinel/适配器加载、
领域 schema、UI、A+/COS 合同/allowlist、CI、依赖、配置/真实 DB/凭据；未部署；未接真实模型/客户数据。
本片只证明隔离、合成的独立后端可启动性、认证失败关闭、SQLite 用户名册跨重启保留与一致性备份
恢复可用，不证明完整客户版本或生产/G2–G4。
