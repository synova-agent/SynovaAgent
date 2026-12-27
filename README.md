> 🔴 **施工在 Gitea（内网 `http://MacBook-Pro-2.local:3000`）；本仓为镜像与对外展示。**
> 本仓**只接收单向 fast-forward 镜像**，不接受 PR／提交；要改代码请到 Gitea 开卡。（裁 231）

# SynovaAgent

**Powered by NemoClaw, Brain by Synova** — 组织诊断智能体。

独立进程，配置 LLM 即用。通过结构化访谈了解你的组织，运行六阶段诊断分析，构建 SOG-Core v1.0 本体图，持续监控组织健康。

双轨部署：国际 NemoClaw 生态集成（MCP 工具 + 机密计算 + GPU 加速） / 国内自主可控（DomesticHub + 国产 TEE）。

## 快速开始

### Docker
```bash
docker run -p 3000:3000 -e LLM_API_KEY=sk-your-key synova-agent
```

### 一键安装 (macOS/Linux)
```bash
curl -fsSL https://raw.githubusercontent.com/nousresearch/synova-agent/main/scripts/install.sh | bash
```

### 一键安装 (Windows)
```powershell
iwr -useb https://raw.githubusercontent.com/nousresearch/synova-agent/main/scripts/install.ps1 | iex
```

### 开发模式
```bash
git clone https://github.com/nousresearch/synova-agent
cd synova-agent
npm install
DEV_MODE=true SYNOVA_ALLOW_DEV_ADMIN=true LLM_API_KEY=sk-your-key npx tsx src/index.ts
```

> `SYNOVA_ALLOW_DEV_ADMIN=true` 仅用于**本机开发/测试**。只有它与 `DEV_MODE=true` 且
> 未设 `JWT_SECRET` 同时成立时，才保留旧的 dev-admin 无凭据放行；仅 `DEV_MODE=true`
> 不再自动 admin。生产不得设置该 opt-in，必须配置 `JWT_SECRET`。
> 另有仅 Vitest 运行器的 test-only 兼容例外（`NODE_ENV=test` 且 `VITEST=true`，仍须
> `DEV_MODE=true` 且未设 `JWT_SECRET`）；它不是生产默认，生产环境不要设置这两个测试标记。

## 配置

### 必选（二选一）

| 环境变量 | 说明 |
|---------|------|
| `LLM_API_KEY` | LLM API Key（通用，所有兼容 OpenAI API 的服务） |
| `DEEPSEEK_API_KEY` | DeepSeek API Key（与 LLM_API_KEY 等效） |

### 国产大模型接入

SynovaAgent 通过 OpenAI 兼容协议支持所有国产大模型。修改 `LLM_BASE_URL` 和 `LLM_MODEL`。

> 模型名称对照 Hermes 开源项目的实际配置，已验证 API 兼容性。

| 厂商 | LLM_BASE_URL | LLM_MODEL | Key 环境变量 |
|------|-------------|-----------|-------------|
| **DeepSeek**（默认） | `https://api.deepseek.com/v1` | `deepseek-chat` | `DEEPSEEK_API_KEY` |
| **通义千问**（阿里云百炼） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` | `DASHSCOPE_API_KEY` |
| **智谱 GLM** | `https://open.bigmodel.cn/api/paas/v4` | `glm-4` | `GLM_API_KEY` |
| **月之暗面 Kimi** | `https://api.moonshot.cn/v1` | `kimi-k2-turbo-preview` | `KIMI_API_KEY` |
| **MiniMax** | `https://api.minimax.chat/v1` | `abab6.5s-chat` | `MINIMAX_API_KEY` |
| **阶跃星辰 StepFun** | `https://api.stepfun.com/v1` | `step-3.5-flash` | `STEPFUN_API_KEY` |
| **零一万物** | `https://api.lingyiwanwu.com/v1` | `yi-large` | — |
| **OpenAI** | `https://api.openai.com/v1` | `gpt-4o` | — |

> 注：百度文心 ERNIE 使用非标准 API 协议，暂不支持。MiniMax 国际版使用 Anthropic Messages API，国内版使用 OpenAI 兼容协议。

启动示例：
```bash
# DeepSeek（默认）
$env:LLM_API_KEY="sk-your-key"; npx tsx src/index.ts

# 通义千问
$env:LLM_API_KEY="sk-your-key"; $env:LLM_BASE_URL="https://dashscope.aliyuncs.com/compatible-mode/v1"; $env:LLM_MODEL="qwen-plus"; npx tsx src/index.ts

# Kimi
$env:LLM_API_KEY="sk-your-key"; $env:LLM_BASE_URL="https://api.moonshot.cn/v1"; $env:LLM_MODEL="kimi-k2-turbo-preview"; npx tsx src/index.ts
```

### 可选

| 环境变量 | 说明 | 默认值 |
|---------|------|--------|
| `LLM_BASE_URL` | LLM API 地址 | `https://api.deepseek.com/v1` |
| `LLM_MODEL` | 模型名称 | `deepseek-chat` |
| `PORT` | HTTP 端口 | `3000` |
| `SYNOVA_DB_PATH` | 数据库路径 | `./data/synova.db` |
| `LOG_LEVEL` | 日志级别 | `info` |
| `DEV_MODE` | 开发模式（跳过 LLM Key 校验）；**不再自动授予 admin**（需另设 `SYNOVA_ALLOW_DEV_ADMIN=true` 且无 `JWT_SECRET`） | `false` |
| `SYNOVA_ALLOW_DEV_ADMIN` | 仅本机开发/测试的显式 opt-in：与 `DEV_MODE=true` 且未设 `JWT_SECRET` 同时成立才保留 dev-admin；生产不得设置 | 无（未开启） |
| `JWT_SECRET` | JWT 签名密钥（≥16 字符）；生产必填；缺失且无显式本地开发 opt-in 时认证 fail-closed（401） | 无 |
| `JWT_EXPIRY` | JWT 有效期（秒，正整数显式覆盖）；SF-06 起未设时默认 8 小时 | `28800` |
| `SYNOVA_HOST` | HTTP 监听地址（SF-03）；默认仅本机 loopback，显式 override（如 `0.0.0.0`，仅容器内需要）由 operator 自担暴露风险；非法 host 启动失败 | `127.0.0.1` |
| `SYNOVA_CORS_ORIGINS` | 追加的精确 CORS Origin（SF-03）；逗号分隔如 `https://app.example.com`。默认仅本机同端口 `http://127.0.0.1:<port>` / `http://localhost:<port>`；`*`/`null`/通配/带路径/凭据等非法项启动失败 | 空（仅默认） |
| `CREDENTIAL_MASTER_KEY` | 凭据加密主密钥（SF-05）；非 `DEV_MODE=true` 时必填，≥32 字符且不得为占位默认值，否则启动失败；`ENGINE_TOKENS` 不再作为回退 | 无（仅 `DEV_MODE=true` 时用开发常量） |
| `ENGINE_TOKENS` | 引擎 token；`docker-compose.yml` 要求显式设置（无默认值） | 无 |

## 接口

### HTTP API
```
GET  /health                         → 健康检查
GET  /api/status                     → LLM 配置状态
POST /api/ontology/ingest            → 文档摄取
GET  /api/ontology/graph/:orgId      → 图查询
GET  /api/ontology/graph/:orgId.html → HTML 可视化
POST /api/diagnosis/consult          → SSE 流式诊断
POST /api/conversations              → 对话 SSE 端点（多轮对话，D590）
GET  /api/sessions                   → 会话列表
```

## 安全模型（D590/D593，单机本地信任声明；SF-02 白名单收口）

本进程的部署形态是**单 GA 本地桌面/内网单机**：信任边界是机器本身，不是 HTTP 凭证。
以下端点族免 JWT 直达（`src/middleware/auth.ts` 白名单），
这是"配置完 LLM 即可对话"（D575 承诺）的承重设计：

- `POST /api/conversations`、`POST /api/conversations/:id/messages` — 对话 SSE
- `POST /api/diagnosis/consult*` — SSE 六阶段诊断
- `GET /api/diagnosis/reports` — 诊断报告列表（D593，桌面刷新恢复）
- `GET|POST /api/sessions*` — 会话读回/管理
- `GET /api/notifications*` — 通知（D593）
- `GET|POST /api/solutions*` — 方案（D593）
- `GET|POST /api/ga/clients`、`POST /api/ga/switch/:orgId` — GA 客户与切换（D593）
- `GET /api/ontology/graph/:orgId`、`GET|POST /api/knowledge/ask` — MCP HTTP 只读桥（D595，见下）
- `GET|HEAD /api/sentinel/*` — **只读**白名单（SF-02 起；写方法必须带 JWT）
- 其余既有免认证面（/health、/api/auth/login、邀请直达等）不变

**SF-02 白名单写认证收口**：`/api/sentinel/*` 仅 GET/HEAD 读继续免认证；所有非
GET/HEAD 请求（含 `POST /api/sentinel/run/:id`、`POST /api/sentinel/tickets/:id/transition`、
`POST /api/sentinel/alerts/:id/action`）不再免认证，必须带合法
`Authorization: Bearer <JWT>`（无/无效 Bearer → 401）。
`/api/ontology/ingest` 已移出白名单（任何 method 都须认证）。其它白名单读路径不变；
合法 JWT 的跨 org 拒绝仍为 403。该门只修 **authentication**，**未做角色/部门授权
（SF-07 仍 OPEN）**，SF-01 的 pre-auth loopback gate 与 baseUrl allowlist 见下
（不宣 SF-01 全关闭）、SF-07/08 仍 OPEN、SF-09 PARTIAL；SF-06 的默认 TTL 与
撤销持久化见下。详见
[`docs/sf02-whitelist-write-auth.md`](docs/sf02-whitelist-write-auth.md)。
⚠️ 本地 MCP stdio 的 `ingest_document` HTTP 桥目前不带 Authorization ⇒ 生产姿态
（`DEV_MODE=false`）会得到 401；属后续工单（本票不改白名单、不绕过）。

其余全部端点仍走 JWT 认证（DEV_MODE=false + 无 Authorization → 401）。
**多用户 / 公网部署前必须按施工图 §5.5 重构为会话级鉴权**（能力广告诚实化：
当前版本不承诺多租户隔离，勿暴露到公网）。

**SF-03 网络暴露（最小面）**：HTTP 默认只监听 `127.0.0.1`（`SYNOVA_HOST` 显式覆盖，非法值
启动失败）；CORS 只回显 allowlist 中的精确 Origin（默认本机同端口 `http://127.0.0.1:<port>`
与 `http://localhost:<port>`，`SYNOVA_CORS_ORIGINS` 可追加），未列 Origin（含 `null`）在
业务路由前 403 `CORS_ORIGIN_NOT_ALLOWED`；不再有 wildcard `cors()`。Docker 只把 3000 发布
到 host `127.0.0.1`（容器内 `SYNOVA_HOST=0.0.0.0`）。这是 SF-03 一项门禁，**不等于生产/
公网安全**；其它 SF-01–08 仍 OPEN（SF-01 见下）。详见 [`docs/sf03-cors-listen-1a.md`](docs/sf03-cors-listen-1a.md)。

**SF-04 本地开发管理员（显式 opt-in）**：`DEV_MODE=true` 单独**不再**自动授予 admin。
无凭据自动 admin 只在 `DEV_MODE=true` **且** `SYNOVA_ALLOW_DEV_ADMIN=true` **且** 未设
`JWT_SECRET` 时保留（`sub=dev-admin`, `role=admin`），仅供**本机开发/测试**，生产不得设置。
仅设 `DEV_MODE` 时非白名单请求无有效 Bearer 仍 401；有效 `JWT_SECRET` 的验签路径、
白名单可达性与跨 org 判定不变（SF-02 收口的 sentinel 写路由 / ontology ingest 现在
必须 JWT，见上）。另有仅 Vitest 运行器的 test-only 兼容例外
（`NODE_ENV=test` **且** `VITEST=true`，仍须 `DEV_MODE=true` 且未设 `JWT_SECRET`；
不是生产默认）。这是 SF-04 一项门禁，**不等于生产/公网安全**；
其它 SF 门仍 OPEN。详见 [`docs/sf04-dev-admin-hardening.md`](docs/sf04-dev-admin-hardening.md)。

**SF-05 主密钥（最小硬化）**：非开发模式必须显式配置 `CREDENTIAL_MASTER_KEY`（trim 后 ≥32 字符，
且不是 `change-me-in-production` 等已知占位默认值或全同一字符），缺失抛 `MASTER_SECRET_MISSING`，
弱 key 抛 `MASTER_SECRET_INSECURE`（均启动失败）；`ENGINE_TOKENS` 不再作为主密钥回退。
只有显式 `DEV_MODE=true` 且未设 env 时才使用本地开发常量（仅本地开发）。`docker-compose.yml`
把 `CREDENTIAL_MASTER_KEY` / `ENGINE_TOKENS` 改为必填，不再提供默认口令。这是 SF-05 一项门禁，
**不等于生产/公网安全**；其它 SF 门仍 OPEN。详见 [`docs/sf05-master-key-hardening.md`](docs/sf05-master-key-hardening.md)。

**SF-01 认证前 LLM 配置入口（loopback-only gate）**：`GET/POST /api/llm/config` 与
`POST /api/llm/test` 仍先于 JWT 挂载以保留 D575 首启，但只允许 `req.socket.remoteAddress`
为 loopback、`Host` 为本机回环（`127.*`、`localhost`、`[::1]`）且**无**
`x-forwarded-for` / `forwarded` / `x-real-ip` 等转发头的请求到达；其余在
`llmConfigRoutes` 前 403 `LLM_CONFIG_LOOPBACK_ONLY`，不触达 handler/上游。不改 JWT
顺序、不改 LLM handler。这是 pre-auth 入口门；baseUrl 提交面另见下段；
SF-07/08 仍 OPEN、SF-09 PARTIAL（SF-06 见下）。详见
[`docs/sf01-llm-config-loopback.md`](docs/sf01-llm-config-loopback.md)。

**SF-01 LLM baseUrl origin allowlist（#606）**：`POST /api/llm/config` 与
`POST /api/llm/test` 的非空 `baseUrl` 只允许该 provider 在 `src/providers/index.ts`
的默认 baseUrl 的 canonical origin，或 operator 显式 `SYNOVA_LLM_ALLOWED_BASE_URLS`
（逗号分隔、归一为 `URL.origin`）中列出的 origin；拒绝 userinfo、query、hash、空白/
控制字符、非 http(s)、任意公网/私网/云元数据及无 allowlist 的 localhost/127。
拒绝发生在保存与 fetch 之前（config 400、test 200 `ok:false` `VALIDATION_ERROR`），
`/api/llm/test` 的 fetch 设 `redirect:'error'` 不跟随 3xx。未设 env 时不新增默认
放行。**仅约束 HTTP API 提交路径；不做 DNS 解析/重绑定防护，也不宣 SF-01 全关闭。**
详见 [`docs/sf01-baseurl-allowlist.md`](docs/sf01-baseurl-allowlist.md)。

**SF-06 JWT 默认 TTL 与撤销持久化**：未设 `JWT_EXPIRY` 时默认 **8 小时**（原 7 天）；`JWT_EXPIRY` 正整数仍显式覆盖。`revokeToken` 验签通过后把 `jti` + `expires_at` + `revoked_at` 写入 SQLite 新表 `jwt_revocations`（迁移 010，`SCHEMA_VERSION=10`），内存 `Set` 保留为快速路径；`isTokenRevoked` / `verifyJwtToken` 同时查内存 + DB，重启/新连接后已撤销且未过期的 token 仍 `Token revoked`（过期按原 `Token expired`）。撤销记录只含 jti/过期时间/撤销时间（无 token 原文，SQL 参数化）；`clearRevokedTokens` 同时清内存与表；`expires_at < now` 的过期行由 `purgeExpired` 清理（不删未过期）。DB 未 init 的单元测试退回仅内存并 `log.warn`；DB 读写异常带 typed code + log，读异常 fail-closed 401（不 500）、写异常 fail-loud。不改 JWT 格式 / 角色 / refresh 契约；**SF-07/08 仍 OPEN，SF-09 PARTIAL**。详见 [`docs/sf06-jwt-revocation-persistence.md`](docs/sf06-jwt-revocation-persistence.md)。

**Goal 稳定负责人 userId（#608，负责人接受前置）**：`Goal` 新增可选 `responsibleUserId`
（验签 userId/sub，来自权威 UserStore，不是 displayName；`assignedTo` 仍只是显示）。
`PUT /api/workspace/goals/:goalId/responsible` 仅同 org admin 可用
（`req.rbac.authenticated===true && req.rbac.role==='admin'`）：请求体仅
`{responsibleUserId: string}`，目标用户须由 UserStore 查到、`status==='active'` 且同 org；
成功只写该 GOAL props 的 `responsibleUserId`/`lastModifiedAt`，不改 `assignedTo`/status/
`goalContentVersionOf`；审计 actor 为 admin sub，old/new 只记 userId。`GET` 同路径供同 org
已认证用户读回（未指派 `null`；跨 org/不存在 404）。非 admin PUT 403，未知/inactive/异 org
用户拒绝不写。`responsibleUserId` 自 #609 起是 ManagerAcceptance 创建唯一授权依据（见下段）。
详见 [`docs/goal-responsible-user-id.md`](docs/goal-responsible-user-id.md)。

**负责人接受授权（#609）**：`ManagerAcceptance` 创建改为只认该 Goal **当前**
`responsibleUserId`（`goal.responsibleUserId === 验签 actor.subjectId`，且该 subject 是
UserStore active 同 org 真人）；负责人自己的合法角色（admin/manager/liaison/staff/ga）不限。
同部门 manager、admin、ga、staff、liaison、未指派、displayName/assignedTo 同名者一律
403 `ROLE_NOT_ALLOWED` 不写。`Goal.responsibleAssignmentVersion` 在每次实际改派负责人时
+1（同值不改；缺省=0）；接受把当时版本存进 `accepted_by_json` 内部字段（公开 `acceptedBy`
仍只有 `type/subjectId/displayName/role`）。`status` 派生同时校验 `goalContentVersion`
+ 当前负责人 + 负责人版本：改派后旧接受 `outdated`，A→B→A 改回原负责人也不复活；
缺负责人版本的 legacy 记录不 active。list/get 放开到同 org active 已认证用户（跨 org 仍
404 不泄漏）。旧对象名/表/API 路径/固定声明不变；不改 schema/migration。详见
[`docs/responsible-acceptance-implementation-1a.md`](docs/responsible-acceptance-implementation-1a.md)。

**GoalExperience 负责人接受只读上下文（#610）**：`GET /api/workspace/goals/:goalId/experience`
的 `GoalExperience` 响应 additive 增 `acceptanceContext: {responsibleUserId,
responsibleAssignmentVersion, viewerIsResponsible}`。`responsibleUserId` 取 GOAL props
（string trim 非空）；`responsibleAssignmentVersion` 仅合法非负整数，否则 `null`；
`viewerIsResponsible` 仅当验签 caller（`req.auth.sub` / `req.rbac.userId`）等于当前负责人
且负责人版本合法时 `true`，其余 `false`；未指派 / 缺 version → null/false。不从
query/body/role/部门/displayName/assignedTo 兜底。它只是只读 capability hint，**不是**
写授权，也不代表已接受；`ManagerAcceptance` 授权逻辑与所有其它 GoalExperience 字段 /
`goalContentVersion` 不变。详见
[`docs/acceptance-context-read-1a.md`](docs/acceptance-context-read-1a.md)。

## MCP 接入（D595，stdio 本机信任声明）

SynovaAgent 通过 **stdio MCP server** 把哨兵/诊断/本体/知识/会话能力暴露给企业已有
AI agent（codex、workbuddy 等）。启动：

```bash
npm run mcp        # 等价 npx tsx src/mcp/index.ts
```

**信任模型（显式声明）**：stdio transport 无网络监听面，信任边界 = 能启动本进程的
本地用户——与 HTTP 侧"单机本地信任"裁决（D590）同源，替代隐式无认证。启动时 stderr
输出一行声明，initialize 响应的 instructions 字段含机器可检索的契约版本串
`SYNOVA-MCP-CONTRACT: 1`。**不适用远程/多用户场景**（远程部署需 HTTP transport +
认证语义，属施工图 §5.5 重构范围）。

**权限分级（SYNOVA_MCP_MODE）**：

| 模式 | 行为 |
|------|------|
| `full`（缺省） | 12 个工具全部广告，读写均可调用 |
| `read-only` | 只广告 8 个 read 工具（诚实能力广告）；写工具调用返回 `-32000 PERMISSION_DENIED` |
| 非法值 | **fail-closed 降为 read-only**（stderr 有 warn，不静默回 full） |

写工具（4 个）：`sentinel_run`、`sentinel_run_all`（触发哨兵+工单闭环）、
`diagnose_organization`（触发 LLM 花费）、`ingest_document`（写本体）。

> **MCP `ingest_document` 显式 JWT 认证**（#604，SF-02 follow-up）：该 HTTP 桥
> （`POST /api/ontology/ingest`）从进程环境变量 `SYNOVA_MCP_JWT` 读取有效用户 JWT，
> 在原有 `Content-Type` 之上加 `Authorization: Bearer <token>`（URL/method/body 不变）。
> 未设置/空白/非法（含控制字符/换行、超长、非三段 JWT）→ 返回结构化
> `{"ok":false,"code":"MCP_AUTH_REQUIRED",...}` 且**不调用 fetch**；无默认 token、
> 不静默降级。JWT 的 org 须与 `args.orgId` 一致，过期/无效仍由服务端 401/403。
> 只作用于 `ingest_document`；其它 MCP HTTP 读桥（`query_ontology` / `knowledge_ask`）
> 仍走只读白名单。配置与边界见 [`docs/mcp-ingest-auth.md`](docs/mcp-ingest-auth.md)。

**客户端接入配置（mcpServers 片段，复制后改 cwd 为本仓库检出路径即可用）**：

```json
{
  "mcpServers": {
    "synova-agent": {
      "command": "npx",
      "args": ["tsx", "src/mcp/index.ts"],
      "cwd": "/path/to/SynovaAgent",
      "env": { "SYNOVA_MCP_MODE": "read-only" }
    }
  }
}
```

写工具 `ingest_document` 需在 `env` 中额外设置 `SYNOVA_MCP_JWT` 为有效用户 JWT
（占位 `<valid-user-JWT>`，无默认值；见 [`docs/mcp-ingest-auth.md`](docs/mcp-ingest-auth.md)）。

**12 工具清单**：

| 工具 | 权限 | 说明 |
|------|:---:|------|
| sentinel_list | read | 哨兵清单（ID/名称/层/优先级/模式） |
| sentinel_summary | read | 哨兵发现严重度汇总（原名 flywheel_speeds，D595 诚实化） |
| sentinel_reports | read | 哨兵专家报告 |
| sentinel_tickets | read | 哨兵工单（GS-05 闭环产物） |
| data_source_status | read | 数据源连接状态 |
| query_ontology | read | 本体图查询（HTTP 桥） |
| get_session | read | 历史诊断会话（HTTP 桥） |
| knowledge_ask | read | 知识问答（HTTP 桥） |
| sentinel_run | write | 运行指定哨兵（单哨兵语义 + 工单闭环） |
| sentinel_run_all | write | 运行全量哨兵 |
| diagnose_organization | write | 六阶段组织诊断（LLM 花费） |
| ingest_document | write | 文档录入本体（HTTP 桥，需 `SYNOVA_MCP_JWT`） |

### CLI 对话
```bash
npx tsx src/cli.ts
```

### Web 界面
```
http://localhost:3000
```

## 项目结构

```
synova-agent/
├── src/
│   ├── index.ts            ← 入口
│   ├── cli.ts              ← 终端对话
│   ├── setup.ts            ← LLM 配置向导
│   ├── config.ts           ← 配置读取
│   ├── server.ts           ← HTTP 服务
│   ├── agent/              ← Agent 对话运行时
│   │   ├── conversation.ts ← 对话状态机
│   │   ├── tools.ts        ← 工具注册引擎
│   │   └── builtin-tools.ts← 内置工具
│   ├── providers/          ← LLM Provider 适配层
│   ├── store/              ← 持久化层
│   │   └── session-store.ts← SQLite 会话存储
│   ├── init/               ← 初始化
│   └── routes/             ← HTTP 路由
├── tests/                  ← 测试 (53 tests)
├── scripts/                ← 安装脚本
├── Dockerfile
└── docker-compose.yml
```

## 测试

```bash
npm test                    # vitest run (53 tests)
```

## 许可

MIT
