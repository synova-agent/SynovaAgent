# Synova 受管只读工作信号入口（work-signal ingress）

> 卡号：SYNOVA-WORK-SIGNAL-INGRESS-1A（#647）｜项目 `synova`｜合同 v3 `project-contract@c774131efeba5212`
> 范围：**独立 loopback 只读入口**（来源所属层）。只读 QQ/163 邮箱（IMAP TLS）与 Gitea `synova-agent/COS` PR 对话/review 评论，供后续 COS A+ 1.4 绑定；本模块**不改** COS/A+、Synova 主 API/业务数据/哨兵/客户版 CompanyOS，不送模型，不保存原文。
> 状态口径：仅 T4 受控试点能力（本机单用户、只读、3–5 真实样本、短摘录 ≤200、保留 ≤7 天由 COS 侧负责、无对外自动动作、非生产）；真实只读样本需运营者通过**仓库外 0600 env 文件**提供凭据，未提供时 fail closed，不以假样本冒充。

## 1. 边界与不变量

- **只读**：HTTP 仅 GET（POST/PUT/PATCH/DELETE/HEAD/OPTIONS → 405）；无 HTTP 写 API；admin 仅本地 CLI。邮箱只 `EXAMINE`/`UID SEARCH`/`BODY.PEEK`；Gitea 仅 GET。
- **无存储原文**：入口不持久化事件/短摘录/正文/附件/凭据；请求内存处理，结束释放。落盘只有非秘密 `sources.json`（授权/启停/配置）与 cursor（仅版本/实例/key）。日志仅安全字段。
- **无泄漏**：响应/错误/日志/cursor/state 不含凭据、完整邮箱地址、Message-ID 原文、完整正文、附件、原始 headers、原始上游错误/栈/URL/token。
- **无新依赖**：使用 Node 内置 `tls`/`net`/`http`/`crypto` 与 `fetch`；未改 `package-lock.json`/依赖。
- **隔离**：独立进程独立端口，仅绑定 `127.0.0.1`；不接入 Synova 主服务器/DB/哨兵/客户版 CompanyOS；不写经营读数/业务数据/第二账本；不写回来源平台。
- **飞书**：未接；本服务只含三条 canonical 来源，不出现飞书。
- **可选单条接口**：`GET /api/work-signals/v0.1/events/{eventId}` 未实现（不在 A+ 1.4 中列出）。

## 2. 来源实例（冻结）

| instanceId | sourceType（事件） | label | 只读来源 | 非秘密 config |
|---|---|---|---|---|
| `qq-email` | `email` | `QQ 邮箱` | `imap.qq.com:993` TLS，INBOX | `{folder:"INBOX"}` |
| `netease-163-email` | `email` | `163 邮箱` | `imap.163.com:993` TLS，INBOX，SELECT 前发 IMAP ID | `{folder:"INBOX"}` |
| `gitea-cos-pr-comments` | `gitea_pr_comment` | `Gitea COS PR 评论` | `synova-agent/COS` PR 对话 + review 评论，仅 GET | `{repo:"synova-agent/COS"}` |

## 3. 启动与本地 admin CLI

```bash
# 1) 初始化（幂等；不自动授权）
node --import tsx src/work-signals/cli.ts sources init --data-dir <dataDir> [--tenant-id <tenant>]
# 2) 显式授权/暂停/恢复/撤销（幂等；仅本地 CLI，无 HTTP 写 API）
node --import tsx src/work-signals/cli.ts sources authorize --data-dir <dataDir> --instance-id <instanceId>
node --import tsx src/work-signals/cli.ts sources pause     --data-dir <dataDir> --instance-id <instanceId>
node --import tsx src/work-signals/cli.ts sources resume    --data-dir <dataDir> --instance-id <instanceId>
node --import tsx src/work-signals/cli.ts sources revoke    --data-dir <dataDir> --instance-id <instanceId>
node --import tsx src/work-signals/cli.ts sources list      --data-dir <dataDir>
# 3) 启动独立 loopback 服务（端口缺省 3107；--port 0 由内核分配并输出实际端口）
node --import tsx src/work-signals/cli.ts serve --data-dir <dataDir> --port <n> --env-path <repo外0600文件>
```

- 说明：`package.json` 未改——Synova `core-gates` 将 `package.json` 列为受信 CI 输入，任何变更都会触发 `core-trusted-input-changed`（cannot judge），因此本模块通过 `node --import tsx src/work-signals/cli.ts ...` 直接调用（与 npm script 等价）；如需 `npm run work-signals` 别名，由 CTO 在 CI 受信输入流程外另行登记。
- 启动成功只输出一行：`READY http://127.0.0.1:<port>`；`SIGINT`/`SIGTERM` 干净退出。
- 命令参数示例使用 `--env-path <path>`（指向外部 0600 env 文件）。**口径微调说明**：Node 20.6+/22 运行时本身会在任意位置识别 `--env-file` 并读取该文件（缺失时由 Node 直接报错并打印路径），为避免运行时抢先处理与错误文案失控，CLI 推荐旗标命名为 `--env-path`；同时兼容别名 `--env-file`（文件存在时可用，缺失时由 Node 抢先报错；安全性/校验语义一致）。env 文件约束与 DEV DOC 冻结口径完全一致。
- 失败统一 `ERROR <安全码>` 到 stderr、非零退出；不打印 path/值/内容。
- 退出码：0 成功；非 0 失败（三态不适用于本 CLI：无“判不了”分支，所有校验失败均为固定安全码）。

### 3.1 env 文件（凭据唯一来源）

- 必须：仓库外、当前用户所有、非符号链接的普通文件、权限**严格 0600**（POSIX；Windows 无 POSIX mode 语义，改为要求本机账户/OS ACL 保护）、≤64KB、UTF-8 `KEY=VALUE`（允许空行与 `#` 注释）、白名单键、无 shell 展开/执行；未知键/重复键/非法行/非法值/仓库内/权限错/缺失 → fail closed。**不读取 `process.env` 作为凭据兜底。**
- 允许键（白名单冻结）：

| 键 | 必需 | 说明 |
|---|---|---|
| `WORK_SIGNAL_INGRESS_TOKEN` | 是 | 独立 bearer token（仅入站认证；固定 scope `worksignals:read`） |
| `WORK_SIGNAL_TENANT_ID` | 是 | 服务绑定 tenant（`[A-Za-z0-9._-]{1,128}`） |
| `WORK_SIGNAL_QQ_IMAP_USER` / `WORK_SIGNAL_QQ_IMAP_AUTH_CODE` | 否 | QQ 邮箱账号与授权码；两者同时存在才视为有凭据 |
| `WORK_SIGNAL_163_IMAP_USER` / `WORK_SIGNAL_163_IMAP_AUTH_CODE` | 否 | 163 邮箱账号与授权码；两者同时存在才视为有凭据 |
| `WORK_SIGNAL_GITEA_BASE_URL` | 否 | 默认 `http://127.0.0.1:3000`；仅 `http/https` + loopback 主机（`127.0.0.1`/`localhost`/`[::1]`），无凭据/路径/查询/片段，禁止重定向 |
| `WORK_SIGNAL_GITEA_TOKEN` | 否 | Gitea 只读 token；缺失则 `gitea-cos-pr-comments` 为 `not_configured` / 503 |
| `WORK_SIGNAL_GITEA_REPO` | 否 | 仅允许 `synova-agent/COS`（默认） |

- 缺 `WORK_SIGNAL_INGRESS_TOKEN` 或 `WORK_SIGNAL_TENANT_ID` → 启动失败。缺某来源凭据不阻止启动，但该来源 `/events` 固定 503 `credentials_unavailable` 且**零上游调用**。
- 安全错误码：`env_file_missing` / `env_file_symlink` / `env_file_not_regular` / `env_file_not_owned` / `env_file_permissions` / `env_file_too_large` / `env_file_unreadable` / `env_file_inside_repo` / `env_file_invalid_line` / `env_file_unknown_key` / `env_file_duplicate_key` / `env_file_invalid_value` / `missing_required_env`。

### 3.2 状态文件（`<dataDir>/sources.json`）

- `dataDir` 0700、`sources.json` 0600（POSIX mode；Windows 依赖本机账户目录 ACL）；schema `synova.work-signal-sources/1`：`{schema,tenantId,updatedAt,sources:[{instanceId,sourceType,label,tenantId,enabled,authorization,config,createdAt,updatedAt}]}`；`authorization ∈ unauthorized|authorized|revoked`。
- 仅非秘密配置/授权；不含凭据/地址/内容/事件。原子写：同目录 tmp（`O_EXCL` 0600）→ fsync → rename → fsync 目录。
- `init` 幂等：不存在才创建三条为 `unauthorized`/`enabled:true`；已存在合法则不改写不覆盖；已存在损坏/未知字段/非法值/权限过宽/符号链接 → fail closed 且不改写。
- `authorize` → `authorized`（显式人工恢复）；`revoke` → `revoked`；`pause` → `enabled:false`；`resume` → `enabled:true`。均幂等。**撤销后 `/events` 403 `source_revoked` 且零上游调用**。serve 每次请求读取同一 state，admin 变更即时生效。

## 4. HTTP API（仅 loopback；只读）

Base：`http://127.0.0.1:<port>/api/work-signals/v0.1`。

### 4.1 认证 / 租户 / 通用规则

- 所有请求：`Authorization: Bearer <WORK_SIGNAL_INGRESS_TOKEN>`（SHA-256 摘要后 `timingSafeEqual` 常量时间比较）；缺失/格式错/错 token → 401 `unauthorized`。token 固定 scope `worksignals:read`，无写 scope。
- `X-Synova-Org-Id` 如带必须等于配置 tenant，否则 403 `tenant_mismatch`；不带则视为该 tenant 请求。无跨 tenant 枚举。
- 任何非 GET 方法：`405 {"ok":false,"error":"method_not_allowed"}` + `Allow: GET`（对 `/api/work-signals/v0.1/**` 路径）；其它路径 404。**无 CORS 头**（无 `Access-Control-Allow-Origin` 通配）。
- 响应头：`content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`。
- 未知查询参数/重复参数 → 400 `invalid_query`（两条路由均适用）。未知路由（认证后）→ 404 `not_found`。
- 错误体统一 `{"ok":false,"error":"<固定码>"}`；不返回详情/栈/URL/上游原文。

### 4.2 `GET /api/work-signals/v0.1/sources`

不触发任何上游读取。响应：

```json
{ "ok": true, "sources": [
  { "instanceId": "qq-email", "sourceType": "email", "label": "QQ 邮箱",
    "enabled": true, "authorized": false, "authorization": "unauthorized",
    "status": "unauthorized", "lastAttemptAt": null, "lastSuccessAt": null,
    "lastOutcome": null, "consecutiveFailures": 0 }
] }
```

- 固定按 canonical 顺序返回三条；字段仅以上 11 个（无 config/tenantId/URL/路径/凭据/正文）。
- `status ∈ ready|unauthorized|revoked|paused|not_configured|degraded|backoff`，派生顺序：
  1. `authorization=revoked` → `revoked`；2. `authorization≠authorized` → `unauthorized`；3. `enabled=false` → `paused`；4. 凭据缺失 → `not_configured`；5. 连续失败/降级计数 ≥2 → `backoff`；6. 连续失败/降级计数 =1 或上次 `degraded` → `degraded`；7. 否则 `ready`。
- 最近运行时间/结果来自内存（重启后为 null/0），无内容/异常原文。state 缺失/损坏 → 503 `state_unavailable`。

### 4.3 `GET /api/work-signals/v0.1/events`

参数：`instanceId`（必填，三条之一；缺失/空 400 `invalid_query`，未知 404 `instance_not_found`）、`limit`（可选整数 1..50，默认 20；非法 400 `invalid_limit`）、`cursor`（可选，≤512 不透明串；非法/跨实例 400 `cursor_invalid`）。未知/重复参数 400 `invalid_query`。

授权/状态检查顺序（均无上游调用）：
1. state 缺失/损坏 → 503 `state_unavailable`；2. `revoked` → 403 `source_revoked`；3. 非 `authorized` → 403 `source_unauthorized`；4. `enabled=false` → 409 `source_paused`；5. 凭据缺失 → 503 `credentials_unavailable`。

成功响应：

```json
{ "ok": true, "events": [ /* WorkSignalEvent[] */ ],
  "nextCursor": "<base64url|null>", "hasMore": false,
  "observedAt": "2026-12-30T03:00:00.000Z", "degraded": false }
```

降级时额外带 `"degraded": true, "degradedCode": "<固定枚举>"`；`degradedCode ∈ cursor_window_exceeded | partial_content_unavailable`，非降级时省略该字段。`observedAt` 为本次响应时间；本响应每个事件的 `observedAt` 与之相同。

**排序/去重/分页**：候选事件按 `(occurredAt, eventId)` 升序；重复 `eventId` 去重；仅返回 key 严格大于 cursor key 的事件；取前 `limit` 条；`hasMore` = 窗口内剩余是否还有；`nextCursor` = 最后返回事件的 key（无事件返回时保留输入 cursor，无输入则为 null）。不自动补跑停机期间事件；不静默全量拉取。

**游标**：`base64url(JSON{v:1,i:instanceId,t:occurredAt,e:eventId})`，≤512，仅 key/实例信息，无内容/凭据。非法格式/非规范 base64url/未知字段/错误版本/超长/实例不匹配 → 400 `cursor_invalid`。**窗口越界**：cursor key 早于候选窗口最早 key → 200、`degraded:true, degradedCode:"cursor_window_exceeded"`，只返回当前有界窗口内 key>cursor 的事件并更新 nextCursor。

**事件字段（冻结，无未知字段）**：

```ts
{
  eventId: string,            // 64 位小写 hex（SHA-256），跨重启稳定，不含正文/地址/秘密
  sourceType: 'email' | 'gitea_pr_comment',
  sourceInstanceRef: 'qq-email' | 'netease-163-email' | 'gitea-cos-pr-comments',
  kind: 'email.received' | 'gitea.pr.conversation_comment' | 'gitea.pr.review_comment',
  occurredAt: string,         // ISO UTC（邮箱取 Date header；Gitea 取 created_at→updated_at）
  observedAt: string,         // 本次响应时间 ISO UTC
  sourceRef: { ... },         // 见下
  content: { ... }            // 见下（仅最小字段）
}
```

- 邮箱：`sourceRef = {provider:"qq"|"163", folder:"INBOX", messageRef:"<64 hex>"}`（`messageRef` 为 provider + Message-ID 或 `uid:uidvalidity:uid` 的 SHA-256，不返回原文）；`content = {senderName?≤100, subject?≤200, excerpt?≤200}`；不返回完整发件地址；无正文全文/附件/headers。`eventId = sha256("email", instanceId, messageRef, occurredAt)`。
- Gitea：`sourceRef = {provider:"gitea", repo:"synova-agent/COS", pullNumber:int, commentType:"conversation"|"review", commentId:string}`；`content = {author?≤64, excerpt?≤200}`；无评论全文/附件/URL。`eventId = sha256("gitea_pr_comment", instanceId, repo, pullNumber, commentType, commentId, occurredAt)`。
- 清洗：去控制字符/零宽/双向覆盖字符；若为 HTML 去标签（script/style 整块移除）并解码常见实体；压缩空白；按 Unicode 码点截断到上限（不截断代理对）；空结果省略字段（不伪造 excerpt）。

**错误码/HTTP 状态**：400 `invalid_query` / `invalid_limit` / `cursor_invalid`；401 `unauthorized`；403 `tenant_mismatch` / `source_unauthorized` / `source_revoked`；404 `instance_not_found`；405 `method_not_allowed`；409 `source_paused`；503 `credentials_unavailable` / `source_rate_limited` / `source_unavailable` / `state_unavailable`。上游限流/5xx/超时/TLS/认证失败映射为固定 503 `source_rate_limited` 或 `source_unavailable`，响应不含原始错误/URL/地址/凭据；部分内容不可用不假成功，返回 200 `degraded:true` + `partial_content_unavailable`（不伪造缺失字段）。

## 5. 只读连接器

### 5.1 邮箱（QQ/163，Node 内置 TLS）

- 连接 `imap.qq.com:993` / `imap.163.com:993`，TLS 证书校验（`rejectUnauthorized:true`，`minVersion TLSv1.2`）；超时（默认 10s，可注入测试值）；同一实例并发请求单飞（single-flight）合并为一次上游抓取。
- 命令序列：`LOGIN`（引号转义；拒绝 CR/LF/NUL 凭据）→（仅 163）`ID ("name" "synova-work-signals" "version" "0.1")` → `EXAMINE INBOX`（只读选择，不改变状态）→ 有界候选搜索 → 每候选 2 次 `UID FETCH` → `LOGOUT`。
- 候选上界：**最多 20 条**，取最新：优先用 `EXAMINE` 的 `UIDNEXT` 构造 `UID SEARCH UID <max(1,uidnext-20)>:*` 并过滤 `< UIDNEXT`（无 UIDNEXT 时 `UID SEARCH ALL` 后截最后 20）；不批量导出、不读全历史。
- 每候选只允许：`UID FETCH <uid> (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE MESSAGE-ID)])` 与 `UID FETCH <uid> (BODY.PEEK[TEXT]<0.2048>)`；不下载附件/完整正文/原始 MIME/完整 headers；不 `SELECT`/`STORE`/`APPEND`/`EXPUNGE`/`COPY`/`MOVE`/标已读/删除/发信。
- MIME：仅从前 2048 字节文本前缀提取首个可读文本段（text/plain 优先，其次 text/html；支持 quoted-printable/base64/multipart 前缀）；编码解析不可得时不带 excerpt 并 `degraded:true, degradedCode:"partial_content_unavailable"`。From 仅取显示名（解码 RFC 2047）；裸地址不返回（senderName 省略）；Message-ID 仅哈希为 `messageRef`；主题解码后清洗 ≤200。
- 缺凭据在连接前 `credentials_unavailable`；认证/TLS/超时/连接失败统一 `source_unavailable`，错误文案仅固定码，不打印凭据/地址/原始 IMAP 响应。

### 5.2 Gitea（`synova-agent/COS` PR 评论）

- base URL 仅 loopback（默认 `http://127.0.0.1:3000`）；repo 仅 `synova-agent/COS`；只发 `GET`；`redirect:'error'` 禁止重定向；`Authorization: token <token>` 仅 header（不进 URL）；响应体上限 2MB；超时默认 10s；单飞。
- 有界窗口（冻结）：最近更新的 **≤20 个 PR**（硬上限 50；`pulls?state=all&sort=updated&limit=20&page=1`）；每 PR 每类评论仅第 1 页 **≤50 条**（`issues/{n}/comments?limit=50&page=1` 与 `pulls/{n}/comments?limit=50&page=1`）；本次总评论处理 **≤200 条**（达到后停止后续请求）。不访问 Issues/其他 repo/仓库历史。
- 规范化：对话评论 → `gitea.pr.conversation_comment`，review 评论 → `gitea.pr.review_comment`；`author = user.login` 清洗 ≤64；`excerpt = body` 去 HTML/控制字符/压缩空白 ≤200；`created_at`（无效回退 `updated_at`，均无效则 epoch 并降级）。响应中若声明 `base.repo.full_name` 且不等于 `synova-agent/COS` 的 PR 跳过并降级。
- 失败语义：`429` → 503 `source_rate_limited`；`5xx`/`401`/`403`/超时/非法 JSON/非数组/重定向 → `source_unavailable`；单个 PR 评论请求失败但已有成功请求 → 保留已取得事件并 200 `degraded:true, partial_content_unavailable`；所有评论请求均失败 → 503 `source_unavailable`（不假成功空 200）。原始响应/错误/URL/token 不返回。

## 6. 日志与 T4 隐私/保留

- 日志（默认 stderr JSON 行；测试可注入捕获器）只含安全字段：`event, route, status, instanceId?, outcome?, count?, hasMore?, degraded?`；无内容/凭据/地址/URL/原始错误/query/cursor。
- 入口不持久化事件/原文/短摘录/正文/附件；仅 admin `sources.json` 与内存运行状态（lastAttemptAt/lastSuccessAt/lastOutcome/consecutiveFailures）；cursor 不含内容。T4 保留（≤7 天）由 COS 侧消费时负责；入口无内容可保留。
- 不送模型；无外部网络调用（仅批准的 IMAP TLS 主机的 QQ/163，以及 loopback Gitea GET）。
- 真实只读样本（T4）：Gitea 3–5 条 + QQ/163 各 3–5 条需运营者通过外部 0600 env 文件提供凭据（若旧授权码已暴露须使用新码）。**本次交付环境未提供任何运营者外部凭据文件，真实样本未执行（诚实阻塞，等待新凭据）；合成夹具覆盖全部 A1–A4 行为，不以假样本冒充真实。** 真实样本复测步骤（凭据就绪后）：独立临时 dataDir → `sources init` → 仅授权凭据可用来源 → `serve --port 0 --env-path <外部0600文件>` → 仅调用 `/sources` 与 `/events?limit=5` → 记录安全计数/字段/哈希（不记录原文/地址/凭据）→ `revoke` 后确认零上游调用 → 清理临时目录。

## 7. 验证（本地）

```bash
npx tsc --noEmit
npx vitest run tests/work-signals
npm run check:architecture
npm run check:secrets
git diff --check
```

- `tests/work-signals/**`（全合成/本地 fake IMAP TLS、fake Gitea HTTP、真实 loopback HTTP 与真实 CLI 子进程）覆盖 A1–A4：认证/租户/只读方法/参数、sources 状态、授权/暂停/撤销零上游、state/env 文件安全、Gitea/邮箱事件规范化与稳定 eventId、cursor 分页/跨实例/窗口降级、上游错误固定安全码与 degraded、日志无泄漏、单飞、重启稳定。
- 实际 CI 必需 context：`core-gates / core (pull_request_target)`（4 contexts 模板不适用，如实记录；不伪造）。

## 8. 已知限制与未验证

- 真实 T4 只读样本未执行（缺运营者外部 0600 凭据文件；QQ/163 需新授权码），等待运营者提供后按 §6 复测；本交付不宣称真实样本已验证。
- Gitea 读取窗口为“最近更新的 ≤20 PR / 每 PR 每类前 50 评论 / 总 ≤200 评论”；更早历史不读取、不补跑；cursor 早于窗口最早 key 时显式 `cursor_window_exceeded`。
- 邮箱正文仅前 2048 字节文本前缀解析；复杂/非 UTF-8/加密/截断编码可能无法提取 excerpt（省略该字段并 `partial_content_unavailable`），不下载完整正文或附件。
- 运行健康计数仅内存（重启清零）；`sources.json` 损坏/缺失时服务 fail closed（503 `state_unavailable`），需人工处理（不自动重建覆盖）。
- 未接入 A+ / COS；本服务仅 loopback，不部署生产，不宣称真实客户业务数据、G2–G4、IAM/SSO/DPA、真实工作账本。

## 9. 回滚

回退本票 merge commit 即可：无 DB schema、无依赖锁、无 CI、无 COS/A+ 改动；停服并删除临时 `dataDir`。不涉及生产/运行中插件。
