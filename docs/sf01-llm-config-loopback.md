# SF-01 — 认证前 LLM 配置入口只允许本机 loopback

| 项 | 值 |
|---|---|
| 安全门 | SF-01（认证前 LLM 配置入口；**只做本票 pre-auth loopback 入口 gate**） |
| Gitea Issue | `synova-agent/CompanyOS#605` |
| 基线 | Synova `main @ e4d3d1e88e7b13ce5e890919194a6cecc0a3b5d9` |
| 范围 | 仅 `/api/llm` 的 pre-auth loopback gate；不改 JWT 顺序、不改 LLM handler |
| 结论 | 只有本机 loopback 请求可到达 `llmConfigRoutes`；其余 403 `LLM_CONFIG_LOOPBACK_ONLY` |

## 背景（修复前）

D575 首启把 `llmConfigRoutes` 挂在 JWT 之前：用户系统尚未建立时也要能配置 LLM。
`GET/POST /api/llm/config` 与 `POST /api/llm/test` 因此没有认证，也没有来源限制。
只要服务被非 loopback 客户端访问到（例如显式 `SYNOVA_HOST=0.0.0.0`），就能匿名读取/
改写 LLM 配置或触发 `/api/llm/test` 的上游请求。SF-03 的 CORS 只约束浏览器 Origin，
不阻止无 Origin 的 CLI / 直接 TCP 请求。

D575 的首启前提仍需要保留，所以本票**不**把 `llmConfigRoutes` 挪到 JWT 后，而是在它
之前加一个只对 `/api/llm` 生效的 loopback-only gate。

## 行为契约（修复后）

| 场景 | 结果 |
|---|---|
| loopback remote + 本机 Host（`127.*` / `localhost` / `[::1]` / mapped）且无转发头 | → `next()`，原 `llmConfigRoutes` 行为不变 |
| 非 loopback remote（如 `203.0.113.10`）+ Host loopback | 403 `LLM_CONFIG_LOOPBACK_ONLY`，不 next，不触达 handler |
| loopback remote + `evil.example` / 缺 Host / 非法 Host | 403；不 next |
| loopback remote + 本机 Host + `x-forwarded-for` / `forwarded` / `x-real-ip` 等转发头 | 403；不信任转发头 |
| 其它 `/api/*` 路径 | 不经过该 gate，行为不变 |

规则：

- **remoteAddress**：只读 `req.socket.remoteAddress`（不读受 trust proxy 影响的 `req.ip`）。
  允许 IPv4 `127.0.0.0/8`、IPv6 `::1`、IPv4-mapped `::ffff:127.*`（含等价十六进制写法）。
  空/未知/非 loopback → 拒绝。
- **Host**：直接解析 raw `Host` header（不用可能受 `X-Forwarded-Host` 影响的
  `req.hostname`）。host 只允许 `localhost`（大小写不敏感）、`127.*`、`[::1]`、
  `[::ffff:127.*]`，端口可选。缺失、非 loopback、带用户信息/路径/空白/逗号、非法端口、
  未加方括号的 IPv6、重复 Host → 拒绝。
- **转发头**：出现任一即拒（值为空也算）：`forwarded`、`x-forwarded-for`、
  `x-forwarded-host`、`x-forwarded-proto`、`x-forwarded-port`、`x-forwarded-prefix`、
  `x-forwarded-server`、`x-original-forwarded-for`、`x-real-ip`、`cf-connecting-ip`、
  `true-client-ip`；另整段拒绝 `x-forwarded-*` 前缀。即使自报 `127.0.0.1` 也不采信。
- **拒绝响应**：`403` + `{ ok: false, code: "LLM_CONFIG_LOOPBACK_ONLY",
  message: "LLM 配置仅允许来自本机 loopback 的首次配置请求" }`。不写 body、不写文件、
  不打印 Secret/key；日志只记通用 code + reason。
- **fail-closed**：socket/Host 无法可靠解析 → 拒绝。

挂载：`src/server.ts` 只在 `app.use(llmConfigRoutes)` 之前加
`app.use('/api/llm', createLlmConfigLoopbackGate())`。gate 模块位于
`src/security/llm-config-exposure.ts`；`llmConfigRoutes` 仍在 `jwtAuthMiddleware` 之前
（D575 首启顺序不变）。SF-03 CORS 仍排在更前面。

## 明确未做（residual）

- **`baseUrl` SSRF 白名单未做**：本机 loopback 客户端仍可经 `POST /api/llm/config` /
  `POST /api/llm/test` 填任意 `baseUrl`，服务端会去访问它。这是另一票，不是本入口 gate
  的成果；本票**不**宣 SF-01 全部关闭或「安全全通过」。
- SF-06/07/08 仍 OPEN；SF-09 PARTIAL。未改 JWT/RBAC、LLM handler、存储、keys、DB、
  vitest config、CI 或其它 SF。
- 未部署、未接真实客户数据；本 gate 不等于可非 loopback 暴露或生产可用。

## 验证

- `tests/security/sf01-llm-config-loopback.test.ts`（新）：A1–A5（纯 helper + 真实
  Express/真实 HTTP；非 loopback remote 用请求级 socket.remoteAddress 改写）。
- 既有 `tests/routes/llm-config.test.ts`（真实 `createServer` + 127.0.0.1/localhost）
  与 `tests/user-visible/llm-config.integration.test.ts` 继续通过，未改来绕门。
- `npx tsc --noEmit`、build、diff/architecture/secrets 检查；exact-head CI 绿。
