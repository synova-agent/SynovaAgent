# SYNOVA-WORK-SIGNAL-INGRESS-1A｜交付结果说明

- 工单：#647 / `1b6ed8a8a9b44c8966f62839b88aa128`；项目 `synova`；基线 `gitea/main @ 4a88e8f7df01d4d99fc20cd86a6800f9e1fc3bf0`
- 分支：`companyos/1b6ed8a8a9b44c8966f62839b88aa128`

## 实际改动

- 新增 `src/work-signals/**`：独立 loopback 只读 HTTP 服务（仅 GET，`127.0.0.1`）、本地 admin CLI（`sources init/authorize/pause/resume/revoke/list`，无 HTTP 写 API）、外部 0600 env 严格加载、非秘密原子状态文件（`sources.json`）、QQ/163 IMAP TLS 只读连接器（Node 内置 `tls`，EXAMINE + BODY.PEEK 最小 headers/文本前缀，163 ID，候选 ≤20）、Gitea `synova-agent/COS` PR 对话/review 评论只读连接器（仅 GET、loopback、repo 白名单、PR ≤20/评论总量 ≤200）、规范化事件/稳定 eventId/不透明 cursor/短摘录清洗 ≤200、安全固定错误码与 degraded。
- 新增 `tests/work-signals/**`：70 条合成/本地 fake IMAP TLS、fake Gitea HTTP、真实 loopback HTTP 与真实 CLI 子进程用例（覆盖 DEV DOC A1–A4）。
- 新增 `docs/synova/work-signal-ingress.md`：API/字段/游标/admin/env/只读边界/T4 约束/已知限制。
- `docs/authority/DOCS-REGISTRY.yaml`：按 `docs/AGENTS.md`「新文件须登记」追加 1 条 `DOC-647-01`（纯登记，无规则/脚本改动）。
- `out/result.md`：本交付说明（workflow deliver 阶段产物）。

未改：Synova 既有 server/routes/services/sentinel/connectors/业务数据、COS 仓库/A+、CI workflow、依赖/lock、凭据、客户版 CompanyOS、DSH、`package.json`（Synova `core-gates` 将 `package.json` 列为受信 CI 输入，改动会触发 `core-trusted-input-changed` cannot judge；因此未加 npm script，改为直接调用 `node --import tsx src/work-signals/cli.ts`，与 npm script 等价）。

## 与 DEV DOC 偏差 / 口径说明

1. `serve` 推荐旗标为 `--env-path <path>`（同时兼容 `--env-file` 别名）。原因：Node 20.6+/22 运行时会在任意位置识别 `--env-file` 并抢先读取（缺失时由 Node 直接报错）；`--env-path` 保证本 CLI 的固定安全错误码可控。env 文件安全语义/约束与 DEV DOC 完全一致（DEV DOC 允许 CLI 口号微调且已文档化+测试）。
2. 未实现可选的 `GET /api/work-signals/v0.1/events/{eventId}`（文档声明未实现，A+ 不应列出）。
3. 401 额外返回 `WWW-Authenticate: Bearer realm="synova-work-signals", scope="worksignals:read"`（安全固定头，无内容泄漏）。
4. strict 0600/0700 权限检查仅在 POSIX 强制；Windows 无 POSIX mode 语义，依赖本机账户/OS ACL（已按平台条件兼容并保留 POSIX 全部断言）。
5. `package.json` 未改：CI 首轮 `core-gates / core (pull_request_target)` 因 `package.json` 属受信 CI 输入而 `cannot judge: core-trusted-input-changed`（exit 2）；已恢复 `package.json` 至基线，剔除 npm script（不属必需交付），CLI 通过 `node --import tsx src/work-signals/cli.ts` 调用。
6. 新模块不直取系统时钟：`cli.ts`/`service.ts` 改用共享 `src/services/clock.ts` 的 `systemClock`（CI 第二轮 `tests/contract/time-injection.test.ts` 棘轮发现新文件直取 `new Date()`；已改为注入 clock 并本地复跑通过）。

## 验证（实际执行）

- `npx tsc --noEmit`（本地 `./node_modules/.bin/tsc --noEmit`）→ exit 0
- `npx vitest run tests/work-signals` → 9 files / 70 tests 全部通过
- `npx vitest run tests/contract/time-injection.test.ts` → 10 tests 通过（新模块零直取系统时钟，使用共享 `systemClock` 注入）
- `bash scripts/check-architecture.sh` → exit 0
- `bash scripts/check-secrets.sh` → exit 0
- `bash scripts/doc-system/doc-registry-gate.sh` → exit 0（新文档已登记）
- `git diff --check` → exit 0
- `bash scripts/check-as-any.sh` → exit 1，但仅命中既有注释行（32 处，均不在 `src/work-signals/**`；新模块 `as any`/`as never`/`as unknown` = 0）
- `bash scripts/doc-system/check-doc-truth.sh` → exit 1（既有 C2：`LOOP.md` 组数 11 ≠ `pre-commit-check.sh` 6，与本票无关且不在写集）
- Synova 实际 CI 必需 context（`core-gates / core (pull_request_target)`）在 PR 创建后如实记录。

## 未验证 / 阻塞

- **T4 受控真实只读样本未执行**：本机未发现运营者通过外部 0600 env 文件提供的 QQ/163/Gitea 凭据（按纪律不自行读取/复制/输出任何凭据，也不以假样本冒充真实）。合成夹具已完整覆盖只读/字段/游标/负例；真实样本需运营者提供外部 0600 env（QQ/163 若旧授权码已暴露须新码）后按文档 §6 复测。
- 未接入 COS/A+；未部署生产；不宣称真实客户业务数据、G2–G4、IAM/SSO/DPA、真实工作账本。

## 回滚

回退本票 merge commit 即可（无 DB/依赖锁/CI/COS/A+ 变更）；停服并删除临时 `dataDir`。
